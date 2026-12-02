import { parentPort, Worker } from "node:worker_threads";
import { getSettings, listBuyers, listTrackedTokens, saveBuyerTrades, saveSettings } from "./db.js";
import { notifyBuyerTrades } from "./telegram.js";
import { formatSwapAmount, sleep } from "./util.js";

const RPCS = ["https://rpc.mevblocker.io", "https://rpc.flashbots.net", "https://eth.drpc.org"];
const TRACE_RPC = "https://eth.drpc.org";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const POOL = "0x000000000004444c5dc75cb358380d2e3de08a90";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ETH_USD = "0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419";
const QUOTES = new Set([
  WETH,
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "0xdac17f958d2ee523a2206206994597c13d831ec7",
  "0x6b175474e89094c44da98b954eedeac495271d0f",
]);

let started = false;

async function rpc(method, params) {
  let last = "Buyer log request failed";
  for (const url of RPCS) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        last = `Buyer log request failed (${response.status})`;
        continue;
      }
      const payload = await response.json();
      if (payload.error) {
        last = payload.error.message || last;
        continue;
      }
      return payload.result;
    } catch (error) {
      last = error.message || last;
    }
  }
  throw new Error(last);
}

function topicAddress(topic) {
  const hex = String(topic || "");
  if (hex.length < 42) return "";
  return `0x${hex.slice(-40).toLowerCase()}`;
}

function hexBlock(number) {
  return `0x${Number(number).toString(16)}`;
}

function padTopic(address) {
  return `0x${String(address).slice(2).toLowerCase().padStart(64, "0")}`;
}

async function getLogs(filter) {
  const logs = await rpc("eth_getLogs", [filter]);
  return Array.isArray(logs) ? logs : [];
}

async function tokenLogs(addresses, fromBlock, toBlock) {
  if (!addresses.length) return [];
  const logs = [];
  for (let index = 0; index < addresses.length; index += 80) {
    const chunk = [];
    for (let cursor = index; cursor < Math.min(addresses.length, index + 80); cursor += 40) {
      chunk.push(getLogs({
        fromBlock: hexBlock(fromBlock),
        toBlock: hexBlock(toBlock),
        address: addresses.slice(cursor, cursor + 40),
        topics: [TRANSFER],
      }));
    }
    for (const page of await Promise.all(chunk)) logs.push(...page);
  }
  return logs;
}

async function directBuyerTxs(buyers, fromBlock, toBlock) {
  const wanted = new Set(buyers.map((buyer) => buyer.address));
  const numbers = [];
  for (let block = fromBlock; block <= toBlock; block += 1) numbers.push(block);
  const hashes = new Set();
  await runPool(numbers, 4, async (number) => {
    const block = await rpc("eth_getBlockByNumber", [hexBlock(number), true]);
    for (const tx of block?.transactions || []) {
      const from = String(tx.from || "").toLowerCase();
      const to = String(tx.to || "").toLowerCase();
      if (!wanted.has(from) && !wanted.has(to)) continue;
      const hash = String(tx.hash || "").toLowerCase();
      if (hash) hashes.add(hash);
    }
  });
  return hashes;
}

async function buyerTouchLogs(buyers, fromBlock, toBlock) {
  const topics = buyers.map((buyer) => padTopic(buyer.address));
  if (!topics.length) return [];
  const range = { fromBlock: hexBlock(fromBlock), toBlock: hexBlock(toBlock) };
  const [sent, received] = await Promise.all([
    getLogs({ ...range, topics: [TRANSFER, topics] }),
    getLogs({ ...range, topics: [TRANSFER, null, topics] }),
  ]);
  return [...sent, ...received];
}

async function runPool(items, limit, fn) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
}

async function traceTx(hash) {
  const response = await fetch(TRACE_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "debug_traceTransaction",
      params: [hash, { tracer: "callTracer", tracerConfig: { withLog: true } }],
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`Buyer trace failed (${response.status})`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "Buyer trace failed");
  return payload.result;
}

let ethPrice = { at: 0, usd: 0 };

async function ethUsd() {
  if (ethPrice.usd > 0 && Date.now() - ethPrice.at < 60_000) return ethPrice.usd;
  const raw = await rpc("eth_call", [{ to: ETH_USD, data: "0x50d25bcd" }, "latest"]);
  const usd = Number(BigInt(raw || "0x0")) / 1e8;
  if (usd > 0) ethPrice = { at: Date.now(), usd };
  return usd > 0 ? usd : 0;
}

