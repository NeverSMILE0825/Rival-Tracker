import {
  claimDexPenalty,
  dexHasApprovedInfo,
  getSettings,
  listDexWatchAddresses,
  listPendingDexPenalties,
  listRecentSolMints,
  listTokenAddresses,
  noteDexPenalty,
  releaseDexPenalty,
} from "./db.js";
import { notifyPenalty } from "./telegram.js";
import { fetchDex, readDexFeed } from "./dex-feed.js";
import { detectNow } from "./clock.js";
import { nowSec, sleep } from "./util.js";

const FEEDS = [
  "https://api.dexscreener.com/token-profiles/latest/v1",
  "https://api.dexscreener.com/token-profiles/recent-updates/v1",
  "https://api.dexscreener.com/community-takeovers/latest/v1",
  "https://api.dexscreener.com/ads/latest/v1",
  "https://api.dexscreener.com/token-boosts/latest/v1",
];
const INFO_ORDERS = new Set(["tokenprofile", "communitytakeover", "tokenad", "trendingbarad"]);
const PENALTY_STATUSES = new Set(["rejected", "on-hold"]);
const STUCK_SEC = 20 * 60;

let started = false;
let lastPenaltyLimit = 0;
const queue = [];
const queued = new Set();
const checked = new Map();
let feedAt = 0;
let localAt = 0;
let ethCursor = 0;
let solCursor = 0;

export function startPenaltyWatch() {
  if (started) return;
  started = true;
  void loop();
}

async function loop() {
  while (started) {
    try {
      if (nowSec() - feedAt >= 8) {
        feedAt = nowSec();
        await pullFeeds();
      }
      rotateLocal();
      const job = queue.shift();
      if (job) {
        queued.delete(job.key);
        await inspect(job);
      }
      await deliver();
    } catch (error) {
      console.error("penalty watch", error.message);
    }
    await sleep(1200);
  }
}

function enqueue(chain, address, priority = false) {
  const key = `${chain}:${address}`;
  const last = checked.get(key) || 0;
  if (nowSec() - last < (priority ? 30 : 180)) return;
  if (queued.has(key)) return;
  queued.add(key);
  const job = { chain, address, key };
  if (priority) queue.unshift(job);
  else queue.push(job);
  if (queue.length > 500) {
    const dropped = queue.pop();
    if (dropped) queued.delete(dropped.key);
  }
}

async function pullFeeds() {
  for (const url of FEEDS) {
    try {
      const rows = await readDexFeed(url, 8000);
      for (const item of rows) {
        const chain = String(item?.chainId || "").toLowerCase();
        const address = String(item?.tokenAddress || "").trim();
        if ((chain !== "ethereum" && chain !== "solana") || !address) continue;
        enqueue(chain, chain === "ethereum" ? address.toLowerCase() : address, false);
      }
    } catch (error) {
      if (error.message !== "Dexscreener HTTP 429" || Date.now() - lastPenaltyLimit > 60000) {
        if (error.message === "Dexscreener HTTP 429") lastPenaltyLimit = Date.now();
        console.error("penalty feed", error.message);
      }
    }
  }
}

function rotateLocal() {
  if (nowSec() - localAt < 20) return;
  localAt = nowSec();
  const eth = listTokenAddresses("ORDER BY COALESCE(created_at, 0) DESC LIMIT 200");
  const sol = listRecentSolMints(nowSec() - 14 * 86400);
  for (let i = 0; i < 3; i += 1) {
    if (eth.length) enqueue("ethereum", String(eth[ethCursor++ % eth.length]).toLowerCase());
    if (sol.length) enqueue("solana", sol[solCursor++ % sol.length]);
  }
  for (const row of listDexWatchAddresses(6)) enqueue(row.chain, row.address, true);
}

function cool(job, seconds) {
  checked.set(job.key, nowSec() - 180 + seconds);
}

async function inspect(job) {
  let orders = [];
  try {
    const response = await fetchDex(`https://api.dexscreener.com/orders/v1/${job.chain}/${job.address}`, 12000);
    if (response.status === 429 || response.status === 403) {
      cool(job, 90);
      await sleep(20000);
      return;
    }
    if (!response.ok) {
      cool(job, 60);
      return;
    }
    const json = await response.json().catch(() => null);
    if (!json) {
      cool(job, 60);
      return;
    }
    orders = Array.isArray(json) ? json : json.orders || [];
  } catch (error) {
    cool(job, 60);
    if (error.message !== "Dexscreener HTTP 429") console.error("penalty orders", error.message);
    return;
  }
  checked.set(job.key, nowSec());
  const info = orders
    .map((order) => ({ ...order, status: String(order?.status || "").toLowerCase() }))
    .filter((order) => INFO_ORDERS.has(String(order?.type || "").toLowerCase()))
    .filter((order) => order.status && order.status !== "cancelled")
    .sort((a, b) => unixTime(a.paymentTimestamp) - unixTime(b.paymentTimestamp));
  if (!info.length) return;
  const detectedAt = detectNow();
  const penalized = info.some((order) => PENALTY_STATUSES.has(order.status) || (order.status === "processing" && detectedAt - unixTime(order.paymentTimestamp) >= STUCK_SEC));
  const pair = penalized ? await tokenPair(job.chain, job.address) : null;
  const hidden = penalized ? await missingFromSearch(job.chain, job.address) : false;
  for (const order of info) {
    const paidAt = unixTime(order.paymentTimestamp);
    const status = String(order.status || "");
    const penalty = PENALTY_STATUSES.has(status) || (status === "processing" && paidAt && detectedAt - paidAt >= STUCK_SEC);
    const hadApproved = penalty ? dexHasApprovedInfo(job.chain, job.address) : false;
    const facts = pairFacts(pair, detectedAt);
    noteDexPenalty({
      chain: job.chain,
      address: job.address,
      symbol: pair?.baseToken?.symbol || "",
      name: pair?.baseToken?.name || "",
      orderType: order.type,
      status,
      paidAt,
      reason: penalty ? explain({ status, paidAt, detectedAt, hadApproved, hidden, ...facts }) : "",
      liquidityUsd: facts.liquidity || null,
      marketCap: facts.marketCap || null,
      pairCreatedAt: facts.pairCreatedAt,
      hidden,
    });
  }
}

