import { capStatus, getSettings, getToken, listTokenAddresses, noteLiquidityAdded, noteMarketCap, replaceTokenPairs, saveTokenCap, setTokenBanner, touchTokenMarket, updateTokenMarket } from "./db.js";
import { fetchTokenCaps } from "./gmgn.js";
import { alertPooledLaunch } from "./pool-alert.js";
import { fetchAlikePools, fetchPairSwaps, pickMainV4, quoteScore } from "./v4pools.js";
import { dexPaused, fetchDex, noteDex429 } from "./dex-feed.js";
import { detectNow } from "./clock.js";
import { nowSec, sleep } from "./util.js";

function classify(marketCap, fallback = "unlisted") {
  return capStatus(marketCap) || fallback || "unlisted";
}

function isPoolId(value) {
  const pair = String(value || "");
  return /^0x[a-fA-F0-9]{40}$/.test(pair) || /^0x[a-fA-F0-9]{64}$/.test(pair);
}

function dextoolsUrl(pairAddress) {
  const pair = String(pairAddress || "");
  if (!isPoolId(pair)) return "";
  return `https://www.dextools.io/app/ether/pair-explorer/${pair}`;
}

function exchangeLabel(pair) {
  const labels = Array.isArray(pair.labels) ? pair.labels.map((item) => String(item)) : [];
  const version = labels.find((item) => /^v\d/i.test(item));
  if (version) return version.toLowerCase();
  if (labels[0]) return labels[0].toLowerCase();
  return String(pair.dexId || "").toLowerCase();
}

function usableCap(value) {
  const number = Number(value);
  return number > 0 && number <= 1e12 ? number : 0;
}

function pairStatus(marketCap) {
  return capStatus(marketCap) || "unlisted";
}

function pairRecord(pair, threshold) {
  const liquidity = Number(pair.liquidity?.usd ?? 0);
  const buys = pair.txns?.h24?.buys || 0;
  const sells = pair.txns?.h24?.sells || 0;
  return {
    pairAddress: pair.pairAddress,
    dex: pair.dexId || null,
    label: exchangeLabel(pair),
    priceUsd: pair.priceUsd != null ? Number(pair.priceUsd) : null,
    liquidityUsd: liquidity,
    marketCap: pair.marketCap != null ? Number(pair.marketCap) : null,
    fdv: pair.fdv != null ? Number(pair.fdv) : null,
    volume24h: pair.volume?.h24 != null ? Number(pair.volume.h24) : null,
    priceChange24h: pair.priceChange?.h24 != null ? Number(pair.priceChange.h24) : null,
    txns24h: buys + sells,
    txnsBuys: buys,
    txnsSells: sells,
    pairCreatedAt: pair.pairCreatedAt ? Math.floor(Number(pair.pairCreatedAt) / 1000) : null,
    status: pairStatus(usableCap(pair.marketCap) || usableCap(pair.fdv) || null),
    dextoolsUrl: dextoolsUrl(pair.pairAddress),
    dexscreenerUrl: pair.url || null,
    quoteSymbol: pair.quoteToken?.symbol || null,
    liquidity,
  };
}

async function fetchTokenPairs(address, timeout = 20000, attempts = 3) {
  const url = `https://api.dexscreener.com/token-pairs/v1/ethereum/${address}`;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const response = await fetchDex(url, timeout);
    if (response.status === 429) {
      await sleep(500 * attempt);
      continue;
    }
    if (!response.ok) throw new Error(`Dexscreener HTTP ${response.status}`);
    const payload = await response.json();
    await sleep(220);
    return Array.isArray(payload) ? payload : payload.pairs || [];
  }
  throw new Error("Dexscreener rate limit");
}

