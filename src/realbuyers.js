import { getToken, listBuyerPairs, listTokenSwaps, mainTokenPair } from "./db.js";
import { fetchDex } from "./dex-feed.js";
import { teamAddresses } from "./profit.js";
import { ethToWei, sleep } from "./util.js";

const cache = new Map();
let ethQuote = { at: 0, usd: 0 };

const RETRYABLE = new Set([403, 408, 425, 429, 500, 502, 503, 504]);

async function getJson(url, headers = {}, onRetry) {
  let lastError = new Error("Dextools request failed");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          accept: "application/json",
          "accept-encoding": "identity",
          referer: "https://www.dextools.io/app/ether/pair-explorer",
          ...headers,
        },
        signal: AbortSignal.timeout(12000),
      });
      if (RETRYABLE.has(response.status)) {
        lastError = new Error(`Dextools HTTP ${response.status}`);
        if (attempt === 3) break;
        onRetry?.(lastError);
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (!response.ok) {
        const error = new Error(`Dextools HTTP ${response.status}`);
        error.permanent = response.status < 500;
        throw error;
      }
      return await response.json();
    } catch (error) {
      if (error?.permanent) throw error;
      lastError = error;
      if (attempt === 3) break;
      onRetry?.(error);
      await sleep(400 * (attempt + 1));
    }
  }
  throw lastError;
}

function realSwaps(token, createdBlock) {
  const rows = listTokenSwaps(token);
  const block = Number(createdBlock) || 0;
  const counts = new Map();
  for (const row of rows) {
    const dest = String(row.tx_to || "").toLowerCase();
    if (!dest) continue;
    counts.set(dest, (counts.get(dest) || 0) + 1);
  }
  const team = new Set(teamAddresses([...counts].map(([dest, n]) => ({ dest, n }))));
  return rows.filter((row) => {
    if (block > 0 && Number(row.block_number) === block) return false;
    const side = String(row.side || "");
    if (Number(row.measured) !== 1 || (side !== "buy" && side !== "sell")) return false;
    return !team.has(String(row.tx_to || "").toLowerCase());
  });
}

function eventUsd(event) {
  const type = String(event?.type || "").toLowerCase();
  const usd = Number(event?.amountUSD);
  if ((type === "buy" || type === "sell") && Number.isFinite(usd) && usd >= 0) return usd;
  return null;
}

const READ_RPCS = ["https://ethereum.publicnode.com", "https://eth.drpc.org"];

async function rpcBatch(method, paramsList) {
  if (!paramsList.length) return new Map();
  const body = paramsList.map((params, index) => ({ jsonrpc: "2.0", id: index, method, params }));
  let lastError = new Error("RPC batch failed");
  for (const url of READ_RPCS) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const payload = await response.json();
      const rows = Array.isArray(payload) ? payload : [payload];
      const results = new Map();
      for (const item of rows) {
        if (!item || item.result == null || item.error) continue;
        results.set(Number(item.id), item.result);
      }
      if (results.size) return results;
      lastError = new Error("RPC batch was empty");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function fillMissingTrades(rows, chart, events, supply) {
  const blocks = [...new Set(rows.filter((row) => !row.time && row.block > 0).map((row) => row.block))];
  for (let index = 0; index < blocks.length; index += 20) {
    const slice = blocks.slice(index, index + 20);
    try {
      const results = await rpcBatch("eth_getBlockByNumber", slice.map((block) => [`0x${block.toString(16)}`, false]));
      results.forEach((block, id) => {
        const time = Number(BigInt(block?.timestamp || "0x0"));
        const number = slice[id];
        if (!time || !number) return;
        for (const row of rows) if (row.block === number && !row.time) row.time = time;
      });
    } catch (error) {
      console.error("real buyers blocks", error.message);
    }
  }
  const missingMakers = rows.filter((row) => !row.maker && /^0x[a-f0-9]{64}$/.test(row.tx));
  for (let index = 0; index < missingMakers.length; index += 20) {
    const slice = missingMakers.slice(index, index + 20);
    try {
      const results = await rpcBatch("eth_getTransactionByHash", slice.map((row) => [row.tx]));
      results.forEach((tx, id) => {
        const maker = String(tx?.from || "").toLowerCase();
        if (/^0x[a-f0-9]{40}$/.test(maker)) slice[id].maker = maker;
      });
    } catch (error) {
      console.error("real buyers makers", error.message);
    }
  }
  const counts = new Map();
  for (const row of rows) {
    if (!row.maker) continue;
    counts.set(row.maker, (counts.get(row.maker) || 0) + 1);
  }
  const prices = [];
  for (const event of events || []) {
    const time = Number(event?.timestamp) || 0;
    const price = Number(event?.price) || Number(event?.previousData?.price) || 0;
    if (time > 0 && price > 0) prices.push({ time, price });
  }
  prices.sort((a, b) => a.time - b.time);
  const candles = [...(chart || [])].filter((point) => point.time > 0 && point.mcap > 0).sort((a, b) => a.time - b.time);
  for (const row of rows) {
    if (row.count == null && row.maker) row.count = counts.get(row.maker) || 1;
    if (row.mcap != null || !row.time) continue;
    let price = 0;
    let gap = Infinity;
    for (const point of prices) {
      const distance = Math.abs(point.time - row.time);
      if (distance < gap) {
        price = point.price;
        gap = distance;
      } else if (point.time > row.time) break;
    }
    if (supply > 0 && price > 0 && gap <= 6 * 3600) {
      row.mcap = price * supply;
      continue;
    }
    let chosen = null;
    for (const point of candles) {
      if (Math.abs(point.time - row.time) <= 15 * 60) chosen = point;
    }
    if (chosen) row.mcap = chosen.mcap;
  }
}

async function ethUsd() {
  if (ethQuote.usd > 0 && Date.now() - ethQuote.at < 60_000) return ethQuote.usd;
  try {
    const response = await fetchDex("https://api.dexscreener.com/tokens/v1/ethereum/0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", 8000);
    if (!response.ok) return ethQuote.usd || 0;
    const body = await response.json();
    const price = Number(Array.isArray(body) ? body.find((pair) => Number(pair?.priceUsd) > 0)?.priceUsd : 0);
    if (price > 0) ethQuote = { at: Date.now(), usd: price };
    return price > 0 ? price : 0;
  } catch {
    return ethQuote.usd || 0;
  }
}

function weiFromEth(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  try {
    return ethToWei(number.toFixed(18)).toString();
  } catch {
    return null;
  }
}

async function gecko(url) {
  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "RivalTracker/1.0" },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`Chart HTTP ${response.status}`);
  return response.json();
}

