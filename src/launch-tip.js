import { parentPort } from "node:worker_threads";
import { codeAt, liveGetBlock, liveHeadBlock, liveReceipts, mintedTokens, readTokenMeta } from "./chain.js";
import { claimEvent, getSettings, getToken, hasEvent, listCompetitors, listLaunchWatchers, recordFunding, saveSettings, setTokenLaunch, tokenExists, upsertToken } from "./db.js";
import { lookupLaunch } from "./launch.js";
import { watchNarrative } from "./narrative.js";
import { notifyLaunch } from "./telegram.js";
import { ethToWei, nowSec, sleep } from "./util.js";

const QUOTES = new Set([
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  "0xdac17f958d2ee523a2206206994597c13d831ec7",
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "0x6b175474e89094c44da98b954eedeac495271d0f",
]);
const launchWatchers = new Map();
const freshFunded = new Map();
let launchCursor = 0;
let launchWatchersAt = 0;
let launchTipLog = 0;

function confirmLaunch(address) {
  lookupLaunch(address)
    .then((launch) => {
      if (launch?.createdAt) setTokenLaunch(address, launch);
    })
    .catch((error) => console.error("launch confirm", error.message));
}

function rememberPaid(address) {
  if (parentPort) parentPort.postMessage({ type: "paid", address });
}

function refreshLaunchWatchers() {
  if (launchWatchers.size > 1 && Date.now() - launchWatchersAt < 20000) return;
  const next = new Map();
  for (const rival of listCompetitors()) {
    if (Number(rival.enabled) === 0) continue;
    const address = String(rival.address || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address)) continue;
    next.set(address, { rival: rival.label, competitorId: rival.id, deployer: address, kind: "rival" });
  }
  for (const row of listLaunchWatchers()) {
    const address = String(row.address || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address) || next.has(address)) continue;
    next.set(address, { rival: row.label, competitorId: row.competitor_id, deployer: address, kind: "deployer" });
  }
  for (const [address, row] of freshFunded) {
    if (!next.has(address)) next.set(address, row);
  }
  launchWatchers.clear();
  for (const [address, row] of next) launchWatchers.set(address, row);
  launchWatchersAt = Date.now();
}

function noteWatchedFunding(tx, watcher, blockNumber, timestamp) {
  const to = String(tx.to || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(to) || launchWatchers.has(to)) return;
  let value = 0n;
  try {
    value = BigInt(tx.value || "0x0");
  } catch {
    return;
  }
  const settings = getSettings();
  if (value < ethToWei(settings.minFundingEth || "0.01") || value > ethToWei(settings.maxFundingEth || "20")) return;
  const row = { rival: watcher.rival, competitorId: watcher.competitorId, deployer: to, kind: "deployer" };
  launchWatchers.set(to, row);
  freshFunded.set(to, row);
  if (freshFunded.size > 2000) {
    const oldest = freshFunded.keys().next().value;
    freshFunded.delete(oldest);
  }
  recordFunding({
    competitorId: watcher.competitorId,
    deployer: to,
    funder: watcher.deployer,
    txHash: String(tx.hash || "").toLowerCase(),
    blockNumber,
    timestamp,
    valueWei: value.toString(),
    kind: watcher.kind === "rival" ? "direct" : "forward",
  });
}

function publishChainLaunch({ address, meta, watcher, timestamp, blockNumber, hash }) {
  if (hasEvent("launch", address)) return;
  if (timestamp && nowSec() - timestamp > 15 * 60) return;
  if (!tokenExists(address)) {
    upsertToken({
      address,
      deployer: watcher.deployer,
      name: meta.name,
      symbol: meta.symbol,
      decimals: meta.decimals,
      createdAt: timestamp,
      createdTx: hash,
      createdBlock: blockNumber,
    });
    void watchNarrative({ name: meta.name, symbol: meta.symbol, createdAt: timestamp });
  } else {
    const stored = getToken(address);
    if (!stored?.created_block || Math.abs((Number(stored.created_at) || 0) - timestamp) > 30) {
      setTokenLaunch(address, { createdAt: timestamp, createdBlock: blockNumber, createdTx: hash, confirmed: false });
    }
  }
  if (!claimEvent({
    kind: "launch",
    competitorId: watcher.competitorId,
    address,
    message: `${meta.symbol} launched · ${watcher.rival}`,
  })) return;
  rememberPaid(address);
  void notifyLaunch({
    fast: true,
    symbol: meta.symbol,
    name: meta.name,
    address,
    deployer: watcher.deployer,
    rival: watcher.rival,
    launchedAt: timestamp,
    detectedAt: nowSec(),
  });
  void confirmLaunch(address);
  console.error("launch tip", meta.symbol, address, `block ${blockNumber}`);
}

