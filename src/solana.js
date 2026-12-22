import { parentPort, Worker } from "node:worker_threads";
import {
  applySolCapBands,
  ensureSolRival,
  getSettings,
  listRecentSolMints,
  listSolBandAlerts,
  listSolBalanceTargets,
  listSolDevs,
  listSolDevWatch,
  listSolRivals,
  listSolTokenMints,
  listUnalertedSolLaunches,
  listUnalertedSolPaid,
  markSolBackfill,
  markSolLaunchAlerted,
  markSolPaidAlerted,
  markSolCapRugAlerted,
  markSolRugAlerted,
  noteDexPenalty,
  markKnownSolDevLaunches,
  markSolDevLaunched,
  markSolSeen,
  markSolThinAlerted,
  releaseSolCapRugAlert,
  releaseSolLaunchAlert,
  releaseSolPaidAlert,
  releaseSolRugAlert,
  releaseSolThinAlert,
  saveSolLaunchBalance,
  saveSolPaid,
  resetSolRugBalances,
  saveSolRugBalance,
  saveSolDev,
  saveSolToken,
  setSolCursor,
  setSolDevCursor,
  setSolFunderProgress,
  solPaidBaseline,
  solSnapshot,
  updateSolMarket,
} from "./db.js";
import { notifySolLaunch, notifySolPaid, notifySolRug, notifySolStatus } from "./telegram.js";
import { detectNow } from "./clock.js";
import { nowSec, sleep } from "./util.js";

const RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
const SOL_MINT = "So11111111111111111111111111111111111111112";
const SEEDS = [
  { address: "FcSCwPNo9jEi6T2hpJyS6Qyf7gnbCQBMRp9j4EQq4G58", label: "Pain", color: "#ffb020", funder: "u6PJ8DtQuPFnfmwHbGFULQ4u4EgjDiyYKjVEsynXq2w" },
  { address: "ZXezTa6K1KEtbZwodqu6ScPWraVVdu1Y1AjotR5se5p", label: "Hunter", color: "#8eb6ff", funder: "4MwyhDLmKumFYfMxdWDxPyyHWKikJQGN1PzhdNdcn2hA" },
  { address: "FPjaxwXXxVg961ryDnMwa7Swxn96EgV6PDqKPjHSyANv", label: "Bahu", color: "#c9a6ff", funder: "BtHPyiFKidC56Kw7p5VG1joo9WVamqc28diK5QcJ6zqW" },
  { address: "EGGuvXireJ5CVbpBpkAFNFeo3x9yBG16P6ztQGcrYP9n", label: "Cacao", color: "#79e3d6", funder: "ABNL41SwMLVRaCq6okEWsWyvLwm56nazUNwMrTHgmuyf" },
  { address: "H7pg45TvjQeHGwPPpntWDbJ9soTA7gnjfDDMXXdmNyPH", label: "Doremon", color: "#ff8f70", funder: "B48kNVXs4YK4amkBCH2XokQiv1SeiVQGHDR17xDeKAAn" },
];
const FEEDS = [
  "https://api.dexscreener.com/token-profiles/latest/v1",
  "https://api.dexscreener.com/token-profiles/recent-updates/v1",
  "https://api.dexscreener.com/community-takeovers/latest/v1",
  "https://api.dexscreener.com/ads/latest/v1",
  "https://api.dexscreener.com/token-boosts/latest/v1",
];
const ORDER_LABELS = {
  tokenProfile: "Token info update",
  communityTakeover: "Community takeover",
  tokenAd: "Token ad",
  trendingBarAd: "Trending bar ad",
};

let started = false;
let lastSolLimit = 0;
const notOurs = new Map();
const gmgnWait = new Map();
let gmgnSeq = 0;
const pending = new Set();
const txMisses = new Map();
const launchMissed = new Set();
let rpcCursor = 0;
let paidCursor = 0;
let devActivityCursor = 0;
let balanceCursor = 0;
let rugCursor = 0;
let lastDextools = 0;
let lastGmgn = 0;

function seedRivals() {
  for (const rival of SEEDS) ensureSolRival(rival);
  for (const rival of listSolRivals()) {
    if (rival.address) saveSolDev(rival.id, rival.address, "dev");
  }
  markKnownSolDevLaunches();
}

export function startSolWatch() {
  seedRivals();
  if (started) return;
  started = true;
  const worker = new Worker(new URL("./solana.js", import.meta.url));
  worker.on("error", (error) => console.error("solana watch", error.message));
  worker.on("message", async (message) => {
    if (!message) return;
    if (message.type === "dex") {
      try {
        const { readDexFeed } = await import("./dex-feed.js");
        const rows = await readDexFeed(message.url, message.timeout || 8000);
        worker.postMessage({ type: "dex", id: message.id, rows });
      } catch (error) {
        worker.postMessage({ type: "dex", id: message.id, error: error.message || "Dexscreener feed failed" });
      }
      return;
    }
    if (message.type === "dexfetch") {
      try {
        const { fetchDex } = await import("./dex-feed.js");
        const response = await fetchDex(message.url, message.timeout || 8000);
        const text = await response.text();
        worker.postMessage({ type: "dexfetch", id: message.id, status: response.status, text });
      } catch (error) {
        worker.postMessage({ type: "dexfetch", id: message.id, error: error.message || "Dexscreener request failed" });
      }
      return;
    }
    if (message.type !== "gmgn") return;
    try {
      const { evaluateGmgn } = await import("./gmgn.js");
      const value = await evaluateGmgn(message.expression, message.timeout || 12000);
      worker.postMessage({ type: "gmgn", id: message.id, value });
    } catch (error) {
      worker.postMessage({ type: "gmgn", id: message.id, error: error.message || "GMGN browser failed" });
    }
  });
  worker.on("exit", (code) => {
    if (code !== 0) {
      started = false;
      setTimeout(() => startSolWatch(), 2000);
    }
  });
}

function gmgnEvaluate(expression, timeout = 12000) {
  if (!parentPort) return Promise.reject(new Error("GMGN page is not available"));
  const id = ++gmgnSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      gmgnWait.delete(id);
      reject(new Error("GMGN browser timed out"));
    }, timeout + 20000);
    gmgnWait.set(id, { resolve, reject, timer });
    parentPort.postMessage({ type: "gmgn", id, expression, timeout });
  });
}

const dexWait = new Map();
let dexSeq = 0;

function fetchSharedDex(url, timeout = 8000) {
  if (!parentPort) return Promise.reject(new Error("Dexscreener request is not available"));
  const id = ++dexSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      dexWait.delete(id);
      reject(new Error("Dexscreener request timed out"));
    }, timeout + 12000);
    dexWait.set(id, { resolve, reject, timer });
    parentPort.postMessage({ type: "dexfetch", id, url, timeout });
  }).then((result) => ({
    ok: result.status >= 200 && result.status < 300,
    status: result.status,
    json: async () => JSON.parse(result.text || "null"),
  }));
}

