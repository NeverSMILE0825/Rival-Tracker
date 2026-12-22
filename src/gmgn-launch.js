import {
  claimEvent,
  getToken,
  linkGmgnCreator,
  listCompetitors,
  listSolBalanceTargets,
  listTokenAddresses,
  noteLiquidityAdded,
  rivalForCreator,
  releaseLaunchEvent,
  saveSolCap,
  saveTokenCap,
  touchSolMarket,
  touchTokenMarket,
  updateTokenMarket,
  upsertToken,
} from "./db.js";
import { fetchLaunchAndCaps } from "./gmgn.js";
import { notifyLaunch } from "./telegram.js";
import { detectNow } from "./clock.js";
import { sleep } from "./util.js";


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
  const createdAt = Number(pair.createdAt) || Number(pair.openAt) || detectNow();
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
  const detectedAt = detectNow();
  if (!pooledAt) return false;
  const tokenAge = Number(token.created_at) || Number(pair.createdAt) || 0;
  const addedAt = Number(token.liquidity_added_at) || 0;
  const staleToken = tokenAge && detectedAt - tokenAge > 15 * 60 && !(addedAt && detectedAt - addedAt <= 15 * 60);
  if (detectedAt - pooledAt > 15 * 60 || staleToken) {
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

let ethCursor = 0;
let solCursor = 0;
let capsLoggedAt = 0;
let ethCaps = 0;
let solCaps = 0;

function nextSlice(list, cursor, size) {
  if (!list.length) return { rows: [], cursor: 0 };
  const rows = [];
  let next = cursor % list.length;
  for (let index = 0; index < Math.min(size, list.length); index += 1) {
    rows.push(list[next]);
    next = (next + 1) % list.length;
  }
  return { rows, cursor: next };
}

async function poll() {
  const ethList = listTokenAddresses("WHERE status IN ('live', 'thin') ORDER BY COALESCE(market_at, 0) ASC");
  const solList = listSolBalanceTargets()
    .filter((token) => token.status !== "rugged")
    .sort((a, b) => (Number(a.market_at) || 0) - (Number(b.market_at) || 0))
    .map((token) => token.address);
  const ethBatch = ethList.slice(0, 60);
  const solBatch = solList.slice(0, 60);
  const watched = await fetchLaunchAndCaps(ethBatch, solBatch);
  const pairs = watched.pairs;
  const seenCaps = new Set();
  for (const row of watched.caps) {
    const address = String(row.address || "");
    if (!address) continue;
    seenCaps.add(address.toLowerCase());
    seenCaps.add(address);
    if (!(row.marketCap > 0)) continue;
    if (/^0x[a-f0-9]{40}$/.test(address.toLowerCase())) {
      if (saveTokenCap(address, row.marketCap)) ethCaps += 1;
    } else {
      saveSolCap(address, row.marketCap);
      if (row.marketCap <= 1e12) solCaps += 1;
    }
  }
  const priced = new Set(
    watched.caps
      .filter((row) => row.marketCap > 0 && row.marketCap <= 1e12)
      .map((row) => String(row.address || "").toLowerCase()),
  );
  for (const address of ethBatch) {
    if (!priced.has(address.toLowerCase())) touchTokenMarket(address);
  }
  for (const address of solBatch) {
    if (!priced.has(String(address).toLowerCase())) touchSolMarket(address);
  }
  if (Date.now() - capsLoggedAt > 60000) {
    capsLoggedAt = Date.now();
    console.log(`GMGN cap watch updated ${ethCaps} ETH and ${solCaps} SOL market caps in the last minute`);
    ethCaps = 0;
    solCaps = 0;
  }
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
      await sleep(Math.max(200, 1000 - spent));
    }
  };
  loop();
}
