import { parentPort, Worker } from "node:worker_threads";
import {
  ensureSolRival,
  getSettings,
  listRecentSolMints,
  listSolBalanceTargets,
  listSolRivals,
  listSolTokenMints,
  listUnalertedSolLaunches,
  listUnalertedSolPaid,
  markSolBackfill,
  markSolLaunchAlerted,
  markSolPaidAlerted,
  markSolRugAlerted,
  markSolRugSearched,
  markSolSeen,
  saveSolLaunchBalance,
  saveSolPaid,
  saveSolRugBalance,
  saveSolSellBalance,
  saveSolToken,
  setSolCursor,
  solPaidBaseline,
  solSnapshot,
  updateSolMarket,
} from "./db.js";
import { notifySolLaunch, notifySolPaid, notifySolRug } from "./telegram.js";
import { nowSec, sleep } from "./util.js";

const RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
const SOL_MINT = "So11111111111111111111111111111111111111112";
const SEEDS = [
  { address: "FcSCwPNo9jEi6T2hpJyS6Qyf7gnbCQBMRp9j4EQq4G58", label: "Pain", color: "#ffb020" },
  { address: "ZXezTa6K1KEtbZwodqu6ScPWraVVdu1Y1AjotR5se5p", label: "Hunter", color: "#8eb6ff" },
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
let pageSocket = null;
let gmgnChain = Promise.resolve();
const notOurs = new Map();
const pending = new Set();
const txMisses = new Map();
const launchMissed = new Set();
let rpcCursor = 0;
let paidCursor = 0;
let balanceCursor = 0;
let rugCursor = 0;

function seedRivals() {
  for (const rival of SEEDS) ensureSolRival(rival);
}

export function startSolWatch() {
  seedRivals();
  if (started) return;
  started = true;
  const worker = new Worker(new URL("./solana.js", import.meta.url));
  worker.on("error", (error) => console.error("solana watch", error.message));
  worker.on("exit", (code) => {
    if (code !== 0) {
      started = false;
      setTimeout(() => startSolWatch(), 2000);
    }
  });
}

function enqueueGmgn(task) {
  const run = gmgnChain.then(task, task);
  gmgnChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function debuggerTargets() {
  const response = await fetch("http://127.0.0.1:9334/json/list", { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw new Error("GMGN browser list failed");
  return response.json();
}

async function gmgnSocket() {
  if (pageSocket && pageSocket.readyState === WebSocket.OPEN) return pageSocket;
  pageSocket = null;
  const targets = await debuggerTargets();
  const page = targets.find((target) => target.type === "page" && String(target.url || "").includes("gmgn.ai"));
  if (!page?.webSocketDebuggerUrl) throw new Error("GMGN page is not open");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("GMGN page socket timed out")), 8000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("GMGN page socket failed"));
    });
  });
  pageSocket = ws;
  ws.addEventListener("close", () => {
    if (pageSocket === ws) pageSocket = null;
  });
  return ws;
}

function gmgnEvaluate(expression, timeout = 12000) {
  return enqueueGmgn(async () => {
    const ws = await gmgnSocket();
    const id = Math.floor(Math.random() * 1e9);
    ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    const message = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.removeEventListener("message", onMessage);
        reject(new Error("GMGN browser timed out"));
      }, timeout);
      const onMessage = (event) => {
        let body;
        try {
          body = JSON.parse(event.data);
        } catch {
          return;
        }
        if (body.id !== id) return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        if (body.error) reject(new Error(body.error.message || "GMGN browser failed"));
        else resolve(body);
      };
      ws.addEventListener("message", onMessage);
    });
    return message.result?.result?.value;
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
    const found = new Set((value || []).map((row) => row.address));
    for (const mint of wanted) {
      if (!found.has(mint)) notOurs.set(mint, Date.now() + 20_000);
    }
    return value || [];
  } finally {
    for (const mint of wanted) pending.delete(mint);
  }
}

function rivalByDev(rivals, creator) {
  return rivals.find((rival) => rival.enabled && rival.address === creator) || null;
}

function accountKeys(tx) {
  return (tx?.transaction?.message?.accountKeys || []).map((key) => (typeof key === "string" ? key : key.pubkey));
}

function postLamports(tx, owner) {
  const index = accountKeys(tx).indexOf(owner);
  if (index < 0) return "";
  const value = tx?.meta?.postBalances?.[index];
  return Number.isInteger(value) && value >= 0 ? String(value) : "";
}

