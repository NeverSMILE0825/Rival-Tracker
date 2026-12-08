import {
  getToken,
  listCreationSwaps,
  nextAddTime,
  nextUnlistedLiquidity,
  noteLiquidityAdded,
  saveAddTime,
  saveLiquidityCursor,
  listProfitPairs,
  missingSwapTargets,
  nextProfitToken,
  nextUnmeasuredSwap,
  noteSwapAttempt,
  listStoredProfits,
  profitTotals,
  markSetupChecked,
  nextSetupSwap,
  rememberSwapTxs,
  saveSwapMeasure,
  saveSwapTarget,
  saveTokenProfit,
  setProfitBlock,
  swapTargetCounts,
} from "./db.js";
import { beginIncomeBaseline, finishIncomeBaseline, noteIncome } from "./income.js";
import { alertPooledLaunch } from "./pool-alert.js";
import { parentPort, Worker } from "node:worker_threads";
import { nowSec, sleep } from "./util.js";

const READ_RPCS = ["https://rpc.mevblocker.io", "https://rpc.flashbots.net", "https://eth.drpc.org"];
const TRACE_RPC = "https://eth.drpc.org";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const V2_SWAP = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const V2_MINT = "0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f";
const V2_BURN = "0xdccd412f0b1252819cb1fd330b93224ca42612892bb3f4f789976e6d81936496";
const V3_SWAP = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
const V3_MINT = "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde";
const V3_BURN = "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c";
const SWAP_TOPICS = new Set([V2_SWAP, V3_SWAP]);
const LIQUIDITY_TOPICS = new Set([V2_MINT, V2_BURN, V3_MINT, V3_BURN]);
const ADD_TOPICS = new Set([V2_MINT, V3_MINT]);
const V4_INIT = "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438";
const V4_MODIFY = "0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec";
const PAIR_CREATED = "0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9";
const V4_POOL = "0x000000000004444c5dc75cb358380d2e3de08a90";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO = "0x0000000000000000000000000000000000000000";

let started = false;

function lower(value) {
  return String(value || "").toLowerCase();
}

function hexBlock(number) {
  return `0x${Number(number).toString(16)}`;
}

function asWei(value) {
  try {
    return BigInt(value || "0x0");
  } catch {
    return 0n;
  }
}

function topicAddress(topic) {
  const hex = String(topic || "");
  if (hex.length < 42) return "";
  return `0x${hex.slice(-40).toLowerCase()}`;
}

function signedWord(data, index) {
  const word = String(data || "").replace(/^0x/, "").slice(index * 64, (index + 1) * 64);
  if (word.length !== 64) return 0n;
  const value = BigInt(`0x${word}`);
  const sign = 1n << 255n;
  return value >= sign ? value - (1n << 256n) : value;
}

function setupLog(topic, data) {
  if (topic === V4_INIT || topic === PAIR_CREATED || ADD_TOPICS.has(topic)) return true;
  return topic === V4_MODIFY && signedWord(data, 2) > 0n;
}

async function rpc(url, method, params, timeout = 12000) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`Profit request failed (${response.status})`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "Profit request failed");
  return payload.result;
}

async function readRpc(method, params, timeout) {
  let last = "Profit request failed";
  for (const url of READ_RPCS) {
    try {
      return await rpc(url, method, params, timeout);
    } catch (error) {
      last = error.message || last;
    }
  }
  throw new Error(last);
}

function limited(error) {
  return /429|timeout|rate|busy|limit|too many/i.test(error.message || "");
}

export function teamAddresses(counts) {
  const rows = counts.filter((row) => row.dest && Number(row.n) > 0);
  if (!rows.length) return [];
  const max = Math.max(...rows.map((row) => Number(row.n)));
  if (max <= 1) return [];
  return rows.filter((row) => Number(row.n) === max).map((row) => lower(row.dest));
}