function readSharedDexFeed(url, timeout = 8000) {
  if (!parentPort) return Promise.reject(new Error("Dexscreener feed is not available"));
  const id = ++dexSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      dexWait.delete(id);
      reject(new Error("Dexscreener feed timed out"));
    }, timeout + 12000);
    dexWait.set(id, { resolve, reject, timer });
    parentPort.postMessage({ type: "dex", id, url, timeout });
  });
}

if (parentPort) {
  parentPort.on("message", (message) => {
    if (!message) return;
    if (message.type === "dex" || message.type === "dexfetch") {
      const pending = dexWait.get(message.id);
      if (!pending) return;
      dexWait.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error));
      else if (message.type === "dexfetch") pending.resolve({ status: message.status, text: message.text || "" });
      else pending.resolve(message.rows || []);
      return;
    }
    if (message.type !== "gmgn") return;
    const pending = gmgnWait.get(message.id);
    if (!pending) return;
    gmgnWait.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.value);
  });
}

async function rpc(method, params) {
  let lastError = null;
  for (let attempt = 0; attempt < RPCS.length; attempt += 1) {
    const url = RPCS[(rpcCursor + attempt) % RPCS.length];
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(8000),
      });
      const payload = await response.json();
      if (payload.error) throw new Error(payload.error.message || "Solana RPC failed");
      rpcCursor = (rpcCursor + attempt) % RPCS.length;
      return payload.result;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Solana RPC failed");
}

function mintsOf(tx) {
  const rows = [...(tx?.meta?.postTokenBalances || []), ...(tx?.meta?.preTokenBalances || [])];
  const mints = new Set();
  for (const row of rows) {
    const mint = String(row.mint || "");
    if (mint && mint !== SOL_MINT) mints.add(mint);
  }
  return [...mints];
}

async function creatorRows(mints) {
  const known = new Set(listSolTokenMints());
  const wanted = mints
    .filter((mint) => mint && !known.has(mint) && (notOurs.get(mint) || 0) < Date.now() && !pending.has(mint))
    .slice(0, 8);
  if (!wanted.length) return [];
  for (const mint of wanted) pending.add(mint);
  try {
    const value = await gmgnEvaluate(`(async () => {
      const response = await fetch("/mrwapi/v1/multi_token_info", {
        method: "POST",
        credentials: "include",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ chain: "sol", addresses: ${JSON.stringify(wanted)} })
      });
      if (!response.ok) return [];
      const json = await response.json();
      return (Array.isArray(json.data) ? json.data : []).map((row) => ({
        address: String(row.address || ""),
        creator: String(row.creator_address || ""),
        name: String(row.name || ""),
        symbol: String(row.symbol || ""),
        createdAt: Number(row.creation_timestamp) || 0
      }));
    })()`);
    const rows = Array.isArray(value) ? value : [];
    const found = new Set(rows.map((row) => row.address));
    for (const mint of wanted) {
      if (!found.has(mint)) notOurs.set(mint, Date.now() + 20_000);
    }
    return rows;
  } finally {
    for (const mint of wanted) pending.delete(mint);
  }
}

const MIN_FUND_LAMPORTS = 1_000_000;
const FUND_LOOKBACK_SEC = 36 * 3600;
const FUND_DISCOVER_SEC = 30 * 24 * 3600;
const SKIP_ACCOUNTS = new Set([
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "ComputeBudget111111111111111111111111111111",
  SOL_MINT,
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ",
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
]);
let devCache = { at: 0, map: new Map() };
const funderMiss = new Map();
const fillingDev = new Set();

function rememberDev(address, rivalId) {
  devCache.map.set(address, rivalId);
  devCache.at = Date.now();
}

function devMap() {
  if (Date.now() - devCache.at > 3000 || !devCache.map.size) {
    devCache = {
      at: Date.now(),
      map: new Map(listSolDevs().map((dev) => [dev.address, dev.rival_id])),
    };
  }
  return devCache.map;
}

function rivalForCreator(rivals, creator) {
  if (!creator) return null;
  const direct = rivals.find((rival) => rival.enabled && rival.address === creator);
  if (direct) return direct;
  const rivalId = devMap().get(creator);
  if (!rivalId) return null;
  return rivals.find((rival) => rival.enabled && rival.id === rivalId) || null;
}

function rivalByDev(rivals, creator) {
  return rivalForCreator(rivals, creator);
}

function instructionLists(tx) {
  const lists = [tx?.transaction?.message?.instructions || []];
  for (const inner of tx?.meta?.innerInstructions || []) lists.push(inner.instructions || []);
  return lists;
}

function solRecipients(tx, funder) {
  const found = new Set();
  const programs = new Set();
  for (const list of instructionLists(tx)) {
    for (const ix of list) {
      if (ix?.programId) programs.add(String(ix.programId));
      const program = String(ix?.program || "");
      const programId = String(ix?.programId || "");
      if (program !== "system" && programId !== "11111111111111111111111111111111") continue;
      const info = ix?.parsed?.info || {};
      const lamports = Number(info.lamports) || 0;
      if (lamports < MIN_FUND_LAMPORTS || info.source !== funder) continue;
      const dest = ix?.parsed?.type === "createAccount" ? info.newAccount : info.destination;
      if (!dest || dest === funder || SKIP_ACCOUNTS.has(dest)) continue;
      found.add(dest);
    }
  }
  const keys = accountKeys(tx);
  const index = keys.indexOf(funder);
  const pre = tx?.meta?.preBalances || [];
  const post = tx?.meta?.postBalances || [];
  const spent = index >= 0 ? Number(pre[index]) - Number(post[index]) : 0;
  if (spent > MIN_FUND_LAMPORTS) {
    for (let i = 0; i < keys.length; i += 1) {
      if (i === index) continue;
      const gain = Number(post[i]) - Number(pre[i]);
      const dest = keys[i];
      if (gain < MIN_FUND_LAMPORTS || !dest || dest === funder || SKIP_ACCOUNTS.has(dest) || programs.has(dest)) continue;
      found.add(dest);
    }
  }
  return [...found];
}

function reservedWallets(rivals) {
  const reserved = new Set(SKIP_ACCOUNTS);
  for (const rival of rivals) {
    if (rival.address) reserved.add(rival.address);
    if (rival.funder) reserved.add(rival.funder);
  }
  return reserved;
}

function accountKeys(tx) {
  return (tx?.transaction?.message?.accountKeys || []).map((key) => (typeof key === "string" ? key : key.pubkey));
}