function ownedRaw(rows, mint, owner) {
  let total = 0n;
  let seen = false;
  for (const row of rows || []) {
    if (row.mint !== mint || row.owner !== owner) continue;
    seen = true;
    try {
      total += BigInt(row.uiTokenAmount?.amount || "0");
    } catch {
      // A missing raw amount is not a balance.
    }
  }
  return seen ? total : null;
}

function createsMint(tx, mint) {
  const logs = tx?.meta?.logMessages || [];
  if (!logs.some((line) => /Instruction: Create(?:V2)?\b/.test(line))) return false;
  return mintsOf(tx).includes(mint);
}

function applyTxBalances(tx, dev, signature, blockTime) {
  const sol = postLamports(tx, dev);
  if (!sol) return;
  const tracked = listSolBalanceTargets().filter((token) => token.dev === dev);
  for (const token of tracked) {
    if (createsMint(tx, token.address)) saveSolLaunchBalance(token.address, sol, signature);
    const before = ownedRaw(tx.meta?.preTokenBalances, token.address, dev);
    if (before == null) continue;
    const after = ownedRaw(tx.meta?.postTokenBalances, token.address, dev) ?? 0n;
    if (after >= before) continue;
    saveSolSellBalance(token.address, sol);
    if (after === 0n) {
      const fresh = blockTime > 0 && nowSec() - blockTime <= 15 * 60;
      saveSolRugBalance(token.address, sol, signature, blockTime, fresh ? 0 : 1);
    }
  }
}