function collect(frame, token, bag) {
  const from = lower(frame.from);
  const to = lower(frame.to);
  const value = asWei(frame.value);
  if (value > 0n && from && to) bag.eth.push({ from, to, value });
  for (const log of frame.logs || []) {
    const topic = lower(log.topics?.[0]);
    const address = lower(log.address);
    if (setupLog(topic, log.data)) bag.setup = true;
    if (LIQUIDITY_TOPICS.has(topic)) bag.liquidity.add(address);
    if (SWAP_TOPICS.has(topic)) bag.swaps.add(address);
    if (topic !== TRANSFER) continue;
    const src = topicAddress(log.topics?.[1]);
    const dst = topicAddress(log.topics?.[2]);
    const raw = asWei(log.data);
    if (raw <= 0n) continue;
    if (address === token) bag.token.push({ src, dst, raw });
    if (address === WETH) bag.weth.push({ from: src, to: dst, value: raw });
  }
  for (const call of frame.calls || []) collect(call, token, bag);
}

function mintedOnly(moves, taker) {
  let received = 0n;
  let bought = 0n;
  for (const move of moves) {
    if (move.dst !== taker) continue;
    received += move.raw;
    if (move.src && move.src !== ZERO) bought += move.raw;
  }
  return received > 0n && bought === 0n;
}

function tokenNet(moves) {
  const net = new Map();
  const add = (address, delta) => {
    if (!address || address === ZERO) return;
    net.set(address, (net.get(address) || 0n) + delta);
  };
  for (const move of moves) {
    add(move.src, -move.raw);
    add(move.dst, move.raw);
  }
  return net;
}

function gross(moves, address, direction) {
  let total = 0n;
  for (const move of moves) {
    if (direction === "in" && move.to === address) total += move.value;
    if (direction === "out" && move.from === address) total += move.value;
  }
  return total;
}

function measure(moves, nets, pools) {
  let buy = 0n;
  let sell = 0n;
  const used = [];
  for (const pool of pools) {
    const net = nets.get(pool) || 0n;
    const incoming = gross(moves, pool, "in");
    const outgoing = gross(moves, pool, "out");
    if (net < 0n && incoming > 0n) {
      buy += incoming;
      used.push(pool);
    } else if (net > 0n && outgoing > 0n) {
      sell += outgoing;
      used.push(pool);
    }
  }
  return { buy, sell, used };
}

function takerMeasure(moves, nets, taker) {
  const net = nets.get(taker) || 0n;
  if (net > 0n) return { buy: gross(moves, taker, "out"), sell: 0n };
  if (net < 0n) return { buy: 0n, sell: gross(moves, taker, "in") };
  return { buy: 0n, sell: 0n };
}

function pickSide(buy, sell) {
  if (buy <= 0n && sell <= 0n) return null;
  if (buy >= sell) return { side: "buy", wei: buy };
  return { side: "sell", wei: sell };
}

export function swapFromTrace(trace, tokenAddress, pairAddresses = []) {
  if (!trace) return { side: "", wei: 0n, setup: false };
  const token = lower(tokenAddress);
  const bag = { eth: [], token: [], weth: [], liquidity: new Set(), swaps: new Set(), setup: false };
  collect(trace, token, bag);
  if (bag.setup) return { side: "", wei: 0n, setup: true };
  if (!bag.token.length) return { side: "", wei: 0n, setup: false };
  const created = lower(trace.to);
  if ((trace.type === "CREATE" || trace.type === "CREATE2") && created) {
    bag.eth = bag.eth.filter((move) => move.to !== created);
  }
  const liquidityOnly = new Set([...bag.liquidity].filter((pool) => !bag.swaps.has(pool)));
  if (liquidityOnly.size) {
    const tradeMove = (move) => !liquidityOnly.has(move.to) && !liquidityOnly.has(move.from);
    bag.eth = bag.eth.filter(tradeMove);
    bag.weth = bag.weth.filter(tradeMove);
  }
  const nets = tokenNet(bag.token);
  const pools = new Set([V4_POOL, ...pairAddresses.map(lower)].filter((address) => /^0x[a-f0-9]{40}$/.test(address)));
  pools.delete(token);
  pools.delete(WETH);
  for (const pool of liquidityOnly) pools.delete(pool);
  const native = measure(bag.eth, nets, pools);
  const wrapped = measure(bag.weth, nets, pools);
  let nativeSide = pickSide(native.buy, native.sell);
  let wrappedSide = pickSide(wrapped.buy, wrapped.sell);
  const adding = liquidityOnly.size > 0 && bag.swaps.size === 0;
  const creating = trace.type === "CREATE" || trace.type === "CREATE2";
  if (!nativeSide && !wrappedSide && !adding && !(creating && mintedOnly(bag.token, lower(trace.from)))) {
    const taker = lower(trace.from);
    const nativeTaker = takerMeasure(bag.eth, nets, taker);
    const wrappedTaker = takerMeasure(bag.weth, nets, taker);
    nativeSide = pickSide(nativeTaker.buy, nativeTaker.sell);
    wrappedSide = pickSide(wrappedTaker.buy, wrappedTaker.sell);
  }
  const choice = [nativeSide, wrappedSide]
    .filter(Boolean)
    .sort((a, b) => (a.wei > b.wei ? -1 : a.wei < b.wei ? 1 : 0))[0];
  return choice ? { ...choice, setup: false } : { side: "", wei: 0n, setup: false };
}

