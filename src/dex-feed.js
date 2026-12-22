const cache = new Map();
const inflight = new Map();
let pauseUntil = 0;

export function noteDex429() {
  pauseUntil = Date.now() + 60000;
}

export function dexPaused() {
  return Date.now() < pauseUntil;
}

export async function fetchDex(url, timeout = 8000) {
  if (dexPaused()) throw new Error("Dexscreener HTTP 429");
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (response.status === 429) noteDex429();
  return response;
}

export async function readDexFeed(url, timeout = 8000) {
  if (dexPaused()) throw new Error("Dexscreener HTTP 429");
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < 8000) return hit.rows;
  if (inflight.has(url)) return inflight.get(url);
  const job = (async () => {
    const response = await fetchDex(url, timeout);
    if (response.status === 429) throw new Error("Dexscreener HTTP 429");
    if (!response.ok) throw new Error(`Dexscreener HTTP ${response.status}`);
    const payload = await response.json().catch(() => []);
    const rows = Array.isArray(payload) ? payload : [];
    cache.set(url, { at: Date.now(), rows });
    return rows;
  })().finally(() => inflight.delete(url));
  inflight.set(url, job);
  return job;
}