async function fetchTransferCount(address) {
  const response = await fetch(`https://eth.blockscout.com/api/v2/tokens/${address}/counters`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(4000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Blockscout HTTP ${response.status}`);
  const payload = await response.json();
  return parseCount(payload.transfers_count);
}

function parseCount(value) {
  const digits = String(value ?? "").replace(/[^\d]/g, "");
  if (!digits) return null;
  const count = Number(digits);
  return Number.isFinite(count) ? count : null;
}

function largestCount(...values) {
  const counts = values.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0);
  if (!counts.length) return null;
  return Math.max(...counts);
}

function mapLimit(items, limit, fn) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await fn(items[index], index);
    }
  });
  return Promise.all(workers);
}

function markMainPair(records) {
  const v4 = records.filter((record) => String(record.label || "").toLowerCase() === "v4");
  const choice = pickMainV4(
    v4.map((record) => ({
      id: String(record.pairAddress || "").toLowerCase(),
      liquidity: Number(record.liquidityUsd) || 0,
      quote: quoteScore(record.quoteSymbol),
      tx: Number(record.txnsTotal) || 0,
      fee: record.fee == null ? null : Number(record.fee),
    })),
  );
  for (const record of records) {
    record.isMain = choice && String(record.pairAddress || "").toLowerCase() === choice.id ? 1 : 0;
  }
  return records;
}

function displayPair(records) {
  const main = records.find((record) => record.isMain);
  if (main) return main;
  return records.reduce((best, record) => {
    if (!best || Number(record.liquidityUsd) > Number(best.liquidityUsd)) return record;
    return best;
  }, null);
}

async function attachV4Pairs(token, records, threshold) {
  let pools = [];
  try {
    pools = await fetchAlikePools(token);
  } catch (error) {
    console.error("v4 pools", token, error.message);
    return markMainPair(records);
  }
  const byId = new Map(records.map((record) => [String(record.pairAddress || "").toLowerCase(), record]));
  for (const pool of pools) {
    if (!pool.v4 || !pool.id) continue;
    const existing = byId.get(pool.id);
    if (existing) {
      if (pool.tx > 0) existing.txnsTotal = pool.tx;
      if (pool.fee != null) existing.fee = pool.fee;
      if (!existing.quoteSymbol && pool.quote) existing.quoteSymbol = pool.quote;
      continue;
    }
    byId.set(pool.id, {
      pairAddress: pool.id,
      dex: "uniswap",
      label: "v4",
      quoteSymbol: pool.quote || null,
      priceUsd: pool.price,
      liquidityUsd: pool.liquidity || 0,
      marketCap: null,
      volume24h: null,
      priceChange24h: null,
      txns24h: null,
      txnsTotal: pool.tx || null,
      pairCreatedAt: null,
      status: pairStatus(null),
      dextoolsUrl: dextoolsUrl(pool.id),
      dexscreenerUrl: null,
      fee: pool.fee,
      liquidity: pool.liquidity || 0,
    });
  }
  const merged = [...byId.values()];
  const v4 = merged.filter((record) => String(record.label || "").toLowerCase() === "v4");
  await mapLimit(v4, 3, async (record) => {
    try {
      const stats = await fetchPairSwaps(record.pairAddress);
      if (!stats) return;
      if (stats.tx != null) record.txnsTotal = stats.tx;
      if (stats.tx24h != null) record.txns24h = stats.tx24h;
      else if (stats.tx != null && stats.createdAt && Date.now() - stats.createdAt < 24 * 60 * 60 * 1000) record.txns24h = stats.tx;
    } catch (error) {
      console.error("v4 pair tx", record.pairAddress, error.message);
    }
  });
  return markMainPair(merged);
}

function bestPair(pairs, token) {
  const want = String(token || "").toLowerCase();
  const records = pairs.filter((pair) => {
    if (!isPoolId(pair.pairAddress)) return false;
    const base = String(pair.baseToken?.address || "").toLowerCase();
    return !want || base === want;
  });
  records.sort((a, b) => {
    const liquidity = Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0);
    if (liquidity) return liquidity;
    const score = (pair) => ((pair.labels || []).some((label) => /^v4/i.test(String(label))) ? 1 : 0);
    return score(b) - score(a);
  });
  return records[0] || null;
}

async function rememberLaunchMarket(token, pairs) {
  const existing = getToken(token);
  if (!existing) return;
  const threshold = Number(getSettings().rugLiquidityUsd) || 1500;
  const records = pairs.filter((pair) => pair.pairAddress).map((pair) => pairRecord(pair, threshold));
  if (!records.length) return;
  const enriched = await attachV4Pairs(token, records, threshold);
  replaceTokenPairs(token, enriched);
  const firstPool = noteLiquidityAdded(token);
  const winner = displayPair(enriched);
  if (!winner) return;
  const previousPeak = Number(existing.peak_liquidity_usd) || 0;
  const liquidity = Number(winner.liquidityUsd ?? 0);
  winner.marketCap = await resolveMarketCap(token, enriched, winner.priceUsd, existing.market_cap, winner.marketCap);
  const v4 = String(winner.label || "").toLowerCase() === "v4";
  updateTokenMarket(token, {
    pairAddress: winner.pairAddress || null,
    dex: winner.dex,
    priceUsd: winner.priceUsd,
    liquidityUsd: liquidity,
    marketCap: winner.marketCap,
    fdv: winner.fdv,
    volume24h: winner.volume24h,
    priceChange24h: winner.priceChange24h,
    txns24h: winner.txns24h,
    txnsBuys: winner.txnsBuys,
    txnsSells: winner.txnsSells,
    txnsTotal: v4 ? (winner.txnsTotal == null ? null : winner.txnsTotal) : largestCount(winner.txns24h, existing.txns_total),
    peakLiquidityUsd: Math.max(previousPeak, liquidity),
    pairCreatedAt: winner.pairCreatedAt || existing.pair_created_at,
    status: classify(winner.marketCap, existing.status),
    dextoolsUrl: winner.dextoolsUrl || dextoolsUrl(winner.pairAddress),
    dexscreenerUrl: `https://dexscreener.com/ethereum/${token}`,
  });
  if (firstPool) {
    alertPooledLaunch(token, Number(winner.pairCreatedAt) || Number(existing.pair_created_at) || 0, {
      pairAddress: winner.pairAddress,
      dextoolsUrl: winner.dextoolsUrl || dextoolsUrl(winner.pairAddress),
      marketCap: winner.marketCap,
      liquidityUsd: liquidity,
      priceUsd: winner.priceUsd,
    });
  }
}