async function blockTime(number, cache) {
  if (cache.has(number)) return cache.get(number);
  const block = await rpc("eth_getBlockByNumber", [hexBlock(number), false]);
  const timestamp = Number(BigInt(block?.timestamp || "0x0"));
  cache.set(number, timestamp);
  return timestamp;
}

function ownTokenMoves(frame) {
  const moves = [];
  for (const log of frame.logs || []) {
    if (String(log.topics?.[0] || "").toLowerCase() !== TRANSFER) continue;
    const token = String(log.address || "").toLowerCase();
    if (QUOTES.has(token)) continue;
    const src = topicAddress(log.topics?.[1]);
    const dst = topicAddress(log.topics?.[2]);
    let raw = 0n;
    try {
      raw = BigInt(log.data || "0x0");
    } catch {
      raw = 0n;
    }
    if (raw > 0n) moves.push({ token, src, dst });
  }
  return moves;
}

function wethMoves(frame) {
  const moves = [];
  for (const log of frame.logs || []) {
    if (String(log.topics?.[0] || "").toLowerCase() !== TRANSFER) continue;
    if (String(log.address || "").toLowerCase() !== WETH) continue;
    const src = topicAddress(log.topics?.[1]);
    const dst = topicAddress(log.topics?.[2]);
    let wei = 0n;
    try {
      wei = BigInt(log.data || "0x0");
    } catch {
      wei = 0n;
    }
    if (wei > 0n && src && dst && src !== dst) moves.push({ src, dst, wei });
  }
  return moves;
}

function addWei(map, address, wei) {
  if (!address || wei <= 0n) return;
  map.set(address, (map.get(address) || 0n) + wei);
}

function frameValue(frame) {
  try {
    return frame.value ? BigInt(frame.value) : 0n;
  } catch {
    return 0n;
  }
}

function analyzeFrame(frame) {
  const from = String(frame.from || "").toLowerCase();
  const to = String(frame.to || "").toLowerCase();
  const value = frameValue(frame);
  const node = {
    tokens: ownTokenMoves(frame).map((move) => move.token),
    addresses: new Set([from, to]),
    poolSpend: new Map(),
    poolReceive: new Map(),
    wethOut: new Map(),
    wethIn: new Map(),
    children: [],
  };
  if (to === POOL) addWei(node.poolSpend, from, value);
  if (from === POOL) addWei(node.poolReceive, to, value);
  for (const move of ownTokenMoves(frame)) {
    node.addresses.add(move.src);
    node.addresses.add(move.dst);
  }
  for (const move of wethMoves(frame)) {
    addWei(node.wethOut, move.src, move.wei);
    addWei(node.wethIn, move.dst, move.wei);
    node.addresses.add(move.src);
    node.addresses.add(move.dst);
  }
  for (const call of frame.calls || []) {
    const child = analyzeFrame(call);
    node.children.push(child);
    node.tokens.push(...child.tokens);
    for (const [address, wei] of child.poolSpend) addWei(node.poolSpend, address, wei);
    for (const [address, wei] of child.poolReceive) addWei(node.poolReceive, address, wei);
    for (const [address, wei] of child.wethOut) addWei(node.wethOut, address, wei);
    for (const [address, wei] of child.wethIn) addWei(node.wethIn, address, wei);
    for (const address of child.addresses) node.addresses.add(address);
  }
  return node;
}

function remaining(total, used, address) {
  const value = (total.get(address) || 0n) - (used.get(address) || 0n);
  return value > 0n ? value : 0n;
}

function once(pool, weth) {
  if (pool > 0n && weth > 0n && pool === weth) return pool;
  return (pool > 0n ? pool : 0n) + (weth > 0n ? weth : 0n);
}