function candlePlan(span) {
  if (span <= 6 * 3600) return { frame: "minute", aggregate: 1 };
  if (span <= 36 * 3600) return { frame: "minute", aggregate: 5 };
  if (span <= 10 * 86400) return { frame: "minute", aggregate: 15 };
  if (span <= 40 * 86400) return { frame: "hour", aggregate: 1 };
  return { frame: "hour", aggregate: 4 };
}

async function poolCloses(pair, fromSec) {
  const now = Math.floor(Date.now() / 1000);
  const plan = candlePlan(Math.max(300, now - fromSec));
  const rows = [];
  let before = null;
  for (let page = 0; page < 4; page += 1) {
    const older = before ? `&before_timestamp=${before}` : "";
    const body = await gecko(
      `https://api.geckoterminal.com/api/v2/networks/eth/pools/${pair}/ohlcv/${plan.frame}?aggregate=${plan.aggregate}&limit=1000&currency=usd${older}`,
    );
    const list = body?.data?.attributes?.ohlcv_list || [];
    if (!list.length) break;
    for (const item of list) {
      const time = Number(item?.[0]);
      const close = Number(item?.[4]);
      if (time > 0 && close > 0) rows.push({ time, close, high: Number(item?.[2]) || close, low: Number(item?.[3]) || close });
    }
    const oldest = Number(list[list.length - 1]?.[0]);
    if (!oldest || oldest <= fromSec || list.length < 1000) break;
    before = oldest;
  }
  const unique = [];
  for (const row of rows.sort((a, b) => a.time - b.time)) {
    if (row.time < fromSec - 3600) continue;
    if (unique.length && unique[unique.length - 1].time === row.time) unique[unique.length - 1] = row;
    else unique.push(row);
  }
  return unique;
}

async function topGeckoPool(token) {
  const body = await gecko(`https://api.geckoterminal.com/api/v2/networks/eth/tokens/${token}/pools?page=1`);
  const id = String(body?.data?.[0]?.id || "");
  const pool = id.slice(id.indexOf("_") + 1).toLowerCase();
  return /^0x[a-f0-9]{40}$/.test(pool) || /^0x[a-f0-9]{64}$/.test(pool) ? pool : "";
}