const supplyCache = new Map();

async function listedSupply(address) {
  const key = String(address || "").toLowerCase();
  const cached = supplyCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.value;
  let value = 0;
  try {
    const response = await fetch(`https://www.dextools.io/shared/data/token?tokens=ether:${key}`, {
      headers: { accept: "application/json", referer: "https://www.dextools.io/app/ether/pair-explorer" },
      signal: AbortSignal.timeout(4000),
    });
    if (response.ok) {
      const body = await response.json();
      const metrics = body?.data?.[0]?.metrics || {};
      const total = Number(metrics.totalSupply);
      const max = Number(metrics.maxSupply);
      const circulating = Number(metrics.circulatingSupply);
      value = circulating > 0 ? circulating : total > 0 ? total : max > 0 ? max : 0;
    }
  } catch (error) {
    console.error("token supply", error.message);
  }
  supplyCache.set(key, { at: Date.now(), value });
  return value;
}

async function resolveMarketCap(address, records, priceUsd, existingCap, winnerCap) {
  let cap = usableCap(winnerCap);
  if (!(cap > 0)) {
    for (const record of records || []) {
      const value = usableCap(record.marketCap);
      if (value > cap) cap = value;
    }
  }
  if (!(cap > 0) && Number(priceUsd) > 0) {
    const supply = await listedSupply(address);
    const computed = Number(priceUsd) * supply;
    if (usableCap(computed)) cap = computed;
  }
  if (!(cap > 0)) cap = usableCap(existingCap);
  return cap > 0 ? cap : null;
}

function dexCap(pairs, token) {
  const want = String(token || "").toLowerCase();
  const rows = pairs.filter((pair) => String(pair.baseToken?.address || "").toLowerCase() === want);
  rows.sort((a, b) => (Number(b.liquidity?.usd) || 0) - (Number(a.liquidity?.usd) || 0));
  for (const row of rows) {
    const cap = usableCap(row.marketCap);
    if (cap > 0 && (Number(row.liquidity?.usd) || 0) > 0) return cap;
  }
  return 0;
}