function buyerZones(node, buyers, tracked) {
  const nested = node.children.flatMap((child) => buyerZones(child, buyers, tracked));
  const tokens = [...new Set(node.tokens.filter((token) => tracked.has(token)))];
  if (!tokens.length) return nested;
  const known = new Map(buyers.map((buyer) => [buyer.address, buyer]));
  const usedSpend = new Map();
  const usedReceive = new Map();
  const usedOut = new Map();
  const usedIn = new Map();
  for (const zone of nested) {
    addWei(usedSpend, zone.buyer, zone.poolTo);
    addWei(usedReceive, zone.buyer, zone.poolFrom);
    addWei(usedOut, zone.buyer, zone.wethOut);
    addWei(usedIn, zone.buyer, zone.wethIn);
  }
  const zones = [];
  const seen = new Set([
    ...node.poolSpend.keys(),
    ...node.poolReceive.keys(),
    ...node.wethOut.keys(),
    ...node.wethIn.keys(),
  ]);
  for (const address of seen) {
    const buyer = known.get(address);
    if (!buyer) continue;
    const poolTo = remaining(node.poolSpend, usedSpend, address);
    const poolFrom = remaining(node.poolReceive, usedReceive, address);
    const wethOut = remaining(node.wethOut, usedOut, address);
    const wethIn = remaining(node.wethIn, usedIn, address);
    const spend = once(poolTo, wethOut);
    const receive = once(poolFrom, wethIn);
    if (spend <= 0n && receive <= 0n) continue;
    zones.push({
      buyer: address,
      buyers: [buyer],
      tokens,
      poolTo,
      poolFrom,
      wethOut,
      wethIn,
      ethToPool: spend,
      ethFromPool: receive,
    });
  }
  return nested.concat(zones);
}

export function tradesFromTrace(trace, { hash, blockNumber, buyers, tokens, ethUsd }) {
  if (!trace) return [];
  const zones = buyerZones(analyzeFrame(trace), buyers, tokens);
  const grouped = new Map();
  for (const zone of zones) {
    for (const buyer of zone.buyers) {
      for (const tokenAddress of zone.tokens) {
        const key = `${buyer.id}|${tokenAddress}`;
        const row = grouped.get(key) || { buyer, tokenAddress, buy: 0n, sell: 0n };
        row.buy += zone.ethToPool;
        row.sell += zone.ethFromPool;
        grouped.set(key, row);
      }
    }
  }
  const trades = [];
  for (const row of grouped.values()) {
    const side = row.buy >= row.sell ? "buy" : "sell";
    const wei = side === "buy" ? row.buy : row.sell;
    if (wei <= 0n) continue;
    const token = tokens.get(row.tokenAddress);
    const amountUsd = ethUsd > 0 ? Math.round((Number(wei) / 1e18) * ethUsd * 100) / 100 : null;
    trades.push({
      buyerId: row.buyer.id,
      tokenAddress: token.address,
      txHash: hash,
      blockNumber,
      side,
      amount: Number(wei) / 1e18,
      amountUsd,
      amountWei: wei.toString(),
      amountLabel: formatSwapAmount(wei, amountUsd),
      marketCap: Number(token.market_cap) > 0 ? Number(token.market_cap) : null,
      buyerLabel: row.buyer.label || "",
      buyerAddress: row.buyer.address,
      tokenSymbol: token.symbol || "",
      tokenName: token.name || "",
      tokenCreatedAt: Number(token.created_at) || 0,
      tokenAddedAt: Number(token.liquidity_added_at) || 0,
    });
  }
  return trades;
}

function logHash(log) {
  return String(log.transactionHash || "").toLowerCase();
}

const traceFails = new Map();

async function tracedSwap(item) {
  try {
    const trace = await traceTx(item.hash);
    traceFails.delete(item.hash);
    return trace;
  } catch (error) {
    const count = (traceFails.get(item.hash) || 0) + 1;
    traceFails.set(item.hash, count);
    if (count >= 3) {
      traceFails.delete(item.hash);
      console.error("buyer trace skipped", item.hash, error.message);
      return null;
    }
    throw error;
  }
}

const receiptFails = new Map();

async function readReceipt(hash) {
  try {
    const receipt = await rpc("eth_getTransactionReceipt", [hash]);
    if (!receipt) throw new Error("Buyer receipt missing");
    receiptFails.delete(hash);
    return receipt;
  } catch (error) {
    const count = (receiptFails.get(hash) || 0) + 1;
    receiptFails.set(hash, count);
    if (count >= 3) {
      receiptFails.delete(hash);
      console.error("buyer receipt skipped", hash, error.message);
      return null;
    }
    throw error;
  }
}

function trackedTransfer(log, tokens) {
  if (String(log.topics?.[0] || "").toLowerCase() !== TRANSFER) return false;
  const token = String(log.address || "").toLowerCase();
  return Boolean(token) && tokens.has(token) && !QUOTES.has(token);
}