async function headBlock() {
  return Number(BigInt(await readRpc("eth_blockNumber", [])));
}

async function tokenLogs(token, fromBlock, toBlock) {
  const logs = await readRpc("eth_getLogs", [{
    fromBlock: hexBlock(fromBlock),
    toBlock: hexBlock(toBlock),
    address: token,
    topics: [TRANSFER],
  }], 20000);
  return Array.isArray(logs) ? logs : [];
}

async function catchLogs(token) {
  const head = await headBlock();
  let created = Number(token.created_block) || 0;
  if (created > head) created = 0;
  let cursor = Number(token.profit_block) || 0;
  if (!cursor) {
    const stamp = Number(token.created_at) || 0;
    const headTime = Number(BigInt((await readRpc("eth_getBlockByNumber", ["latest", false]))?.timestamp || "0x0"));
    const estimated = stamp && headTime ? head - Math.ceil((headTime - stamp) / 12) - 2000 : head - 300000;
    cursor = Math.max(1, created > 1 ? created - 1 : estimated) - 1;
    if (cursor >= head) cursor = Math.max(0, head - 1);
  }
  if (cursor >= head) return { done: true, head };
  let span = Math.max(1, Math.min(20000, head - cursor));
  while (span >= 1) {
    const from = cursor + 1;
    const to = Math.min(head, from + span - 1);
    try {
      const logs = await tokenLogs(token.address, from, to);
      const rows = [];
      const seen = new Set();
      for (const log of logs) {
        const hash = lower(log.transactionHash);
        if (!hash || seen.has(hash)) continue;
        seen.add(hash);
        rows.push({ hash, block: Number(BigInt(log.blockNumber || "0x0")) });
      }
      if (rows.length) rememberSwapTxs(token.address, rows);
      setProfitBlock(token.address, to);
      token.profit_block = to;
      return { done: to >= head, head };
    } catch (error) {
      if (!limited(error) && span > 1) {
        span = Math.max(1, Math.floor(span / 4));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Profit log range could not be read");
}

async function fillTargets(token) {
  const hashes = missingSwapTargets(token.address, 8);
  if (!hashes.length) return false;
  await Promise.all(hashes.map(async (hash) => {
    const tx = await readRpc("eth_getTransactionByHash", [hash]);
    saveSwapTarget(token.address, hash, lower(tx?.to));
  }));
  return true;
}

async function traceSwap(hash) {
  return rpc(TRACE_RPC, "debug_traceTransaction", [hash, { tracer: "callTracer", tracerConfig: { withLog: true } }], 15000);
}

async function measureOne(token) {
  const team = teamAddresses(swapTargetCounts(token.address));
  const row = nextUnmeasuredSwap(token.address, team);
  if (!row) return false;
  try {
    const trace = await traceSwap(row.tx_hash);
    const pairs = listProfitPairs(token.address);
    const result = swapFromTrace(trace, token.address, pairs);
    if (result.setup) noteLiquidityAdded(token.address);
    saveSwapMeasure(token.address, row.tx_hash, result.side, result.wei.toString());
  } catch (error) {
    if (limited(error)) throw error;
    noteSwapAttempt(token.address, row.tx_hash);
    if ((Number(row.attempts) || 0) + 1 >= 3) saveSwapMeasure(token.address, row.tx_hash, "", "0");
    console.error("profit trace", token.symbol || token.address, error.message);
  }
  return true;
}

function writeTotals(token, head, done) {
  const team = teamAddresses(swapTargetCounts(token.address));
  let buy = 0n;
  let sell = 0n;
  let buys = 0;
  let sells = 0;
  for (const row of profitTotals(token.address, team)) {
    const wei = asWei(row.amount_wei);
    if (row.side === "buy") {
      buy += wei;
      buys += 1;
    } else if (row.side === "sell") {
      sell += wei;
      sells += 1;
    }
  }
  saveTokenProfit(token.address, {
    wei: (buy - sell).toString(),
    buys,
    sells,
    block: head,
    checkedAt: done ? nowSec() : token.profit_checked_at || null,
  });
  noteIncome(token.address);
}

const blockTimes = new Map();

function receiptAdded(receipt) {
  for (const log of receipt?.logs || []) {
    const topic = lower(log.topics?.[0]);
    if (ADD_TOPICS.has(topic) || LIQUIDITY_TOPICS.has(topic)) return true;
    if (topic === V4_MODIFY && signedWord(log.data, 2) !== 0n) return true;
  }
  return false;
}

function coveredThrough(txs, checked, to) {
  if (txs.length <= checked) return to;
  const last = txs[checked - 1]?.block || 0;
  if (!last) return to;
  return last;
}

function receiptBatch(txs) {
  const batch = txs.slice(0, 8);
  const block = batch[batch.length - 1]?.block || 0;
  if (!block) return batch;
  while (batch.length < txs.length && batch.length < 40 && txs[batch.length]?.block === block) batch.push(txs[batch.length]);
  return batch;
}

function receiptAddBlock(receipt) {
  for (const log of receipt?.logs || []) {
    const topic = lower(log.topics?.[0]);
    const added = ADD_TOPICS.has(topic) || (topic === V4_MODIFY && signedWord(log.data, 2) > 0n);
    if (!added) continue;
    const block = Number(BigInt(log.blockNumber || receipt.blockNumber || "0x0"));
    if (block) return block;
  }
  return 0;
}

async function blockTime(block) {
  const key = Number(block) || 0;
  if (!key) return 0;
  if (blockTimes.has(key)) return blockTimes.get(key);
  const result = await readRpc("eth_getBlockByNumber", [hexBlock(key), false], 12000);
  const stamp = Number(BigInt(result?.timestamp || "0x0"));
  if (stamp) blockTimes.set(key, stamp);
  return stamp;
}

function addOrigin(token, head) {
  const created = Number(token.created_block) || 0;
  if (created > 1 && created <= head) return created;
  const at = Number(token.created_at) || Number(token.pair_created_at) || 0;
  if (at) return Math.max(1, head - Math.ceil(Math.max(0, nowSec() - at) / 12) - 30);
  return Math.max(1, head - 2000);
}

function addStop(token, head, origin) {
  const young = (Number(token.created_at) || 0) >= nowSec() - 12 * 3600;
  if (young) return head;
  let stop = Math.min(head, origin + 50000);
  const createdAt = Number(token.created_at) || 0;
  const pairAt = Number(token.pair_created_at) || 0;
  const created = Number(token.created_block) || 0;
  if (pairAt > createdAt && created > 1) {
    stop = Math.min(head, Math.max(stop, created + Math.ceil((pairAt - createdAt) / 12) + 500));
  }
  return stop;
}

async function scanLiquidityAdd() {
  const token = nextUnlistedLiquidity(nowSec());
  if (!token) return false;
  const head = await headBlock();
  const created = Number(token.created_block) || 0;
  const young = (Number(token.created_at) || 0) >= nowSec() - 12 * 3600;
  const origin = created > 1 && created <= head ? created : Math.max(1, head - 2000);
  let cursor = Number(token.liquidity_block) || 0;
  if (!cursor || cursor < origin - 1) cursor = origin - 1;
  const stop = young ? head : Math.min(head, origin + 12000);
  if (cursor >= stop) {
    saveLiquidityCursor(token.address, stop, true);
    return false;
  }
  let span = Math.max(1, Math.min(4000, stop - cursor));
  while (span >= 1) {
    const from = cursor + 1;
    const to = Math.min(stop, from + span - 1);
    try {
      const logs = await tokenLogs(token.address, from, to);
      const txs = [];
      const seen = new Set();
      for (const log of logs) {
        const hash = lower(log.transactionHash);
        if (!hash || seen.has(hash)) continue;
        seen.add(hash);
        txs.push({ hash, block: Number(BigInt(log.blockNumber || "0x0")) });
      }
      const batch = receiptBatch(txs);
      for (const tx of batch) {
        const receipt = await readRpc("eth_getTransactionReceipt", [tx.hash], 12000);
        const addedBlock = receiptAddBlock(receipt);
        if (addedBlock || receiptAdded(receipt)) {
          const stamp = addedBlock ? await blockTime(addedBlock) : 0;
          const changed = noteLiquidityAdded(token.address, stamp);
          saveLiquidityCursor(token.address, head, true);
          if (changed) {
            alertPooledLaunch(token.address, stamp);
            console.log("liquidity add", token.symbol || token.address);
          }
          return true;
        }
      }
      const covered = coveredThrough(txs, batch.length, to);
      saveLiquidityCursor(token.address, Math.max(cursor, covered), covered >= stop);
      return true;
    } catch (error) {
      if (!limited(error) && span > 1) {
        span = Math.max(1, Math.floor(span / 4));
        continue;
      }
      throw error;
    }
  }
  return false;
}

async function scanLiquidityTime() {
  const token = nextAddTime(nowSec());
  if (!token) return false;
  const head = await headBlock();
  const young = (Number(token.created_at) || 0) >= nowSec() - 12 * 3600;
  const origin = addOrigin(token, head);
  let cursor = Number(token.liquidity_time_block) || 0;
  if (!cursor || cursor < origin - 1) cursor = origin - 1;
  const stop = addStop(token, head, origin);
  if (cursor >= stop) {
    saveAddTime(token.address, young ? stop : -1, nowSec());
    return false;
  }
  let span = Math.max(1, Math.min(4000, stop - cursor));
  while (span >= 1) {
    const from = cursor + 1;
    const to = Math.min(stop, from + span - 1);
    try {
      const logs = await tokenLogs(token.address, from, to);
      const txs = [];
      const seen = new Set();
      for (const log of logs) {
        const hash = lower(log.transactionHash);
        if (!hash || seen.has(hash)) continue;
        seen.add(hash);
        txs.push({ hash, block: Number(BigInt(log.blockNumber || "0x0")) });
      }
      const batch = receiptBatch(txs);
      for (const tx of batch) {
        const receipt = await readRpc("eth_getTransactionReceipt", [tx.hash], 12000);
        const addedBlock = receiptAddBlock(receipt);
        if (!addedBlock) continue;
        const stamp = await blockTime(addedBlock);
        if (stamp) {
          noteLiquidityAdded(token.address, stamp);
          saveAddTime(token.address, addedBlock, nowSec());
          console.log("liquidity time", token.symbol || token.address);
          return true;
        }
      }
      const covered = coveredThrough(txs, batch.length, to);
      saveAddTime(token.address, Math.max(cursor, covered), nowSec());
      return true;
    } catch (error) {
      if (!limited(error) && span > 1) {
        span = Math.max(1, Math.floor(span / 4));
        continue;
      }
      throw error;
    }
  }
  return false;
}

export async function stampCreationAdd(address) {
  const token = getToken(address);
  const known = Number(token?.liquidity_added_at) || 0;
  if (!token || known) return known;
  const hash = lower(token.created_tx);
  if (!/^0x[a-f0-9]{64}$/.test(hash)) return 0;
  const receipt = await readRpc("eth_getTransactionReceipt", [hash], 8000);
  const block = receiptAddBlock(receipt);
  if (!block) return 0;
  const stamp = await blockTime(block);
  if (stamp) noteLiquidityAdded(token.address, stamp);
  return stamp || 0;
}

let profitTurns = 0;

async function step() {
  profitTurns += 1;
  if (profitTurns % 4 === 0) {
    let stamped = false;
    for (let pass = 0; pass < 3; pass += 1) {
      if (!(await scanLiquidityTime())) break;
      stamped = true;
    }
    if (stamped) {
      await sleep(250);
      return;
    }
  }
  if (profitTurns % 4 === 2 && await scanLiquidityAdd()) {
    await sleep(250);
    return;
  }
  if (await repairOneSetup()) {
    await sleep(200);
    return;
  }
  const token = nextProfitToken(nowSec());
  if (!token) {
    await sleep(5000);
    return;
  }
  const logs = await catchLogs(token);
  if (!logs.done) {
    await sleep(150);
    return;
  }
  if (await fillTargets(token)) {
    await sleep(200);
    return;
  }
  if (await measureOne(token)) {
    writeTotals(token, Number(token.profit_block) || 0, false);
    await sleep(800);
    return;
  }
  const head = await headBlock();
  if (Number(token.profit_block) < head) {
    await sleep(100);
    return;
  }
  const team = teamAddresses(swapTargetCounts(token.address));
  if (nextUnmeasuredSwap(token.address, team)) return;
  writeTotals(token, head, true);
  await sleep(300);
}

async function repairOneSetup() {
  const row = nextSetupSwap();
  if (!row) return false;
  try {
    const trace = await traceSwap(row.tx_hash);
    const result = swapFromTrace(trace, row.token_address, listProfitPairs(row.token_address));
    if (result.setup) {
      noteLiquidityAdded(row.token_address);
      saveSwapMeasure(row.token_address, row.tx_hash, "", "0");
      const token = getToken(row.token_address);
      if (token) writeTotals(token, Number(token.profit_block) || 0, Boolean(token.profit_checked_at));
    } else markSetupChecked(row.token_address, row.tx_hash);
  } catch (error) {
    if (limited(error)) throw error;
    markSetupChecked(row.token_address, row.tx_hash);
    console.error("profit setup", row.tx_hash, error.message);
  }
  return true;
}

async function recomputeProfits() {
  beginIncomeBaseline();
  try {
    const tokens = listStoredProfits();
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      writeTotals(token, Number(token.profit_block) || 0, Boolean(token.profit_checked_at));
      if (index % 20 === 19) await sleep(0);
    }
    console.log("profit initial buys", tokens.length);
  } finally {
    finishIncomeBaseline();
  }
}

async function repairCreationSwaps() {
  const rows = listCreationSwaps();
  const tokens = new Set();
  for (const row of rows) {
    try {
      const trace = await traceSwap(row.tx_hash);
      const result = swapFromTrace(trace, row.token_address, listProfitPairs(row.token_address));
      if (result.setup) noteLiquidityAdded(row.token_address);
      saveSwapMeasure(row.token_address, row.tx_hash, result.side, result.wei.toString());
      tokens.add(row.token_address);
    } catch (error) {
      if (limited(error)) throw error;
      console.error("profit repair", row.tx_hash, error.message);
    }
  }
  for (const address of tokens) {
    const token = getToken(address);
    if (token) writeTotals(token, Number(token.profit_block) || 0, Boolean(token.profit_checked_at));
  }
}

async function runProfitWatch() {
  console.log("Token profit is calculated apart from launch detection");
  try {
    await recomputeProfits();
  } catch (error) {
    console.error("profit initial buys", error.message);
  }
  try {
    await repairCreationSwaps();
  } catch (error) {
    console.error("profit repair", error.message);
  }
  while (true) {
    try {
      await step();
    } catch (error) {
      console.error("profit", error.message);
      await sleep(limited(error) ? 15000 : 5000);
    }
  }
}

export function startProfitWatch() {
  if (started) return;
  started = true;
  const worker = new Worker(new URL("./profit.js", import.meta.url));
  worker.on("error", (error) => console.error("profit watch", error.message));
  worker.on("exit", (code) => {
    started = false;
    if (code !== 0) setTimeout(() => startProfitWatch(), 2000);
  });
}

if (parentPort) runProfitWatch();