function poolPrice(rows) {
  const live = rows.filter((row) => row.price > 0 && row.liquidity > 0);
  const v4 = live.filter((row) => row.v4);
  if (v4.length) {
    const choice = pickMainV4(v4.map((row) => ({
      id: row.id,
      liquidity: row.liquidity,
      quote: quoteScore(row.quote),
      tx: row.tx,
      fee: row.fee,
    })));
    const winner = v4.find((row) => row.id === choice?.id) || v4[0];
    return winner?.price || 0;
  }
  live.sort((a, b) => b.liquidity - a.liquidity);
  return live[0]?.price || 0;
}

export async function lookupTradeCap(address) {
  const token = String(address || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(token)) return null;
  let pairs = [];
  try {
    const response = await fetchDex(`https://api.dexscreener.com/tokens/v1/ethereum/${token}`, 4000);
    if (response.ok) {
      const payload = await response.json();
      pairs = Array.isArray(payload) ? payload : payload.pairs || [];
      const cap = dexCap(pairs, token);
      if (cap > 0) {
        noteMarketCap(token, cap);
        return cap;
      }
    }
  } catch (error) {
    console.error("trade cap", error.message);
  }
  const priced = pairs
    .filter((pair) => String(pair.baseToken?.address || "").toLowerCase() === token && Number(pair.priceUsd) > 0 && Number(pair.liquidity?.usd) > 0)
    .sort((a, b) => (Number(b.liquidity?.usd) || 0) - (Number(a.liquidity?.usd) || 0))[0];
  if (priced) {
    const supply = await listedSupply(token);
    if (supply > 0) {
      const cap = usableCap(Number(priced.priceUsd) * supply);
      if (cap > 0) {
        noteMarketCap(token, cap);
        return cap;
      }
    }
  }
  try {
    const [pools, supply] = await Promise.all([
      fetchAlikePools(token).catch(() => []),
      listedSupply(token),
    ]);
    const price = poolPrice(pools);
    if (price > 0 && supply > 0) {
      const cap = usableCap(price * supply);
      if (cap > 0) {
        noteMarketCap(token, cap);
        return cap;
      }
    }
  } catch (error) {
    console.error("trade cap", error.message);
  }
  const stored = getToken(token);
  const cap = usableCap(stored?.market_cap);
  const age = nowSec() - (Number(stored?.market_at) || 0);
  if (cap > 0 && age >= 0 && age < 10 * 60) return cap;
  return null;
}

export async function lookupLaunchMarket(address) {
  const token = String(address || "").toLowerCase();
  const deadline = Date.now() + 20_000;
  let pairs = [];
  while (Date.now() < deadline) {
    try {
      pairs = await fetchTokenPairs(token, 6000, 1);
      if (bestPair(pairs, token)) break;
    } catch (error) {
      console.error("launch pair lookup", error.message);
    }
    if (Date.now() + 2500 >= deadline) break;
    await sleep(2500);
  }
  const best = bestPair(pairs, token);
  if (best) await rememberLaunchMarket(token, pairs.filter((pair) => String(pair.baseToken?.address || "").toLowerCase() === token));
  const saved = best?.pairAddress ? null : getToken(token);
  const pairAddress = best?.pairAddress || saved?.pair_address || "";
  const header = pairs.map((pair) => pair.info?.header).find((url) => typeof url === "string" && url.startsWith("https://")) || "";
  if (header) setTokenBanner(token, header);
  const socials = Array.isArray(best?.info?.socials) ? best.info.socials : [];
  const website = Array.isArray(best?.info?.websites) ? best.info.websites[0]?.url || "" : "";
  return {
    pairAddress,
    dextoolsUrl: dextoolsUrl(pairAddress),
    dexscreenerUrl: /^0x[a-f0-9]{40}$/.test(token) ? `https://dexscreener.com/ethereum/${token}` : "",
    imageUrl: header || "",
    logoUrl: typeof best?.info?.imageUrl === "string" ? best.info.imageUrl : "",
    pairCreatedAt: best?.pairCreatedAt ? Math.floor(Number(best.pairCreatedAt) / 1000) : null,
    priceUsd: best?.priceUsd != null ? Number(best.priceUsd) : null,
    liquidityUsd: best?.liquidity?.usd != null ? Number(best.liquidity.usd) : null,
    marketCap: best?.marketCap != null ? Number(best.marketCap) : null,
    volume24h: best?.volume?.h24 != null ? Number(best.volume.h24) : null,
    priceChange24h: best?.priceChange?.h24 != null ? Number(best.priceChange.h24) : null,
    website: /^https?:\/\//i.test(website) ? website : "",
    twitter: socialUrl(socials, "twitter"),
  };
}

