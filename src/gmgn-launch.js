import {
  claimEvent,
  getToken,
  linkGmgnCreator,
  listCompetitors,
  noteLiquidityAdded,
  rivalForCreator,
  releaseLaunchEvent,
  updateTokenMarket,
  upsertToken,
} from "./db.js";
import { fetchNewEthPairs } from "./gmgn.js";
import { notifyLaunch } from "./telegram.js";
import { nowSec, sleep } from "./util.js";

let started = false;
let lastReadLog = 0;
const seen = new Set();
let cachedIndex = null;

function rivalIndex() {
  if (cachedIndex && Date.now() - cachedIndex.at < 15000) return cachedIndex;
  const byAddress = new Map();
  for (const rival of listCompetitors()) {
    if (Number(rival.enabled) === 0) continue;
    const address = String(rival.address || "").toLowerCase();
    if (/^0x[a-f0-9]{40}$/.test(address)) byAddress.set(address, rival);
  }
  cachedIndex = { at: Date.now(), byAddress };
  return cachedIndex;
}

function matchRival(pair, index) {
  const fund = String(pair.fundFrom || "").toLowerCase();
  const creator = String(pair.creator || "").toLowerCase();
  if (index.byAddress.has(fund)) return { rival: index.byAddress.get(fund), creator };
  if (index.byAddress.has(creator)) return { rival: index.byAddress.get(creator), creator };
  const known = rivalForCreator(creator);
  if (known) return { rival: known, creator };
  return null;
}

function savePair(pair, rival, creator) {
  const createdAt = Number(pair.createdAt) || Number(pair.openAt) || nowSec();
  const openAt = Number(pair.openAt) || createdAt;
  if (creator && creator !== String(rival.address || "").toLowerCase()) {
    linkGmgnCreator(creator, rival.id, createdAt);
  }
  upsertToken({
    address: pair.token,
    deployer: creator || String(rival.address || "").toLowerCase(),
    name: pair.name || pair.symbol || "Unknown",
    symbol: pair.symbol || "UNKNOWN",
    decimals: 18,
    createdAt,
    createdTx: "",
    createdBlock: 0,
  });
  if (openAt) noteLiquidityAdded(pair.token, openAt);
  updateTokenMarket(pair.token, {
    pairAddress: pair.pair || "",
    dex: pair.exchange || "",
    priceUsd: pair.price,
    liquidityUsd: pair.liquidity,
    marketCap: pair.marketCap,
    fdv: pair.marketCap,
    volume24h: pair.volume,
    priceChange24h: pair.change,
    txns24h: pair.swaps,
    pairCreatedAt: openAt || null,
    dextoolsUrl: pair.pair ? `https://www.dextools.io/app/ether/pair-explorer/${pair.pair}` : "",
    dexscreenerUrl: `https://dexscreener.com/ethereum/${pair.token}`,
  });
  return getToken(pair.token);
}

async function consider(pair, index) {
  const matched = matchRival(pair, index);
  if (!matched) return true;
  const token = savePair(pair, matched.rival, matched.creator);
  if (!token) return false;
  const pooledAt = Number(pair.openAt) || Number(token.liquidity_added_at) || 0;
  const detectedAt = nowSec();
  if (!pooledAt) return false;
  if (detectedAt - pooledAt > 15 * 60) {
    if (claimEvent({
      kind: "launch",
      competitorId: matched.rival.id,
      address: token.address,
      message: `${token.symbol} launched · ${matched.rival.label}`,
    })) console.log("GMGN launch saved", token.symbol, token.address, matched.rival.label);
    return true;
  }
  if (!claimEvent({
    kind: "launch",
    competitorId: matched.rival.id,
    address: token.address,
    message: `${token.symbol} launched · ${matched.rival.label}`,
  })) return true;
  const sent = await notifyLaunch({
    fast: true,
    symbol: token.symbol,
    name: token.name,
    address: token.address,
    deployer: token.deployer,
    rival: matched.rival.label,
    launchedAt: Number(token.created_at) || pooledAt,
    pooledAt,
    detectedAt,
    market: {
      pairAddress: pair.pair,
      dextoolsUrl: pair.pair ? `https://www.dextools.io/app/ether/pair-explorer/${pair.pair}` : "",
      dexscreenerUrl: `https://dexscreener.com/ethereum/${pair.token}`,
      marketCap: pair.marketCap,
      liquidityUsd: pair.liquidity,
      priceUsd: pair.price,
      imageUrl: pair.logo || "",
      logoUrl: pair.logo || "",
    },
  });
  if (sent === "fail") {
    releaseLaunchEvent(token.address);
    return false;
  }
  if (sent === "sent") console.error("gmgn launch", token.symbol, token.address, matched.rival.label);
  return true;
}

async function poll() {
  const pairs = await fetchNewEthPairs();
  const index = rivalIndex();
  if (Date.now() - lastReadLog > 60000) {
    lastReadLog = Date.now();
    const matches = pairs.filter((pair) => matchRival(pair, index)).length;
    console.log(`GMGN launch watch read ${pairs.length} new pairs, ${matches} rival funded`);
  }
  for (const pair of pairs) {
    const key = pair.token;
    if (seen.has(key)) continue;
    const finished = await consider(pair, index);
    const settled = finished && (Boolean(pair.fundFrom && pair.creator) || Boolean(getToken(key)));
    if (!settled) continue;
    seen.add(key);
    if (seen.size > 4000) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
  }
}

export function startGmgnLaunchWatch() {
  if (started) return;
  started = true;
  const loop = async () => {
    console.log("GMGN launch watch reads new Ethereum pairs and alerts when the funding wallet is a rival");
    while (true) {
      const startedAt = Date.now();
      try {
        await poll();
      } catch (error) {
        console.error("gmgn launch", error.message);
      }
      const spent = Date.now() - startedAt;
      await sleep(Math.max(400, 2000 - spent));
    }
  };
  loop();
}