async function buyerHashes(buyers, block) {
  const [touched, direct] = await Promise.all([
    buyerTouchLogs(buyers, block, block).catch((error) => {
      console.error("buyer wallet logs", error.message);
      return null;
    }),
    directBuyerTxs(buyers, block, block).catch((error) => {
      console.error("buyer block filter", error.message);
      return null;
    }),
  ]);
  if (touched == null || direct == null) return null;
  return new Set([
    ...(touched || []).map(logHash).filter(Boolean),
    ...(direct || []),
  ]);
}

async function candidateSwaps(buyers, tokens, block) {
  const wanted = await buyerHashes(buyers, block);
  if (!wanted) {
    const logs = await tokenLogs([...tokens.keys()], block, block);
    const byHash = new Map();
    for (const log of logs) {
      const hash = logHash(log);
      if (!hash || !trackedTransfer(log, tokens)) continue;
      byHash.set(hash, { hash, blockNumber: block });
    }
    return [...byHash.values()];
  }
  const found = [];
  await runPool([...wanted], 8, async (hash) => {
    const receipt = await readReceipt(hash);
    if (!receipt || (receipt.status && BigInt(receipt.status) === 0n)) return;
    if (!(receipt.logs || []).some((log) => trackedTransfer(log, tokens))) return;
    found.push({ hash, blockNumber: Number(BigInt(receipt.blockNumber || hexBlock(block))) });
  });
  return found;
}

async function readBlock(buyers, tokenRows, block) {
  const tokens = new Map(tokenRows.map((token) => [String(token.address).toLowerCase(), token]));
  for (const quote of QUOTES) tokens.delete(quote);
  const known = buyers.map((buyer) => ({ ...buyer, address: String(buyer.address).toLowerCase() }));
  const items = await candidateSwaps(known, tokens, block);
  if (!items.length) return [];
  const price = await ethUsd();
  const trades = [];
  await runPool(items, 4, async (item) => {
    const trace = await tracedSwap(item);
    if (!trace) return;
    trades.push(...tradesFromTrace(trace, {
      hash: item.hash,
      blockNumber: item.blockNumber,
      buyers: known,
      tokens,
      ethUsd: price,
    }));
  });
  const timestamp = await blockTime(block, new Map());
  for (const trade of trades) trade.timestamp = timestamp;
  return trades.filter((trade) => trade.timestamp);
}

async function tick() {
  const buyers = listBuyers();
  if (!buyers.length) return;
  const watching = buyers.filter((buyer) => Number(buyer.enabled) !== 0);
  const head = Number(BigInt(await rpc("eth_blockNumber", [])));
  if (!head) return;
  const saved = Number(getSettings().buyerSeenBlock) || 0;
  if (!saved || saved > head) {
    saveSettings({ buyerSeenBlock: String(Math.max(0, head - 1)) });
    return;
  }
  if (saved >= head) return;
  const fromBlock = saved + 1;
  const behind = head - saved;
  const span = behind > 40 ? 16 : behind > 8 ? 8 : behind;
  const toBlock = Math.min(head, saved + span);
  if (!watching.length) {
    saveSettings({ buyerSeenBlock: String(toBlock) });
    return;
  }
  for (let block = fromBlock; block <= toBlock; block += 1) {
    const trades = await readBlock(watching, listTrackedTokens(), block);
    const fresh = saveBuyerTrades(trades);
    saveSettings({ buyerSeenBlock: String(block) });
    if (fresh.length) notifyBuyerTrades(fresh);
  }
}

function runBuyerWatch() {
  const loop = async () => {
    console.log("Buyer trades are watched on their own, apart from launch detection");
    while (true) {
      const before = Number(getSettings().buyerSeenBlock) || 0;
      try {
        await tick();
      } catch (error) {
        console.error("buyer watch", error.message);
        await sleep(5000);
        continue;
      }
      const after = Number(getSettings().buyerSeenBlock) || 0;
      await sleep(after > before ? 400 : 2000);
    }
  };
  loop();
}

export function startBuyerWatch() {
  if (started) return;
  started = true;
  const worker = new Worker(new URL("./buyers.js", import.meta.url));
  worker.on("error", (error) => console.error("buyer watch", error.message));
  worker.on("exit", (code) => {
    started = false;
    if (code !== 0) setTimeout(() => startBuyerWatch(), 2000);
  });
}

if (parentPort) runBuyerWatch();