function socialUrl(socials, type) {
  const match = socials.find((item) => String(item?.type || "").toLowerCase() === type);
  const url = String(match?.url || "");
  return /^https?:\/\//i.test(url) ? url : "";
}

async function fetchPairs(addresses) {
  const all = [];
  for (let index = 0; index < addresses.length; index += 30) {
    const chunk = addresses.slice(index, index + 30);
    try {
      const response = await fetchDex(`https://api.dexscreener.com/tokens/v1/ethereum/${chunk.join(",")}`, 8000);
      if (response.status === 429) {
        noteDex429();
        throw new Error("Dexscreener HTTP 429");
      }
      if (!response.ok) throw new Error(`Dexscreener HTTP ${response.status}`);
      const payload = await response.json();
      const pairs = Array.isArray(payload) ? payload : payload.pairs || [];
      all.push(...pairs);
    } catch (error) {
      console.error("market refresh failed", error.message);
    }
    if (index + 30 < addresses.length) await sleep(250);
  }
  return all;
}

let marketChain = Promise.resolve();
let liveMarketStarted = false;

export function refreshMarkets(addresses, options = {}) {
  const run = marketChain.then(() => refreshMarketsNow(addresses, options));
  marketChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

export function startLiveMarkets() {
  if (liveMarketStarted) return;
  liveMarketStarted = true;
  const run = async (label, load, pause, options) => {
    while (getSettings().live === "1") {
      try {
        if (dexPaused()) {
          await sleep(pause);
          continue;
        }
        const addresses = load();
        if (addresses.length) await refreshMarkets(addresses, options);
      } catch (error) {
        console.error(label, error.message);
      }
      await sleep(pause);
    }
  };
  run(
    "live markets",
    () => listTokenAddresses("WHERE status IN ('live', 'thin') ORDER BY COALESCE(market_at, 0) ASC LIMIT 30"),
    15000,
    { transfers: false, v4: false },
  ).then(() => {
    liveMarketStarted = false;
  });
  run(
    "market backlog",
    () => listTokenAddresses("ORDER BY COALESCE(market_at, 0) ASC LIMIT 8"),
    60000,
    { transfers: true },
  );
  const caps = async () => {
    console.log("GMGN market caps refresh live and thin tokens for rug checks");
    let refreshed = 0;
    let loggedAt = Date.now();
    while (getSettings().live === "1") {
      try {
        const addresses = listTokenAddresses("WHERE status IN ('live', 'thin') ORDER BY COALESCE(market_at, 0) ASC LIMIT 10");
        if (addresses.length) {
          const rows = await readCaps(addresses);
          const found = new Set();
          for (const row of rows) {
            if (!(row.marketCap > 0)) continue;
            saveTokenCap(row.address, row.marketCap);
            found.add(row.address);
          }
          for (const address of addresses) {
            if (!found.has(address)) touchTokenMarket(address);
          }
          refreshed += addresses.length;
        }
      } catch (error) {
        console.error("gmgn caps", error.message);
        await sleep(1500);
      }
      if (Date.now() - loggedAt >= 60000) {
        console.log(`GMGN market caps refreshed ${refreshed} live and thin tokens in the last minute`);
        refreshed = 0;
        loggedAt = Date.now();
      }
      await sleep(20);
    }
    liveMarketStarted = false;
  };
  watchFreshPools();
}

async function readCaps(addresses) {
  return fetchTokenCaps(addresses);
}

function startCapSweep() {
  const loop = async () => {
    console.log("Live and thin market caps are swept so a rug is seen within a minute");
    while (getSettings().live === "1") {
      const startedAt = Date.now();
      let updated = 0;
      try {
        const addresses = listTokenAddresses("WHERE status IN ('live', 'thin') ORDER BY COALESCE(market_at, 0) ASC");
        for (let index = 0; index < addresses.length; ) {
          if (getSettings().live !== "1") break;
          if (dexPaused()) {
            await sleep(1000);
            continue;
          }
          const chunk = addresses.slice(index, index + 30);
          index += 30;
          const pairs = await fetchPairs(chunk);
          const best = new Map();
          for (const pair of pairs) {
            const token = String(pair.baseToken?.address || "").toLowerCase();
            if (!chunk.includes(token)) continue;
            const cap = usableCap(pair.marketCap) || usableCap(pair.fdv);
            if (!(cap > 0)) continue;
            const previous = best.get(token);
            if (!previous || (Number(pair.liquidity?.usd) || 0) > previous.liquidity) {
              best.set(token, { cap, liquidity: Number(pair.liquidity?.usd) || 0 });
            }
          }
          for (const address of chunk) {
            const row = best.get(address);
            if (row) {
              saveTokenCap(address, row.cap);
              updated += 1;
            } else {
              touchTokenMarket(address);
            }
          }
          await sleep(280);
        }
        console.log(`Market cap sweep checked ${addresses.length} tokens, updated ${updated}, in ${Math.round((Date.now() - startedAt) / 1000)}s`);
      } catch (error) {
        console.error("cap sweep", error.message);
      }
      const spent = Date.now() - startedAt;
      if (spent < 45000) await sleep(45000 - spent);
    }
  };
  loop();
}

function watchFreshPools() {
  const loop = async () => {
    console.log("Fresh rival tokens are checked for a pool every few seconds");
    while (true) {
      try {
        const since = detectNow() - 30 * 60;
        const addresses = listTokenAddresses(
          "WHERE status = 'unlisted' AND COALESCE(liquidity_added, 0) = 0 AND COALESCE(created_at, 0) >= ? ORDER BY created_at DESC LIMIT 30",
          [since],
        );
        if (addresses.length && !dexPaused()) {
          const pairs = await fetchPairs(addresses);
          const pooled = new Set(
            pairs
              .filter((pair) => addresses.includes(String(pair.baseToken?.address || "").toLowerCase()) && pair.pairAddress)
              .map((pair) => String(pair.baseToken.address).toLowerCase()),
          );
          for (const address of pooled) {
            await rememberLaunchMarket(address, pairs.filter((pair) => String(pair.baseToken?.address || "").toLowerCase() === address));
          }
        }
      } catch (error) {
        console.error("fresh pool", error.message);
      }
      await sleep(3000);
    }
  };
  loop();
}

async function refreshMarketsNow(addresses, options = {}) {
  const settings = getSettings();
  const threshold = Number(settings.rugLiquidityUsd) || 1500;
  const list =
    addresses && addresses.length
      ? [...new Set(addresses.map((address) => address.toLowerCase()))]
      : listTokenAddresses("ORDER BY COALESCE(market_at, 0) ASC LIMIT 180");
  let updated = 0;
  const report = typeof options.onProgress === "function" ? options.onProgress : null;
  if (report) report(0, list.length);
  for (let index = 0; index < list.length; index += 30) {
    const chunk = list.slice(index, index + 30);
    let pairs = [];
    try {
      pairs = await fetchPairs(chunk);
    } catch (error) {
      console.error("market refresh failed", error.message);
      continue;
    }
    const grouped = new Map();
    const banners = new Map();
    for (const pair of pairs) {
      const token = pair.baseToken?.address?.toLowerCase();
      if (!token || !chunk.includes(token)) continue;
      const header = pair.info?.header;
      if (typeof header === "string" && header.startsWith("https://")) banners.set(token, header);
      if (!pair.pairAddress) continue;
      const list = grouped.get(token) || [];
      list.push(pairRecord(pair, threshold));
      grouped.set(token, list);
    }
    for (const [token, header] of banners) setTokenBanner(token, header);
    for (const address of chunk) {
      const existing = getToken(address);
      if (!existing) continue;
      const found = grouped.get(address) || [];
      const records = options.v4 === false ? markMainPair(found) : await attachV4Pairs(address, found, threshold);
      const pooled = Number(existing.liquidity_added) === 1 || Boolean(existing.pair_address) || Number(existing.pair_created_at) > 0;
      if (!records.length && pooled) {
        if (existing.status === "unlisted") noteLiquidityAdded(address);
        updated += 1;
        continue;
      }
      let firstPool = false;
      if (records.length) {
        replaceTokenPairs(address, records);
        firstPool = noteLiquidityAdded(address);
      } else {
        replaceTokenPairs(address, records);
      }
      const winner = displayPair(records);
      const previousPeak = Number(existing.peak_liquidity_usd) || 0;
      const v4 = String(winner?.label || "").toLowerCase() === "v4";
      let indexedTotal = null;
      if (!v4 && options.transfers !== false) {
        try {
          indexedTotal = await fetchTransferCount(address);
        } catch (error) {
          console.error("transfer count skipped", address, error.message);
        }
      }
      const txnsTotal = v4
        ? winner?.txnsTotal == null ? null : winner.txnsTotal
        : largestCount(indexedTotal, winner?.txns24h, existing.txns_total);
      if (!winner) {
        const status = classify(existing.market_cap, existing.status);
        updateTokenMarket(address, {
          pairAddress: existing.pair_address,
          dex: existing.dex,
          priceUsd: status === "rugged" ? existing.price_usd : null,
          liquidityUsd: status === "rugged" ? 0 : null,
          marketCap: existing.market_cap,
          fdv: existing.fdv,
          volume24h: null,
          priceChange24h: null,
          txns24h: null,
          txnsTotal,
          peakLiquidityUsd: previousPeak,
          pairCreatedAt: existing.pair_created_at,
          status,
          dextoolsUrl: dextoolsUrl(existing.pair_address),
          dexscreenerUrl: `https://dexscreener.com/ethereum/${address}`,
        });
        updated += 1;
        continue;
      }
      const liquidity = Number(winner.liquidityUsd ?? 0);
      const peak = Math.max(previousPeak, liquidity);
      winner.marketCap = await resolveMarketCap(address, records, winner.priceUsd, existing.market_cap, winner.marketCap);
      updateTokenMarket(address, {
        pairAddress: winner.pairAddress || null,
        dex: winner.dex,
        priceUsd: winner.priceUsd,
        liquidityUsd: liquidity,
        marketCap: winner.marketCap,
        fdv: winner.fdv,
        volume24h: winner.volume24h,
        priceChange24h: winner.priceChange24h,
        txns24h: winner.txns24h,
        txnsBuys: winner.txnsBuys,
        txnsSells: winner.txnsSells,
        txnsTotal,
        peakLiquidityUsd: peak,
        pairCreatedAt: winner.pairCreatedAt || existing.pair_created_at,
        status: classify(winner.marketCap, existing.status),
        dextoolsUrl: winner.dextoolsUrl || dextoolsUrl(winner.pairAddress),
        dexscreenerUrl: `https://dexscreener.com/ethereum/${address}`,
      });
      if (firstPool) {
        alertPooledLaunch(address, Number(winner.pairCreatedAt) || Number(existing.pair_created_at) || 0, {
          pairAddress: winner.pairAddress,
          dextoolsUrl: winner.dextoolsUrl || dextoolsUrl(winner.pairAddress),
          marketCap: winner.marketCap,
          liquidityUsd: liquidity,
          priceUsd: winner.priceUsd,
        });
      }
      updated += 1;
    }
    if (report) report(Math.min(list.length, index + chunk.length), list.length);
    if (index + 30 < list.length) await sleep(250);
  }
  return updated;
}
