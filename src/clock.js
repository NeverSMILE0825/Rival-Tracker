const ETH_RPCS = ["https://ethereum.publicnode.com", "https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"];
const SOL_RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];

let clock = { unix: 0, at: 0 };
let started = false;
let pending = null;

function wallNow() {
  return Math.floor(Date.now() / 1000);
}

function shifted() {
  if (!clock.unix || !clock.at) return 0;
  return clock.unix + Math.floor((Date.now() - clock.at) / 1000);
}

export function detectNow() {
  return shifted() || wallNow();
}

async function readEth() {
  for (const url of ETH_RPCS) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] }),
        signal: AbortSignal.timeout(4000),
      });
      const payload = await response.json();
      const stamp = Number(BigInt(payload?.result?.timestamp || "0x0"));
      if (stamp > 0) return stamp;
    } catch {
      // The next endpoint may still have the chain clock.
    }
  }
  return 0;
}

async function readSol() {
  for (const url of SOL_RPCS) {
    try {
      const slotResponse = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "confirmed" }] }),
        signal: AbortSignal.timeout(4000),
      });
      const slot = Number((await slotResponse.json())?.result) || 0;
      if (!slot) continue;
      const timeResponse = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBlockTime", params: [slot] }),
        signal: AbortSignal.timeout(4000),
      });
      const stamp = Number((await timeResponse.json())?.result) || 0;
      if (stamp > 0) return stamp;
    } catch {
      // The next endpoint may still have the chain clock.
    }
  }
  return 0;
}

export function refreshDetectClock() {
  if (pending) return pending;
  pending = (async () => {
    const stamp = (await readEth()) || (await readSol());
    if (stamp > 0) clock = { unix: stamp, at: Date.now() };
    return detectNow();
  })().finally(() => {
    pending = null;
  });
  return pending;
}

export function startDetectClock() {
  if (started) return pending || Promise.resolve(detectNow());
  started = true;
  const first = refreshDetectClock();
  setInterval(() => {
    refreshDetectClock().catch(() => {});
  }, 4000).unref?.();
  return first;
}