function lamportsAt(tx, owner, side) {
  const index = accountKeys(tx).indexOf(owner);
  if (index < 0) return "";
  const value = tx?.meta?.[side]?.[index];
  return Number.isInteger(value) && value >= 0 ? String(value) : "";
}

function postLamports(tx, owner) {
  return lamportsAt(tx, owner, "postBalances");
}

function createsMint(tx, mint) {
  const logs = tx?.meta?.logMessages || [];
  if (!logs.some((line) => /Instruction: Create(?:V2)?\b/.test(line))) return false;
  return mintsOf(tx).includes(mint);
}

function rugsPool(tx, mint) {
  const logs = tx?.meta?.logMessages || [];
  if (logs.some((line) => /Instruction: Migrate\b/.test(line))) return false;
  if (!logs.some((line) => /Instruction: (?:Withdraw|RemoveLiquidity|RemoveAllLiquidity|DecreaseLiquidity(?:V2)?)\b/.test(line))) return false;
  if (createsMint(tx, mint)) return false;
  return mintsOf(tx).includes(mint);
}

function mintRaw(tx, owner, mint, side) {
  const rows = tx?.meta?.[side] || [];
  const keys = accountKeys(tx);
  let seen = false;
  let total = 0n;
  for (const row of rows) {
    if (row.mint !== mint) continue;
    const holder = row.owner || keys[row.accountIndex] || "";
    if (holder !== owner) continue;
    seen = true;
    try {
      total += BigInt(row.uiTokenAmount?.amount || "0");
    } catch {
      /* skip a malformed token amount */
    }
  }
  return seen ? total : null;
}

function devSold(tx, dev, mint) {
  if (!tx || createsMint(tx, mint)) return false;
  const logs = tx?.meta?.logMessages || [];
  if (!logs.some((line) => /Instruction: (?:Sell(?:V2)?|PumpSwapSell)\b/.test(line))) return false;
  const before = mintRaw(tx, dev, mint, "preTokenBalances");
  const after = mintRaw(tx, dev, mint, "postTokenBalances");
  return before != null && before > 0n && (after == null || after < before);
}

function devSoldOut(tx, dev, mint) {
  if (!devSold(tx, dev, mint)) return false;
  const logs = tx?.meta?.logMessages || [];
  if (logs.some((line) => /Instruction: Migrate\b/.test(line))) return false;
  const after = mintRaw(tx, dev, mint, "postTokenBalances");
  return after == null || after === 0n;
}

const pendingExit = new Map();
let rugSweep = null;

function saveExit(token, exit) {
  const fresh = exit.blockTime > 0 && detectNow() - exit.blockTime <= 15 * 60;
  const alerted = exit.pool && fresh ? 0 : 1;
  const saved = saveSolRugBalance(token.address, exit.sol, exit.signature, exit.blockTime, alerted);
  if (saved) {
    pendingExit.delete(token.address);
    console.log("solana pnl", token.symbol || token.address.slice(0, 6), exit.pool ? "pool" : "sold");
  }
  return saved;
}

function rememberExit(token, exit) {
  const previous = pendingExit.get(token.address);
  if (previous && previous.blockTime > exit.blockTime) return;
  if (previous && previous.blockTime === exit.blockTime && previous.pool && !exit.pool) return;
  pendingExit.set(token.address, exit);
  if (exit.pool || token.status === "rugged") saveExit(token, exit);
  refreshAfterExit(token.address);
}

function applyTxBalances(tx, dev, signature, blockTime) {
  const sol = postLamports(tx, dev);
  if (!sol) return;
  const tracked = listSolBalanceTargets().filter((token) => token.dev === dev);
  for (const token of tracked) {
    if (createsMint(tx, token.address)) saveSolLaunchBalance(token.address, sol, signature);
    const pool = rugsPool(tx, token.address);
    const soldOut = devSoldOut(tx, dev, token.address);
    if (pool || soldOut) rememberExit(token, { sol, signature, blockTime: blockTime || 0, pool });
    else if (devSold(tx, dev, token.address)) refreshAfterExit(token.address);
  }
}

async function findDevExit(token) {
  const cached = pendingExit.get(token.address);
  if (cached) return cached;
  let before = "";
  for (let page = 0; page < 8; page += 1) {
    const signatures = await rpc("getSignaturesForAddress", [
      token.dev,
      { limit: 25, before: before || undefined, commitment: "confirmed" },
    ]);
    if (!Array.isArray(signatures) || !signatures.length) return null;
    for (const row of signatures) {
      if (row.err) continue;
      if (token.created_at && row.blockTime && row.blockTime < token.created_at - 30) return null;
      const tx = await readTx(row.signature).catch(() => null);
      if (!tx) continue;
      const sol = postLamports(tx, token.dev);
      if (!sol) continue;
      const pool = rugsPool(tx, token.address);
      if (!pool && !devSoldOut(tx, token.dev, token.address)) continue;
      return { sol, signature: row.signature, blockTime: row.blockTime || 0, pool };
    }
    const oldest = signatures[signatures.length - 1];
    if (token.created_at && oldest.blockTime && oldest.blockTime < token.created_at - 30) return null;
    before = oldest.signature;
  }
  return null;
}

async function captureRuggedNow(address) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = listSolBalanceTargets().find((item) => item.address === address);
    if (!token || token.rug_lamports || token.status !== "rugged" || !token.dev) return;
    try {
      const exit = await findDevExit(token);
      if (exit) {
        saveExit(token, exit);
        return;
      }
    } catch (error) {
      console.error("solana rug balance", error.message);
    }
    if (detectNow() - (Number(token.created_at) || 0) > 30 * 60) return;
    await sleep(1000);
  }
}

async function sweepDevExits(dev, tokens) {
  const open = new Map(tokens.filter((token) => token.status === "rugged" && !token.rug_lamports).map((token) => [token.address, token]));
  if (!open.size) return;
  const floor = Math.min(...[...open.values()].map((token) => Number(token.created_at) || 0)) - 60;
  let before = "";
  for (let page = 0; page < 6 && open.size; page += 1) {
    const signatures = await rpc("getSignaturesForAddress", [
      dev,
      { limit: 1000, before: before || undefined, commitment: "confirmed" },
    ]);
    if (!Array.isArray(signatures) || !signatures.length) break;
    const relevant = [];
    let passed = false;
    for (const row of signatures) {
      if (row.blockTime && row.blockTime < floor) {
        passed = true;
        break;
      }
      if (!row.err) relevant.push(row);
    }
    for (let index = 0; index < relevant.length && open.size; index += 4) {
      const batch = relevant.slice(index, index + 4);
      const txs = await Promise.all(batch.map(async (row) => [row, await readTx(row.signature).catch(() => null)]));
      for (const [row, tx] of txs) {
        if (!tx || !open.size) continue;
        const sol = postLamports(tx, dev);
        if (!sol) continue;
        for (const token of [...open.values()]) {
          if (row.blockTime && token.created_at && row.blockTime < token.created_at - 30) continue;
          const pool = rugsPool(tx, token.address);
          if (!pool && !devSoldOut(tx, dev, token.address)) continue;
          saveExit(token, { sol, signature: row.signature, blockTime: row.blockTime || 0, pool });
          open.delete(token.address);
        }
      }
    }
    if (passed) break;
    before = signatures[signatures.length - 1].signature;
  }
}