function launchCandidate(tx) {
  if (!tx.to) return true;
  const input = String(tx.input || "0x").toLowerCase();
  if (input === "0x" || input === "0x0") return false;
  if (input.startsWith("0xa9059cbb") || input.startsWith("0x095ea7b3") || input.startsWith("0x23b872dd")) return false;
  if (QUOTES.has(String(tx.to).toLowerCase())) return false;
  return input.length >= 200;
}

async function inspectLaunchCandidates(jobs) {
  for (let index = 0; index < jobs.length; index += 25) {
    const slice = jobs.slice(index, index + 25);
    let receipts = new Map();
    try {
      receipts = await liveReceipts(slice.map((job) => job.hash));
    } catch (error) {
      await sleep(300);
      try {
        receipts = await liveReceipts(slice.map((job) => job.hash));
      } catch (retryError) {
        console.error("launch receipts", retryError.message || error.message);
        throw retryError;
      }
    }
    const checks = [];
    for (const job of slice) {
      const receipt = receipts.get(job.hash);
      if (!receipt || (receipt.status && BigInt(receipt.status) === 0n)) continue;
      const candidates = new Set(mintedTokens(receipt));
      if (receipt.contractAddress) candidates.add(String(receipt.contractAddress).toLowerCase());
      for (const address of candidates) {
        if (!/^0x[a-f0-9]{40}$/.test(address) || QUOTES.has(address) || hasEvent("launch", address)) continue;
        checks.push({ address, job });
      }
    }
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, checks.length) }, async () => {
      while (cursor < checks.length) {
        const check = checks[cursor];
        cursor += 1;
        try {
          let prior = "0x";
          try {
            prior = await codeAt(check.address, check.job.blockNumber - 1);
          } catch (error) {
            console.error("launch code", error.message);
            continue;
          }
          if (prior && prior !== "0x") continue;
          const meta = await readTokenMeta(check.address);
          if (!meta) continue;
          publishChainLaunch({
            address: check.address,
            meta,
            watcher: check.job.watcher,
            timestamp: check.job.timestamp,
            blockNumber: check.job.blockNumber,
            hash: check.job.hash,
          });
        } catch (error) {
          console.error("launch tip", check.address, error.message);
        }
      }
    }));
  }
}

async function pollLaunchBlocks() {
  const head = await liveHeadBlock();
  if (!head) return false;
  if (!launchCursor) {
    const saved = Number(getSettings().launchSeenBlock) || 0;
    launchCursor = saved > 0 && saved < head && head - saved <= 8 ? saved : Math.max(0, head - 4);
  }
  if (head - launchCursor > 8) {
    launchCursor = head - 4;
    saveSettings({ launchSeenBlock: String(launchCursor) });
  }
  if (!launchWatchers.size || head - launchCursor <= 2) refreshLaunchWatchers();
  if (launchCursor >= head) return false;
  const end = Math.min(head, launchCursor + (head - launchCursor > 2 ? 4 : 2));
  const numbers = [];
  for (let blockNumber = launchCursor + 1; blockNumber <= end; blockNumber += 1) numbers.push(blockNumber);
  const loaded = await Promise.all(numbers.map(async (blockNumber) => ({
    blockNumber,
    block: await liveGetBlock(blockNumber).catch(() => null),
  })));
  for (const item of loaded) {
    const { blockNumber, block } = item;
    if (!block?.transactions) return false;
    const timestamp = Number(BigInt(block.timestamp || "0x0"));
    for (const tx of block.transactions) {
      const from = String(tx.from || "").toLowerCase();
      const watcher = launchWatchers.get(from);
      if (watcher) noteWatchedFunding(tx, watcher, blockNumber, timestamp);
    }
    const jobs = [];
    for (const tx of block.transactions) {
      const from = String(tx.from || "").toLowerCase();
      const watcher = launchWatchers.get(from);
      if (!watcher || !launchCandidate(tx)) continue;
      const hash = String(tx.hash || "").toLowerCase();
      if (hash) jobs.push({ hash, watcher, blockNumber, timestamp });
    }
    if (jobs.length) await inspectLaunchCandidates(jobs);
    launchCursor = blockNumber;
    saveSettings({ launchSeenBlock: String(blockNumber) });
  }
  if (Date.now() - launchTipLog > 20000) {
    launchTipLog = Date.now();
    console.error(`launch tip at block ${launchCursor.toLocaleString()} watching ${launchWatchers.size.toLocaleString()} wallets`);
  }
  return end < head;
}

function runLaunchTip() {
  console.log("Launch detection reads each new block on its own, ahead of the history scan");
  const loop = async () => {
    while (true) {
      if (getSettings().fastMode !== "1") {
        await sleep(1000);
        continue;
      }
      let more = false;
      try {
        more = await pollLaunchBlocks();
      } catch (error) {
        console.error("launch tip", error.message);
      }
      await sleep(more ? 100 : 400);
    }
  };
  loop();
}

if (parentPort) runLaunchTip();