async function tokenChart(tokenRow, supply) {
  if (!(supply > 0)) return [];
  const preferred = mainTokenPair(tokenRow.address);
  const from = Number(tokenRow.pair_created_at) || Number(tokenRow.created_at) || Math.floor(Date.now() / 1000) - 30 * 86400;
  let candles = preferred ? await poolCloses(preferred, from).catch(() => []) : [];
  if (candles.length < 2) {
    const pool = await topGeckoPool(tokenRow.address).catch(() => "");
    if (pool && pool !== preferred) candles = await poolCloses(pool, from).catch(() => []);
  }
  return candles.map((row) => ({
    time: row.time,
    mcap: row.close * supply,
    high: row.high * supply,
    low: row.low * supply,
  }));
}

async function tokenSupply(token) {
  const body = await getJson(`https://www.dextools.io/shared/data/token?tokens=ether:${token}`);
  const metrics = body?.data?.[0]?.metrics || {};
  const circulating = Number(metrics.circulatingSupply);
  const total = Number(metrics.totalSupply);
  const max = Number(metrics.maxSupply);
  if (circulating > 0) return circulating;
  if (total > 0) return total;
  if (max > 0) return max;
  return null;
}

async function mapLimited(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function pairEvents(pair, onPage, needed) {
  const events = [];
  const seen = new Set();
  let cursor = null;
  let fetched = 0;
  let emptyPages = 0;
  for (let page = 0; page < 300; page += 1) {
    if (needed?.size === 0) {
      onPage?.(fetched, true);
      return { events, complete: true };
    }
    const parts = ["limit=100"];
    if (cursor) {
      for (const [key, value] of Object.entries(cursor)) {
        if (value != null) parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
      }
    }
    const direction = cursor ? "desc" : "newest";
    let body;
    try {
      body = await getJson(
        `https://www.dextools.io/api/core/pool/events/ether/${pair}/${direction}?${parts.join("&")}`,
        { "X-API-Version": "2" },
        () => onPage?.(fetched, false, "Retrying pool trades"),
      );
    } catch (error) {
      console.error("real buyers", pair, error.message);
      onPage?.(fetched, true);
      return { events, complete: false };
    }
    const data = body?.data || {};
    let added = 0;
    for (const event of data.events || []) {
      const id = String(event.id || "").toLowerCase();
      if (!/^0x[a-f0-9]{64}$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      events.push(event);
      added += 1;
      needed?.delete(id);
    }
    fetched += 1;
    const next = data.next;
    const repeated = cursor && next && next.blockNumber === cursor.blockNumber && next.logIndex === cursor.logIndex;
    if (added === 0) emptyPages += 1;
    else emptyPages = 0;
    const more = Boolean(next) && !repeated && emptyPages < 2 && needed?.size !== 0;
    onPage?.(fetched, !more);
    if (!more) return { events, complete: !next || needed?.size === 0 };
    cursor = next;
  }
  onPage?.(fetched, true);
  return { events, complete: needed?.size === 0 };
}

const buyerProgress = new Map();
const buyerFlights = new Map();

function publishProgress(token, tracker, label) {
  const done = tracker.parts.reduce((sum, part) => sum + part.done, 0) + tracker.extraDone;
  const total = tracker.parts.reduce((sum, part) => sum + part.total, 0) + tracker.extraTotal;
  const percent = total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 0;
  const previous = buyerProgress.get(token)?.percent || 0;
  buyerProgress.set(token, { percent: Math.max(previous, percent), label });
}

function advancePair(token, tracker, index, used, finished, label) {
  const part = tracker.parts[index];
  if (!part) return;
  if (finished) part.done = Math.max(part.done, part.total);
  else {
    if (used >= part.total) part.total = used + 1;
    part.done = used;
  }
  publishProgress(token, tracker, label);
}

export function realBuyerProgress(address) {
  const token = String(address || "").toLowerCase();
  return buyerProgress.get(token) || { percent: 0, label: "Fetching pool trades" };
}

async function loadRealBuyerTrades(token, saved) {
  const swaps = realSwaps(token, saved.created_block);
  const ready = Boolean(saved.profit_checked_at);
  const pairs = listBuyerPairs(token);
  const needed = new Set(swaps.map((swap) => String(swap.tx_hash || "").toLowerCase()).filter((hash) => /^0x[a-f0-9]{64}$/.test(hash)));
  const tracker = {
    parts: pairs.map((pair) => ({ done: 0, total: Math.max(1, Math.ceil(pair.txns / 100)) })),
    extraDone: 0,
    extraTotal: 2,
  };
  buyerProgress.set(token, { percent: 0, label: "Fetching pool trades" });
  publishProgress(token, tracker, "Fetching pool trades");
  const byTx = new Map();
  const makerCount = new Map();
  let supply = null;
  let chart = [];
  let complete = false;
  try {
    const supplyPromise = tokenSupply(token)
      .then((value) => {
        tracker.extraDone += 1;
        publishProgress(token, tracker, "Fetching token chart");
        return value;
      })
      .catch(() => {
        tracker.extraDone += 1;
        publishProgress(token, tracker, "Fetching token chart");
        return null;
      });
    const chartPromise = supplyPromise.then((value) =>
      tokenChart(saved, value)
        .then((rows) => {
          tracker.extraDone += 1;
          publishProgress(token, tracker, "Finishing");
          return rows;
        })
        .catch(() => {
          tracker.extraDone += 1;
          publishProgress(token, tracker, "Finishing");
          return [];
        }),
    );
    const lists = await mapLimited(pairs, 2, (pair, index) =>
      pairEvents(
        pair.address,
        (used, finished, label) => advancePair(token, tracker, index, used, finished, label || "Fetching pool trades"),
        needed,
      ).catch((error) => {
        console.error("real buyers", pair.address, error.message);
        advancePair(token, tracker, index, tracker.parts[index].total, true, "Fetching pool trades");
        return { events: [], complete: false };
      }),
    );
    complete = true;
    for (const result of lists) {
      if (!result?.complete) complete = false;
      for (const event of result?.events || []) {
        const id = String(event.id || "").toLowerCase();
        const type = String(event.type || "").toLowerCase();
        if (type === "buy" || type === "sell" || type === "add" || type === "remove") {
          const maker = String(event.maker || "").toLowerCase();
          if (/^0x[a-f0-9]{40}$/.test(maker)) makerCount.set(maker, (makerCount.get(maker) || 0) + 1);
        }
        const current = byTx.get(id);
        if (!current || ((type === "buy" || type === "sell") && current.type !== "buy" && current.type !== "sell")) byTx.set(id, event);
      }
    }
    supply = await supplyPromise;
    chart = await chartPromise;
  } catch (error) {
    console.error("real buyers", token, error.message);
  }
  const rows = swaps.map((swap) => {
    const hash = String(swap.tx_hash || "").toLowerCase();
    const event = byTx.get(hash);
    const side = String(swap.side || event?.type || "").toLowerCase();
    const type = side === "sell" ? "sell" : "buy";
    const maker = String(event?.maker || "").toLowerCase();
    const price = Number(event?.price) || Number(event?.previousData?.price);
    const mcap = supply && price > 0 ? price * supply : null;
    const amountWei = swap.amount_wei && swap.amount_wei !== "0" ? String(swap.amount_wei) : weiFromEth(event?.amountETH);
    const time = Number(event?.timestamp) || null;
    return {
      tx: hash,
      time,
      block: Number(swap.block_number) || 0,
      type,
      mcap,
      amountWei,
      amountUsd: eventUsd(event),
      count: /^0x[a-f0-9]{40}$/.test(maker) ? makerCount.get(maker) || 1 : null,
      maker: /^0x[a-f0-9]{40}$/.test(maker) ? maker : "",
    };
  });
  if (rows.some((row) => row.amountUsd == null && row.amountWei)) {
    const price = await ethUsd();
    if (price > 0) {
      for (const row of rows) {
        if (row.amountUsd == null && row.amountWei) row.amountUsd = (Number(row.amountWei) / 1e18) * price;
      }
    }
  }
  if (rows.some((row) => !row.time || !row.maker || row.mcap == null || row.count == null)) {
    await fillMissingTrades(rows, chart, [...byTx.values()], supply);
  }
  const value = { ready: ready && complete && rows.length > 0, complete, symbol: saved.symbol || "", name: saved.name || "", rows, chart };
  cache.set(token, { at: Date.now(), ready: value.ready, complete, value });
  buyerProgress.set(token, { percent: 100, label: "Ready" });
  return value;
}

export async function realBuyerTrades(address, options = {}) {
  const token = String(address || "").toLowerCase();
  const saved = getToken(token);
  if (!saved) return null;
  const cached = cache.get(token);
  const ttl = cached?.complete ? (cached.ready ? 60_000 : 15_000) : 10_000;
  if (!options.fresh && cached && Date.now() - cached.at < ttl) {
    buyerProgress.set(token, { percent: 100, label: "Ready" });
    return cached.value;
  }
  const current = buyerFlights.get(token);
  if (current) return current;
  const flight = loadRealBuyerTrades(token, saved).finally(() => {
    if (buyerFlights.get(token) === flight) buyerFlights.delete(token);
  });
  buyerFlights.set(token, flight);
  return flight;
}