async function sweepMissingRugged() {
  const missing = listSolBalanceTargets().filter((token) => token.status === "rugged" && !token.rug_lamports && token.dev);
  const byDev = new Map();
  for (const token of missing) {
    const list = byDev.get(token.dev) || [];
    list.push(token);
    byDev.set(token.dev, list);
  }
  for (const [dev, tokens] of byDev) {
    try {
      await sweepDevExits(dev, tokens);
    } catch (error) {
      console.error("solana rug balance", error.message);
    }
  }
}

async function readTx(signature) {
  return rpc("getTransaction", [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
}

async function acceptCreators(rows, rivals, tx = null, signature = "", blockTime = 0) {
  const known = new Set(listSolTokenMints());
  for (const row of rows) {
    let rival = rivalForCreator(rivals, row.creator);
    if (!rival && row.creator) rival = await rivalFromFunding(row.creator, rivals);
    if (!rival) {
      if (row.creator) notOurs.set(row.address, Date.now() + 20 * 60_000);
      continue;
    }
    notOurs.delete(row.address);
    if (row.creator) {
      saveSolDev(rival.id, row.creator, rival.address === row.creator ? "dev" : "funded");
      rememberDev(row.creator, rival.id);
      markSolDevLaunched(rival.id, row.creator);
    }
    const saved = saveSolToken({
      address: row.address,
      rivalId: rival.id,
      dev: row.creator,
      name: row.name,
      symbol: row.symbol,
      createdAt: row.createdAt,
      createdTx: createsMint(tx, row.address) ? signature : "",
    });
    if (tx) applyTxBalances(tx, row.creator, signature, blockTime);
    if (saved.inserted || !saved.token.launch_alerted) {
      await fillMarket(saved.token.address);
      await publishLaunch(saved.token.address, rival);
    }
    if (!known.has(row.address)) known.add(row.address);
  }
}

const marketReads = new Map();

async function fillMarket(address) {
  const current = marketReads.get(address);
  if (current) return current;
  const run = readSolMarket(address).finally(() => {
    if (marketReads.get(address) === run) marketReads.delete(address);
  });
  marketReads.set(address, run);
  return run;
}

async function readSolMarket(address) {
  let response;
  try {
    response = await fetchSharedDex(`https://api.dexscreener.com/tokens/v1/solana/${address}`, 4000);
  } catch {
    return;
  }
  if (!response.ok) return;
  const pairs = await response.json().catch(() => []);
  const list = Array.isArray(pairs) ? pairs : [];
  const pair = list.slice().sort((a, b) => (Number(b.liquidity?.usd) || 0) - (Number(a.liquidity?.usd) || 0))[0];
  if (!pair) return;
  applySolPair(address, pair);
}

const exitRefresh = new Set();

function refreshAfterExit(address) {
  if (!address || exitRefresh.has(address)) return;
  exitRefresh.add(address);
  fillMarket(address)
    .then(() => deliverSolBands())
    .catch((error) => console.error("solana rug watch", error.message))
    .finally(() => exitRefresh.delete(address));
}

async function readSolMarkets(mints) {
  if (!mints.length) return;
  let response;
  try {
    response = await fetchSharedDex(`https://api.dexscreener.com/tokens/v1/solana/${mints.join(",")}`, 12000);
  } catch (error) {
    console.error("solana markets", error.message);
    return;
  }
  if (!response.ok) return;
  const pairs = await response.json().catch(() => []);
  const list = Array.isArray(pairs) ? pairs : [];
  const best = new Map();
  for (const pair of list) {
    const mint = String(pair.baseToken?.address || "");
    if (!mints.includes(mint)) continue;
    const previous = best.get(mint);
    if (!previous || (Number(pair.liquidity?.usd) || 0) > (Number(previous.liquidity?.usd) || 0)) best.set(mint, pair);
  }
  for (const mint of mints) {
    const pair = best.get(mint);
    if (!pair) continue;
    applySolPair(mint, pair);
  }
}

function applySolPair(address, pair) {
  const info = pair.info || {};
  const twitter = (info.socials || []).find((item) => /twitter|x\.com/i.test(`${item.type || ""} ${item.url || ""}`))?.url || "";
  const website = (info.websites || [])[0]?.url || "";
  const txns = pair.txns?.h24 || {};
  const marketCap = Number(pair.marketCap) > 0 ? Number(pair.marketCap) : Number(pair.fdv);
  const changed = updateSolMarket(address, {
    name: pair.baseToken?.name || "",
    symbol: pair.baseToken?.symbol || "",
    dex: pair.dexId || "",
    pairAddress: pair.pairAddress || "",
    priceUsd: pair.priceUsd,
    liquidityUsd: pair.liquidity?.usd,
    marketCap,
    volume24h: pair.volume?.h24,
    priceChange24h: pair.priceChange?.h24,
    txns24h: (Number(txns.buys) || 0) + (Number(txns.sells) || 0),
    imageUrl: info.header || info.imageUrl || "",
    website,
    twitter,
  });
  const cached = pendingExit.get(address);
  if (cached || changed?.becameRugged) {
    const token = listSolBalanceTargets().find((item) => item.address === address);
    if (token && !token.rug_lamports && token.status === "rugged") {
      if (cached) saveExit(token, cached);
      else captureRuggedNow(address).catch((error) => console.error("solana rug balance", error.message));
    }
  }
}

async function watchOpenMarkets() {
  console.log("Solana market caps are checked in batches so a rug is seen within a minute");
  while (true) {
    const startedAt = Date.now();
    try {
      const mints = listSolBalanceTargets()
        .filter((token) => token.status !== "rugged")
        .map((token) => token.address);
      for (let index = 0; index < mints.length; index += 30) {
        await readSolMarkets(mints.slice(index, index + 30));
        await deliverSolBands();
        await sleep(220);
      }
      if (Date.now() - startedAt > 1000) {
        console.log(`Solana rug watch checked ${mints.length} tokens in ${Math.round((Date.now() - startedAt) / 1000)}s`);
      }
    } catch (error) {
      console.error("solana rug watch", error.message);
    }
    await sleep(Math.max(400, 8000 - (Date.now() - startedAt)));
  }
}

const alerting = new Set();

async function publishLaunch(address, rival) {
  if (alerting.has(address)) return;
  alerting.add(address);
  try {
  const token = solSnapshot().tokens.find((item) => item.address === address);
  if (!token || token.launch_alerted) return;
  const launchedAt = Number(token.created_at) || 0;
  const settings = getSettings();
  const since = Number(settings.solSince) || 0;
  if (!String(settings.solBotToken || "").trim() || !since) return;
  if (!launchedAt || detectNow() - launchedAt > 15 * 60 || settings.telegramAlerts !== "1" || launchedAt + 120 < since) {
    markSolLaunchAlerted(address);
    return;
  }
  if (!markSolLaunchAlerted(address)) return;
  try {
    const sent = await notifySolLaunch({ ...token, rival: rival.label, detected_at: detectNow() });
    if (!sent) releaseSolLaunchAlert(address);
  } catch (error) {
    releaseSolLaunchAlert(address);
    console.error("solana launch", error.message);
  }
  } finally {
    alerting.delete(address);
  }
}

async function backfill(rival) {
  if (rival.backfilled_at) return;
  const signatures = await rpc("getSignaturesForAddress", [rival.address, { limit: 40, commitment: "confirmed" }]);
  const queue = (Array.isArray(signatures) ? signatures : []).filter((row) => !row.err);
  const mints = new Set();
  let cursor = 0;
  async function next() {
    while (cursor < queue.length) {
      const row = queue[cursor];
      cursor += 1;
      try {
        const tx = await rpc("getTransaction", [
          row.signature,
          { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" },
        ]);
        for (const mint of mintsOf(tx)) mints.add(mint);
      } catch {
        // The live wallet list still picks up a launch the history pass misses.
      }
    }
  }
  await Promise.all([next(), next(), next(), next()]);
  const found = [...mints];
  for (let turn = 0; turn < 8 && found.length; turn += 1) {
    const rows = await creatorRows(found);
    await acceptCreators(rows, listSolRivals());
    const known = new Set(listSolTokenMints());
    const left = found.filter((mint) => !known.has(mint) && (notOurs.get(mint) || 0) < Date.now());
    if (left.length === found.length) break;
    found.length = 0;
    found.push(...left);
  }
  markSolBackfill(rival.id);
}

async function activityFor(address) {
  const wallet = String(address || "").trim();
  if (!wallet) return [];
  const value = await gmgnEvaluate(`(async () => {
    const response = await fetch("/vas/api/v1/wallet_activity/sol?wallet=${wallet}&limit=20&type=launch", {
      credentials: "include",
      headers: { accept: "application/json" }
    });
    if (!response.ok) return [];
    const json = await response.json();
    const rows = json.data && json.data.activities || [];
    const mints = [];
    for (const row of rows) {
      if (row.event_type !== "launch") continue;
      const mint = row.token && row.token.address;
      if (mint && !mints.includes(mint)) mints.push(mint);
    }
    return mints.slice(0, 12);
  })()`);
  return Array.isArray(value) ? value : [];
}

async function rivalFromFunding(creator, rivals) {
  const missedUntil = funderMiss.get(creator) || 0;
  if (missedUntil > Date.now()) return null;
  const funders = rivals.filter((rival) => rival.enabled && rival.funder);
  if (!funders.length) return null;
  let signatures = [];
  try {
    signatures = await rpc("getSignaturesForAddress", [creator, { limit: 20, commitment: "confirmed" }]);
  } catch {
    return null;
  }
  if (!Array.isArray(signatures)) return null;
  for (const row of signatures) {
    if (row.err) continue;
    const tx = await readTx(row.signature).catch(() => null);
    if (!tx) continue;
    for (const rival of funders) {
      if (!solRecipients(tx, rival.funder).includes(creator)) continue;
      saveSolDev(rival.id, creator, "funded");
      rememberDev(creator, rival.id);
      funderMiss.delete(creator);
      return rival;
    }
  }
  funderMiss.set(creator, Date.now() + 10 * 60_000);
  return null;
}

async function backfillDev(rival, address) {
  if (fillingDev.has(address)) return;
  fillingDev.add(address);
  try {
    const signatures = await rpc("getSignaturesForAddress", [address, { limit: 40, commitment: "confirmed" }]);
    const rows = Array.isArray(signatures) ? signatures : [];
    const newest = rows[0]?.signature || "none";
    const mints = new Set();
    for (const row of rows) {
      if (row.err) continue;
      if (row.blockTime && nowSec() - row.blockTime > FUND_LOOKBACK_SEC) break;
      const tx = await readTx(row.signature).catch(() => null);
      if (!tx) continue;
      for (const mint of mintsOf(tx)) mints.add(mint);
    }
    const found = [...mints];
    for (const mint of found) notOurs.delete(mint);
    if (found.length) {
      const creators = await creatorRows(found);
      await acceptCreators(creators, listSolRivals());
    }
    setSolDevCursor(rival.id, address, newest);
  } finally {
    fillingDev.delete(address);
  }
}

async function signaturePage(address, before, want = 100) {
  let best = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const signatures = await rpc("getSignaturesForAddress", [
        address,
        { limit: 100, before: before || undefined, commitment: "confirmed" },
      ]);
      if (Array.isArray(signatures) && signatures.length > best.length) best = signatures;
      if (best.length >= want || best.length > 1) return best;
    } catch (error) {
      if (best.length) return best;
      throw error;
    }
    if (attempt < 3) await sleep(400 * (attempt + 1));
  }
  return best;
}

async function noteFundingTx(rival, funder, row, reserved) {
  const tx = await readTx(row.signature).catch(() => null);
  await sleep(40);
  if (!tx) return;
  for (const dest of solRecipients(tx, funder)) {
    if (reserved.has(dest)) continue;
    const saved = saveSolDev(rival.id, dest, "funded");
    rememberDev(dest, rival.id);
    if (saved.created) console.log("solana dev", rival.label, dest);
  }
}

async function readFundingRows(rival, funder, rows, reserved) {
  let read = 0;
  for (const row of rows) {
    if (read >= 25) break;
    if (!row.err) await noteFundingTx(rival, funder, row, reserved);
    read += 1;
  }
  return read;
}

async function watchFunder(rival) {
  const funder = String(rival.funder || "").trim();
  if (!funder || !rival.enabled) return;
  const reserved = reservedWallets(listSolRivals());
  let cursor = String(rival.funder_cursor || "");
  let scan = String(rival.funder_before || "");
  let empty = Number(rival.funder_empty) || 0;
  if (cursor) {
    const tip = await signaturePage(funder, "", 15);
    const pending = [];
    for (const row of tip) {
      if (row.signature === cursor) break;
      pending.push(row);
    }
    pending.reverse();
    const read = await readFundingRows(rival, funder, pending, reserved);
    if (read > 0) cursor = read === pending.length && tip[0] ? tip[0].signature : pending[read - 1].signature;
    setSolFunderProgress(rival.id, cursor, scan, empty);
  }
  if (scan === "done") return;
  const page = await signaturePage(funder, scan, 100);
  if (!page.length || (scan && page[0].signature === scan)) {
    empty += 1;
    if (empty >= 3) {
      setSolFunderProgress(rival.id, cursor, "done", 0);
      console.log("solana funder", rival.label, "history caught up");
    } else {
      setSolFunderProgress(rival.id, cursor, scan, empty);
      console.log("solana funder", rival.label, "history retry", empty);
    }
    return;
  }
  if (!cursor && !scan) cursor = page[0].signature;
  const floor = nowSec() - FUND_DISCOVER_SEC;
  const pending = [];
  let exhausted = false;
  for (const row of page) {
    if (row.blockTime && row.blockTime < floor) {
      exhausted = true;
      break;
    }
    pending.push(row);
    if (pending.length >= 25) break;
  }
  await readFundingRows(rival, funder, pending, reserved);
  if (exhausted || !pending.length) {
    scan = "done";
    console.log("solana funder", rival.label, "history caught up");
  } else {
    scan = pending[pending.length - 1].signature;
    console.log("solana funder", rival.label, "history", pending.length, "of", page.length);
  }
  setSolFunderProgress(rival.id, cursor, scan, 0);
}

async function watchDev(dev) {
  const rival = { id: dev.rival_id, label: dev.label, enabled: dev.enabled, address: dev.address };
  if (!dev.cursor_sig) {
    await backfillDev(rival, dev.address);
    return;
  }
  const signatures = await rpc("getSignaturesForAddress", [dev.address, { limit: 20, commitment: "confirmed" }]);
  if (!Array.isArray(signatures)) return;
  const fresh = [];
  for (const row of signatures) {
    if (row.signature === dev.cursor_sig) break;
    fresh.push(row);
  }
  fresh.reverse();
  const rivals = listSolRivals();
  for (const row of fresh) {
    if (row.err) {
      setSolDevCursor(dev.rival_id, dev.address, row.signature);
      continue;
    }
    const tx = await readTx(row.signature).catch(() => null);
    if (!tx) return;
    const rows = await creatorRows(mintsOf(tx)).catch(() => []);
    await acceptCreators(rows, rivals, tx, row.signature, row.blockTime || 0);
    applyTxBalances(tx, dev.address, row.signature, row.blockTime || 0);
    setSolDevCursor(dev.rival_id, dev.address, row.signature);
  }
  if (!fresh.length) setSolDevCursor(dev.rival_id, dev.address, dev.cursor_sig);
}

async function watchWallet(rival) {
  const signatures = await rpc("getSignaturesForAddress", [rival.address, { limit: 20, commitment: "confirmed" }]);
  if (!Array.isArray(signatures)) return;
  markSolSeen(rival.id);
  if (!rival.cursor_sig) {
    if (signatures[0]?.signature) setSolCursor(rival.id, signatures[0].signature);
    return;
  }
  const fresh = [];
  for (const row of signatures) {
    if (row.signature === rival.cursor_sig) break;
    fresh.push(row);
  }
  fresh.reverse();
  const rivals = listSolRivals();
  for (const row of fresh) {
    if (row.err) {
      setSolCursor(rival.id, row.signature);
      continue;
    }
    let tx = null;
    try {
      tx = await rpc("getTransaction", [row.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
    } catch (error) {
      const misses = (txMisses.get(row.signature) || 0) + 1;
      txMisses.set(row.signature, misses);
      if (misses < 3) return;
      console.error("solana tx skipped", row.signature.slice(0, 16));
      txMisses.delete(row.signature);
      setSolCursor(rival.id, row.signature);
      continue;
    }
    if (!tx) {
      const misses = (txMisses.get(row.signature) || 0) + 1;
      txMisses.set(row.signature, misses);
      if (misses < 3) return;
      console.error("solana tx skipped", row.signature.slice(0, 16));
      txMisses.delete(row.signature);
      setSolCursor(rival.id, row.signature);
      continue;
    }
    txMisses.delete(row.signature);
    const rows = await creatorRows(mintsOf(tx)).catch((error) => {
      console.error("solana dev", error.message);
      return [];
    });
    await acceptCreators(rows, rivals, tx, row.signature, row.blockTime || 0);
    applyTxBalances(tx, rival.address, row.signature, row.blockTime || 0);
    setSolCursor(rival.id, row.signature);
  }
}

function unixTime(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return number > 1e12 ? Math.floor(number / 1000) : Math.floor(number);
}

const PENALTY_ORDERS = new Set(["tokenprofile", "communitytakeover", "tokenad", "trendingbarad"]);

function rememberDexOrder(chain, address, order, status) {
  const kind = String(order.type || "");
  if (!PENALTY_ORDERS.has(kind.toLowerCase()) || !status || status === "cancelled") return;
  noteDexPenalty({
    chain,
    address,
    orderType: kind,
    status,
    paidAt: unixTime(order.paymentTimestamp),
  });
}

function orderDetail(kind, status) {
  const label = ORDER_LABELS[kind] || kind;
  if (status && status !== "approved") return `${label} · ${status}`;
  return label;
}

async function syncOrders(address, baseline) {
  let response;
  try {
    response = await fetchSharedDex(`https://api.dexscreener.com/orders/v1/solana/${address}`, 4000);
  } catch (error) {
    if (error.message !== "Dexscreener HTTP 429") console.error("solana orders", error.message);
    return;
  }
  if (!response.ok) return;
  const payload = await response.json().catch(() => ({}));
  const orders = Array.isArray(payload) ? payload : payload.orders || [];
  const boosts = Array.isArray(payload) ? [] : payload.boosts || [];
  let fresh = false;
  for (const order of orders) {
    const status = String(order.status || "").toLowerCase();
    rememberDexOrder("solana", address, order, status);
    if (status === "cancelled" || status === "rejected") continue;
    const paidAt = unixTime(order.paymentTimestamp);
    if (!paidAt) continue;
    const kind = String(order.type || "order");
    if (
      saveSolPaid({
        fingerprint: `dexscreener|${kind}|${paidAt}|${status}`,
        tokenAddress: address,
        source: "dexscreener",
        kind,
        amount: null,
        paidAt,
        detail: orderDetail(kind, status),
        baseline,
      })
    ) {
      fresh = true;
    }
  }
  for (const boost of boosts) {
    const paidAt = unixTime(boost.paymentTimestamp);
    const amount = Number(boost.amount) || 0;
    if (!paidAt || !amount) continue;
    const id = boost.id || `${paidAt}-${amount}`;
    if (
      saveSolPaid({
        fingerprint: `dexscreener|boost|${id}|${paidAt}|${amount}`,
        tokenAddress: address,
        source: "dexscreener",
        kind: "boost",
        amount,
        paidAt,
        detail: `${amount} boost`,
        baseline,
      })
    ) {
      fresh = true;
    }
  }
  if (fresh) await deliverPaid();
}

async function syncDextools(baseline) {
  let response;
  try {
    response = await fetch(
      "https://www.dextools.io/api/core/token/listings/social-network-updates/list?limit=50&chain=solana&page=0",
      {
        headers: { accept: "application/json", referer: "https://www.dextools.io/app/en/solana/pairs" },
        signal: AbortSignal.timeout(8000),
      },
    );
  } catch (error) {
    console.error("solana dextools", error.message);
    return;
  }
  if (!response.ok) return;
  const payload = await response.json().catch(() => ({}));
  const rows = payload.data?.result || payload.data || [];
  const known = new Set(listSolTokenMints());
  for (const row of Array.isArray(rows) ? rows : []) {
    const address = String(row.id || row.address || "").trim();
    if (!known.has(address)) continue;
    const paidAt = unixTime(Date.parse(row.updatedAt || row.updated_at || ""));
    if (!paidAt) continue;
    saveSolPaid({
      fingerprint: `dextools|info|${address}|${paidAt}`,
      tokenAddress: address,
      source: "dextools",
      kind: "info",
      amount: null,
      paidAt,
      detail: "Token info update",
      baseline,
    });
  }
}

async function syncGmgnActivity(baseline) {
  const mints = listRecentSolMints(nowSec() - 6 * 3600).slice(0, 12);
  if (!mints.length) return;
  const rows = await gmgnEvaluate(`(async () => {
    const response = await fetch("/mrwapi/v1/multi_token_info", {
      method: "POST",
      credentials: "include",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ chain: "sol", addresses: ${JSON.stringify(mints)} })
    });
    if (!response.ok) return [];
    const json = await response.json();
    return (Array.isArray(json.data) ? json.data : []).map((row) => ({
      address: String(row.address || ""),
      launchpad: String(row.launchpad || row.launchpad_platform || ""),
      migrated: Number(row.migrated_timestamp || row.migrated_at || 0) || 0
    }));
  })()`).catch(() => []);
  for (const row of Array.isArray(rows) ? rows : []) {
    const migrated = unixTime(row.migrated);
    if (!row.address || !migrated) continue;
    saveSolPaid({
      fingerprint: `gmgn|migrated|${row.address}|${migrated}`,
      tokenAddress: row.address,
      source: "gmgn",
      kind: "migrated",
      amount: null,
      paidAt: migrated,
      detail: row.launchpad ? `Migrated · ${row.launchpad}` : "Migrated",
      baseline,
    });
  }
}

async function deliverPaid() {
  for (const row of listUnalertedSolPaid()) {
    const paidAt = Number(row.paid_at) || 0;
    if (paidAt && detectNow() - paidAt > 15 * 60) {
      markSolPaidAlerted(row.fingerprint);
      continue;
    }
    if (!markSolPaidAlerted(row.fingerprint)) continue;
    try {
      const sent = await notifySolPaid(row);
      if (!sent) releaseSolPaidAlert(row.fingerprint);
    } catch (error) {
      releaseSolPaidAlert(row.fingerprint);
      console.error("solana paid", error.message);
    }
  }
}

async function paidFeeds(baseline) {
  const known = new Set(listSolTokenMints());
  const hits = new Set();
  const unknown = [];
  await Promise.all(
    FEEDS.map(async (url) => {
      try {
        const rows = await readSharedDexFeed(url, 8000);
        for (const row of rows) {
          if (String(row.chainId || "") !== "solana") continue;
          const address = String(row.tokenAddress || "").trim();
          if (!address || address === SOL_MINT) continue;
          if (known.has(address)) hits.add(address);
          else if (!unknown.includes(address)) unknown.push(address);
        }
      } catch (error) {
        if (error.message !== "Dexscreener HTTP 429" || Date.now() - lastSolLimit > 60000) {
          if (error.message === "Dexscreener HTTP 429") lastSolLimit = Date.now();
          console.error("solana feed", error.message);
        }
      }
    }),
  );
  const rivals = listSolRivals();
  const rows = await creatorRows(unknown.slice(0, 6)).catch(() => []);
  await acceptCreators(rows, rivals);
  for (const row of rows) {
    if (rivalByDev(rivals, row.creator)) hits.add(row.address);
  }
  for (const address of hits) await syncOrders(address, baseline);
}

async function fillMissingLaunch() {
  const pending = listSolBalanceTargets().filter((token) => !token.launch_lamports && token.created_at && token.dev && !launchMissed.has(token.address));
  if (!pending.length) return;
  const token = pending[balanceCursor % pending.length];
  balanceCursor += 1;
  let before = "";
  for (let page = 0; page < 40; page += 1) {
    const signatures = await rpc("getSignaturesForAddress", [
      token.dev,
      { limit: 1000, before: before || undefined, commitment: "confirmed" },
    ]);
    if (!Array.isArray(signatures) || !signatures.length) {
      launchMissed.add(token.address);
      return;
    }
    const near = signatures.filter((row) => !row.err && Math.abs((row.blockTime || 0) - token.created_at) <= 8);
    for (const row of near) {
      const tx = await readTx(row.signature).catch(() => null);
      if (!tx || !createsMint(tx, token.address)) continue;
      const sol = postLamports(tx, token.dev);
      if (sol) saveSolLaunchBalance(token.address, sol, row.signature);
      return;
    }
    const oldest = signatures[signatures.length - 1];
    if ((oldest.blockTime || 0) < token.created_at - 30) {
      launchMissed.add(token.address);
      return;
    }
    before = oldest.signature;
  }
}

const rugChecked = new Map();

async function fillMissingRug() {
  const now = Date.now();
  const open = listSolBalanceTargets().filter((token) => !token.rug_lamports && token.pair_address && token.dev && now - (rugChecked.get(token.address) || 0) > 20000);
  if (!open.length) return;
  const token = open[rugCursor % open.length];
  rugCursor += 1;
  rugChecked.set(token.address, now);
  const signatures = await rpc("getSignaturesForAddress", [token.pair_address, { limit: 20, commitment: "confirmed" }]);
  if (!Array.isArray(signatures)) return;
  let fetched = 0;
  for (const row of signatures) {
    if (row.err) continue;
    if (token.created_at && (row.blockTime || 0) > 0 && row.blockTime < token.created_at - 30) break;
    fetched += 1;
    if (fetched > 8) break;
    const tx = await readTx(row.signature).catch(() => null);
    if (!tx || !rugsPool(tx, token.address)) continue;
    const sol = postLamports(tx, token.dev);
    if (!sol) continue;
    const fresh = row.blockTime > 0 && detectNow() - row.blockTime <= 15 * 60;
    saveSolRugBalance(token.address, sol, row.signature, row.blockTime || 0, fresh ? 0 : 1);
    return;
  }
}


async function deliverRugs() {
  for (const token of listSolBalanceTargets()) {
    if (!token.rug_lamports || Number(token.rug_alerted)) continue;
    const at = Number(token.rug_at) || 0;
    if (!at || detectNow() - at > 15 * 60) {
      markSolRugAlerted(token.address);
      continue;
    }
    if (!markSolRugAlerted(token.address)) continue;
    try {
      const sent = await notifySolRug({ ...token, detected_at: detectNow() });
      if (!sent) releaseSolRugAlert(token.address);
    } catch (error) {
      releaseSolRugAlert(token.address);
      console.error("solana rug", error.message);
    }
  }
}

async function deliverSolBands() {
  const settings = getSettings();
  const since = Number(settings.solSince) || 0;
  for (const row of listSolBandAlerts()) {
    if (!Number(row.thin_alerted) && row.thin_at) await sendSolBand(row, "thin", Number(row.thin_at), since, settings);
    if (!Number(row.cap_rug_alerted) && row.cap_rug_at) await sendSolBand(row, "rugged", Number(row.cap_rug_at), since, settings);
  }
}

async function sendSolBand(row, band, at, since, settings) {
  const claim = band === "thin" ? markSolThinAlerted : markSolCapRugAlerted;
  const release = band === "thin" ? releaseSolThinAlert : releaseSolCapRugAlert;
  if (settings.telegramAlerts !== "1" || !since || at + 120 < since || detectNow() - at > 15 * 60) {
    claim(row.address);
    return;
  }
  if (!claim(row.address)) return;
  try {
    const sent = await notifySolStatus({ ...row, detected_at: detectNow() }, band);
    if (!sent) release(row.address);
  } catch (error) {
    release(row.address);
    console.error("solana status", error.message);
  }
}

async function runSolWatch() {
  seedRivals();
  resetSolRugBalances();
  applySolCapBands();
  const baseline = solPaidBaseline();
  console.log("Solana rivals are watched on their own, apart from Ethereum scans");
  const historyLoop = async () => {
    for (const rival of listSolRivals()) {
      if (!rival.enabled || rival.backfilled_at) continue;
      try {
        await backfill(rival);
      } catch (error) {
        console.error("solana history", error.message);
      }
    }
  };
  historyLoop();
  const funderLoop = async () => {
    while (true) {
      const startedAt = Date.now();
      for (const rival of listSolRivals()) {
        if (!rival.enabled || !rival.funder) continue;
        try {
          await watchFunder(rival);
        } catch (error) {
          console.error("solana funder", rival.label, error.message);
        }
      }
      await sleep(Math.max(500, 3000 - (Date.now() - startedAt)));
    }
  };
  const devLoop = async () => {
    while (true) {
      try {
        for (const dev of listSolDevWatch(3)) await watchDev(dev);
      } catch (error) {
        console.error("solana dev watch", error.message);
      }
      await sleep(1500);
    }
  };
  funderLoop();
  devLoop();
  const chainLoop = async () => {
    while (true) {
      const startedAt = Date.now();
      try {
        for (const rival of listSolRivals()) {
          if (!rival.enabled) continue;
          await watchWallet(rival);
        }
      } catch (error) {
        console.error("solana chain", error.message);
      }
      await sleep(Math.max(400, 2000 - (Date.now() - startedAt)));
    }
  };
  const listLoop = async () => {
    while (true) {
      try {
        const rivals = listSolRivals().filter((rival) => rival.enabled);
        for (const rival of rivals) {
          const mints = await activityFor(rival.address);
          markSolSeen(rival.id);
          const rows = await creatorRows(mints);
          await acceptCreators(rows, rivals);
        }
        const primaries = new Set(rivals.map((rival) => rival.address));
        const extras = listSolDevs().filter((dev) => !primaries.has(dev.address));
        for (let index = 0; index < 3 && extras.length; index += 1) {
          const dev = extras[(devActivityCursor + index) % extras.length];
          const mints = await activityFor(dev.address);
          const rows = await creatorRows(mints);
          await acceptCreators(rows, rivals);
        }
        if (extras.length) devActivityCursor = (devActivityCursor + 3) % extras.length;
        for (const row of listUnalertedSolLaunches()) {
          await fillMarket(row.address);
          await publishLaunch(row.address, { label: row.rival });
        }
      } catch (error) {
        console.error("solana list", error.message);
        await sleep(4000);
      }
      await sleep(3000);
    }
  };
  const paidLoop = async () => {
    while (true) {
      const startedAt = Date.now();
      try {
        await paidFeeds(baseline);
        const recent = listRecentSolMints(nowSec() - 24 * 3600);
        if (recent.length) {
          const address = recent[paidCursor % recent.length];
          paidCursor += 1;
          await syncOrders(address, baseline);
        }
        const now = Date.now();
        if (now - lastDextools > 60000) {
          lastDextools = now;
          await syncDextools(baseline);
        }
        if (now - lastGmgn > 20000) {
          lastGmgn = now;
          await syncGmgnActivity(baseline);
        }
        await deliverPaid();
      } catch (error) {
        console.error("solana paid", error.message);
      }
      await sleep(Math.max(400, 3000 - (Date.now() - startedAt)));
    }
  };
  const marketLoop = async () => {
    while (true) {
      try {
        if (!rugSweep) rugSweep = sweepMissingRugged().finally(() => {
          rugSweep = null;
        });
        const mints = listRecentSolMints(nowSec() - 6 * 3600).slice(0, 20);
        for (const mint of mints) {
          await fillMarket(mint);
          await deliverSolBands();
        }
        await fillMissingLaunch();
        await fillMissingRug();
        await deliverRugs();
      } catch (error) {
        console.error("solana market", error.message);
      }
      await sleep(12000);
    }
  };
  chainLoop();
  listLoop();
  paidLoop();
  marketLoop();
  watchOpenMarkets();
}

if (parentPort) runSolWatch();