async function readTx(signature) {
  return rpc("getTransaction", [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
}

async function acceptCreators(rows, rivals, tx = null, signature = "", blockTime = 0) {
  const known = new Set(listSolTokenMints());
  for (const row of rows) {
    const rival = rivalByDev(rivals, row.creator);
    if (!rival) {
      if (row.creator) notOurs.set(row.address, Date.now() + 6 * 3600_000);
      continue;
    }
    notOurs.delete(row.address);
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

async function fillMarket(address) {
  let response;
  try {
    response = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${address}`, { signal: AbortSignal.timeout(4000) });
  } catch {
    return;
  }
  if (!response.ok) return;
  const pairs = await response.json().catch(() => []);
  const list = Array.isArray(pairs) ? pairs : [];
  const pair = list.slice().sort((a, b) => (Number(b.liquidity?.usd) || 0) - (Number(a.liquidity?.usd) || 0))[0];
  if (!pair) return;
  const info = pair.info || {};
  const twitter = (info.socials || []).find((item) => /twitter|x\.com/i.test(`${item.type || ""} ${item.url || ""}`))?.url || "";
  const website = (info.websites || [])[0]?.url || "";
  const txns = pair.txns?.h24 || {};
  const floor = Number(getSettings().rugLiquidityUsd) || 1500;
  updateSolMarket(address, {
    name: pair.baseToken?.name || "",
    symbol: pair.baseToken?.symbol || "",
    dex: pair.dexId || "",
    pairAddress: pair.pairAddress || "",
    priceUsd: pair.priceUsd,
    liquidityUsd: pair.liquidity?.usd,
    marketCap: pair.marketCap,
    volume24h: pair.volume?.h24,
    priceChange24h: pair.priceChange?.h24,
    txns24h: (Number(txns.buys) || 0) + (Number(txns.sells) || 0),
    imageUrl: info.header || info.imageUrl || "",
    website,
    twitter,
    floor,
  });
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
  const since = Number(settings.telegramSince) || 0;
  if (!launchedAt || nowSec() - launchedAt > 15 * 60 || settings.telegramAlerts !== "1" || !since || launchedAt + 120 < since) {
    markSolLaunchAlerted(address);
    return;
  }
  try {
    const sent = await notifySolLaunch({ ...token, rival: rival.label, detected_at: nowSec() });
    if (sent) markSolLaunchAlerted(address);
  } catch (error) {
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

async function activityFor(rival) {
  const value = await gmgnEvaluate(`(async () => {
    const response = await fetch("/vas/api/v1/wallet_activity/sol?wallet=${rival.address}&limit=20", {
      credentials: "include",
      headers: { accept: "application/json" }
    });
    if (!response.ok) return [];
    const json = await response.json();
    const rows = json.data && json.data.activities || [];
    const mints = [];
    for (const row of rows) {
      const mint = row.token && row.token.address;
      if (mint && !mints.includes(mint)) mints.push(mint);
    }
    return mints.slice(0, 12);
  })()`);
  return Array.isArray(value) ? value : [];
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

function orderDetail(kind, status) {
  const label = ORDER_LABELS[kind] || kind;
  if (status && status !== "approved") return `${label} · ${status}`;
  return label;
}

async function syncOrders(address, baseline) {
  let response;
  try {
    response = await fetch(`https://api.dexscreener.com/orders/v1/solana/${address}`, { signal: AbortSignal.timeout(4000) });
  } catch (error) {
    console.error("solana orders", error.message);
    return;
  }
  if (!response.ok) return;
  const payload = await response.json().catch(() => ({}));
  const orders = Array.isArray(payload) ? payload : payload.orders || [];
  const boosts = Array.isArray(payload) ? [] : payload.boosts || [];
  let fresh = false;
  for (const order of orders) {
    const status = String(order.status || "").toLowerCase();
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

async function deliverPaid() {
  for (const row of listUnalertedSolPaid()) {
    const paidAt = Number(row.paid_at) || 0;
    if (paidAt && nowSec() - paidAt > 180) {
      markSolPaidAlerted(row.fingerprint);
      continue;
    }
    try {
      const sent = await notifySolPaid(row);
      if (sent) markSolPaidAlerted(row.fingerprint);
    } catch (error) {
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
        const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
        if (!response.ok) return;
        const payload = await response.json().catch(() => []);
        const rows = Array.isArray(payload) ? payload : [];
        for (const row of rows) {
          if (String(row.chainId || "") !== "solana") continue;
          const address = String(row.tokenAddress || "").trim();
          if (!address || address === SOL_MINT) continue;
          if (known.has(address)) hits.add(address);
          else if (!unknown.includes(address)) unknown.push(address);
        }
      } catch (error) {
        console.error("solana feed", error.message);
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

async function fillMissingRug() {
  const open = listSolBalanceTargets().filter((token) => !token.rug_lamports && !token.rug_tx && token.dev);
  if (!open.length) return;
  const token = open[rugCursor % open.length];
  rugCursor += 1;
  let cursor = "";
  for (let page = 0; page < 6; page += 1) {
    const pageUrl = `/vas/api/v1/wallet_activity/sol?wallet=${token.dev}&token=${token.address}&limit=50&type=sell${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const sells = await gmgnEvaluate(`(async () => {
      const response = await fetch(${JSON.stringify(pageUrl)}, {
        credentials: "include",
        headers: { accept: "application/json" }
      });
      if (!response.ok) return null;
      const json = await response.json();
      const data = json.data || {};
      const rows = data.activities || [];
      const close = rows.find((row) => row && Number(row.is_open_or_close) === 1 && row.tx_hash);
      return { next: data.next || "", sig: close ? String(close.tx_hash) : "", ts: close ? Number(close.timestamp) || 0 : 0 };
    })()`).catch(() => null);
    if (!sells) return;
    if (sells.sig) {
      const tx = await readTx(sells.sig).catch(() => null);
      if (!tx) return;
      applyTxBalances(tx, token.dev, sells.sig, unixTime(sells.ts));
      if (listSolBalanceTargets().some((row) => row.address === token.address && row.rug_lamports)) return;
    }
    if (!sells.next || sells.next === cursor) break;
    cursor = sells.next;
  }
  markSolRugSearched(token.address);
}


async function deliverRugs() {
  for (const token of listSolBalanceTargets()) {
    if (!token.rug_lamports || Number(token.rug_alerted)) continue;
    const at = Number(token.rug_at) || 0;
    if (!at || nowSec() - at > 15 * 60) {
      markSolRugAlerted(token.address);
      continue;
    }
    try {
      const sent = await notifySolRug({ ...token, detected_at: nowSec() });
      if (sent) markSolRugAlerted(token.address);
    } catch (error) {
      console.error("solana rug", error.message);
    }
  }
}

async function runSolWatch() {
  seedRivals();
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
          const mints = await activityFor(rival);
          markSolSeen(rival.id);
          const rows = await creatorRows(mints);
          await acceptCreators(rows, rivals);
        }
        for (const row of listUnalertedSolLaunches()) {
          await fillMarket(row.address);
          await publishLaunch(row.address, { label: row.rival });
        }
      } catch (error) {
        console.error("solana list", error.message);
        if (pageSocket) {
          pageSocket.close();
          pageSocket = null;
        }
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
        const mints = listRecentSolMints(nowSec() - 6 * 3600).slice(0, 20);
        for (const mint of mints) await fillMarket(mint);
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
}

if (parentPort) runSolWatch();