function pairFacts(pair, detectedAt) {
  const created = pairStamp(pair);
  const liquidity = Number(pair?.liquidity?.usd) || 0;
  const volume = Number(pair?.volume?.h24) || 0;
  const buys = Number(pair?.txns?.h24?.buys) || 0;
  const sells = Number(pair?.txns?.h24?.sells) || 0;
  const marketCap = Number(pair?.marketCap) || Number(pair?.fdv) || 0;
  return {
    liquidity,
    volume,
    buys,
    sells,
    marketCap,
    pairCreatedAt: created,
    poolAge: created ? Math.max(0, detectedAt - created) : 0,
  };
}

function explain({ status, paidAt, detectedAt, hadApproved, hidden, poolAge, liquidity, volume, buys, sells }) {
  const wait = paidAt ? detectedAt - paidAt : 0;
  const minutes = Math.max(1, Math.round(wait / 60));
  const bits = [];
  if (status === "processing") {
    bits.push(`Still processing ${minutes} min after payment. Dexscreener usually publishes within minutes, so this payment is held.`);
  } else if (status === "rejected") {
    bits.push(
      wait > 0 && wait <= 10 * 60
        ? `Rejected ${minutes} min after payment. That speed is an automatic check.`
        : wait > 0
          ? `Rejected ${minutes} min after payment.`
          : "Dexscreener rejected this info order.",
    );
  } else {
    bits.push(
      wait > 0
        ? `On hold ${minutes} min after payment. The order is paid and not published.`
        : "On hold. The order is paid and not published.",
    );
  }
  if (hadApproved) bits.push("An earlier info order on this token was approved, so this is a repeat update.");
  if (hidden) {
    bits.push(
      "Dexscreener search does not return this token. Their public note is that a Token Sniffer scam flag removes a token from search and trending. The flag itself is not in the API.",
    );
  }
  if (poolAge > 0 && poolAge < 3600) bits.push(`The pool is ${Math.max(1, Math.round(poolAge / 60))} min old.`);
  if (liquidity > 0 && volume > liquidity * 50) bits.push(`24h volume is ${Math.round(volume / liquidity)}× liquidity.`);
  if (buys > 20 && sells > buys * 1.5) bits.push("Sells are ahead of buys over 24h.");
  if (liquidity > 0 && liquidity < 1000) bits.push(`Liquidity is $${Math.round(liquidity).toLocaleString("en-US")}.`);
  if (bits.length === 1) bits.push("Dexscreener does not publish how long a penalty lasts. Paid and Seen are the clocks.");
  return bits.join(" ");
}

async function tokenPair(chain, address) {
  try {
    const response = await fetchDex(`https://api.dexscreener.com/tokens/v1/${chain}/${address}`, 12000);
    if (!response.ok) return null;
    const json = await response.json();
    return Array.isArray(json) ? json[0] || null : null;
  } catch {
    return null;
  }
}

async function missingFromSearch(chain, address) {
  try {
    const response = await fetchDex(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(address)}`, 12000);
    if (!response.ok) return false;
    const json = await response.json();
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    const needle = address.toLowerCase();
    return !pairs.some(
      (pair) => String(pair.chainId || "") === chain && String(pair.baseToken?.address || "").toLowerCase() === needle,
    );
  } catch {
    return false;
  }
}

async function deliver() {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return;
  for (const row of listPendingDexPenalties()) {
    const ready = row.chain === "solana" ? settings.solBotToken : settings.activityBotToken;
    if (!ready) continue;
    if (!claimDexPenalty(row.id)) continue;
    try {
      const sent = await notifyPenalty(row);
      if (!sent) {
        releaseDexPenalty(row.id);
        continue;
      }
      console.error("penalty", row.chain, row.symbol || row.address, row.status);
    } catch (error) {
      releaseDexPenalty(row.id);
      console.error("penalty alert", error.message);
    }
  }
}

function unixTime(value) {
  const raw = Number(value) || 0;
  if (!raw) return 0;
  return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
}

function pairStamp(pair) {
  return unixTime(pair?.pairCreatedAt) || null;
}
