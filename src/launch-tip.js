import { parentPort } from "node:worker_threads";
import { codeAt, internalTransfers, liveGetBlock, liveHeadBlock, liveReceipts, mintedTokens, readTokenMeta } from "./chain.js";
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
let tipBlock = 0;
let auditSeeded = false;
let gapMissBlock = 0;
let gapMisses = 0;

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
  const fresh = !timestamp || nowSec() - timestamp <= 15 * 60;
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
  void confirmLaunch(address);
  if (!fresh) {
    console.error("launch tip saved quiet", meta.symbol, address, `block ${blockNumber}`);
    return;
  }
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
  console.error("launch tip", meta.symbol, address, `block ${blockNumber}`);
}

function launchCandidate(tx) {
  if (!tx.to) return true;
  const input = String(tx.input || "0x").toLowerCase();
  if (input === "0x" || input === "0x0") return false;
  if (input.startsWith("0xa9059cbb") || input.startsWith("0x095ea7b3") || input.startsWith("0x23b872dd")) return false;
  if (QUOTES.has(String(tx.to).toLowerCase())) return false;
  return true;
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
            throw error;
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
          throw error;
        }
      }
    }));
  }
}

function needsInternalTrace(tx) {
  if (!tx.to) return true;
  const input = String(tx.input || "0x").toLowerCase();
  if (input === "0x" || input === "0x0") return false;
  if (input.startsWith("0x60806040") || input.startsWith("0x60e06040")) return true;
  let value = 0n;
  try {
    value = BigInt(tx.value || "0x0");
  } catch {
    return false;
  }
  const settings = getSettings();
  return value >= ethToWei(settings.minFundingEth || "0.01") && value <= ethToWei(settings.maxFundingEth || "20");
}

function rememberDeployer(watcher, deployer) {
  const row = { rival: watcher.rival, competitorId: watcher.competitorId, deployer, kind: "deployer" };
  launchWatchers.set(deployer, row);
  freshFunded.set(deployer, row);
  if (freshFunded.size > 2000) freshFunded.delete(freshFunded.keys().next().value);
}

async function noteInternalFunding(tx, watcher, blockNumber, timestamp) {
  if (watcher.kind !== "rival" || !needsInternalTrace(tx)) return;
  let rows = null;
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      rows = await internalTransfers(tx.hash);
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!rows) {
    console.error("launch internal", String(tx.hash || "").slice(0, 10), lastError?.message || "failed");
    return;
  }
  const settings = getSettings();
  const min = ethToWei(settings.minFundingEth || "0.01");
  const max = ethToWei(settings.maxFundingEth || "20");
  for (const item of rows) {
    if (!item.success || item.error) continue;
    if (item.type && item.type !== "call") continue;
    const to = item.to?.hash?.toLowerCase();
    const from = item.from?.hash?.toLowerCase();
    if (!to || !from || to === watcher.deployer) continue;
    let value = 0n;
    try {
      value = BigInt(item.value || "0");
    } catch {
      continue;
    }
    if (value < min || value > max) continue;
    rememberDeployer(watcher, to);
    recordFunding({
      competitorId: watcher.competitorId,
      deployer: to,
      funder: from,
      txHash: String(tx.hash || "").toLowerCase(),
      blockNumber,
      timestamp,
      valueWei: value.toString(),
      kind: "internal",
    });
  }
}

async function absorbBlock(blockNumber, block) {
  if (!block?.transactions) throw new Error(`block ${blockNumber} unavailable`);
  const timestamp = Number(BigInt(block.timestamp || "0x0"));
  const traced = [];
  for (const tx of block.transactions) {
    const from = String(tx.from || "").toLowerCase();
    const watcher = launchWatchers.get(from);
    if (!watcher) continue;
    noteWatchedFunding(tx, watcher, blockNumber, timestamp);
    if (watcher.kind === "rival" && needsInternalTrace(tx)) traced.push({ tx, watcher });
  }
  for (let index = 0; index < traced.length; index += 4) {
    await Promise.all(traced.slice(index, index + 4).map(({ tx, watcher }) => noteInternalFunding(tx, watcher, blockNumber, timestamp)));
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
}

function parkGap(fromBlock, toBlock) {
  if (!(toBlock > fromBlock)) return;
  const settings = getSettings();
  const currentFrom = Number(settings.launchGapFrom) || 0;
  const currentTo = Number(settings.launchGapTo) || 0;
  const open = currentFrom > 0 && currentFrom < currentTo;
  const gapFrom = open ? Math.min(currentFrom, fromBlock) : fromBlock;
  const gapTo = Math.max(currentTo, toBlock);
  if (gapFrom >= gapTo || (gapFrom === currentFrom && gapTo === currentTo)) return;
  saveSettings({ launchGapFrom: String(gapFrom), launchGapTo: String(gapTo) });
  console.error(`launch gap ${gapFrom.toLocaleString()} through ${gapTo.toLocaleString()}`);
}

function seedAudit() {
  if (auditSeeded) return;
  auditSeeded = true;
  const settings = getSettings();
  if (Number(settings.launchAuditedBlock) > 0) return;
  const saved = Number(settings.launchSeenBlock) || 0;
  if (!saved) {
    saveSettings({ launchAuditedBlock: "1" });
    return;
  }
  const cursors = listCompetitors()
    .filter((row) => Number(row.enabled) !== 0)
    .map((row) => Number(row.cursor_block) || 0)
    .filter((block) => block > 0);
  const history = cursors.length ? Math.min(...cursors) : 0;
  if (history && saved - history > 8) parkGap(history, saved);
  saveSettings({ launchAuditedBlock: String(saved) });
}

async function processSpan(numbers) {
  if (!numbers.length) return 0;
  const loaded = await Promise.all(numbers.map(async (blockNumber) => ({
    blockNumber,
    block: await liveGetBlock(blockNumber),
  })));
  let done = 0;
  for (const item of loaded) {
    await absorbBlock(item.blockNumber, item.block);
    done = item.blockNumber;
  }
  return done;
}

async function advanceTip(head) {
  if (!tipBlock) {
    const saved = Number(getSettings().launchSeenBlock) || 0;
    if (saved > 0 && head - saved > 4) parkGap(saved, head - 2);
    tipBlock = saved > 0 && head - saved <= 4 ? saved : Math.max(0, head - 2);
  } else if (head - tipBlock > 4) {
    parkGap(tipBlock, head - 2);
    tipBlock = head - 2;
  }
  if (tipBlock >= head) return false;
  const numbers = [];
  for (let blockNumber = tipBlock + 1; blockNumber <= Math.min(head, tipBlock + 2); blockNumber += 1) numbers.push(blockNumber);
  const done = await processSpan(numbers);
  if (!done) return false;
  tipBlock = done;
  launchCursor = done;
  saveSettings({ launchSeenBlock: String(done) });
  return done < head;
}

async function advanceGap() {
  const settings = getSettings();
  const gapFrom = Number(settings.launchGapFrom) || 0;
  const gapTo = Number(settings.launchGapTo) || 0;
  if (!gapFrom || !gapTo || gapFrom >= gapTo) return false;
  const numbers = [];
  for (let blockNumber = gapFrom + 1; blockNumber <= Math.min(gapTo, gapFrom + 4); blockNumber += 1) numbers.push(blockNumber);
  let done = gapFrom;
  for (const blockNumber of numbers) {
    try {
      const block = await liveGetBlock(blockNumber);
      await absorbBlock(blockNumber, block);
      gapMissBlock = 0;
      gapMisses = 0;
    } catch (error) {
      if (gapMissBlock !== blockNumber) {
        gapMissBlock = blockNumber;
        gapMisses = 0;
      }
      gapMisses += 1;
      console.error("launch gap", blockNumber, error.message);
      if (gapMisses < 5) throw error;
      console.error("launch gap skipped block", blockNumber);
      gapMisses = 0;
    }
    done = blockNumber;
    saveSettings({ launchGapFrom: String(done) });
  }
  if (done >= gapTo) {
    saveSettings({ launchGapFrom: "0", launchGapTo: "0" });
    console.error(`launch gap closed at ${done.toLocaleString()}`);
    return false;
  }
  return true;
}

async function pollLaunchBlocks() {
  const head = await liveHeadBlock();
  if (!head) return false;
  seedAudit();
  if (!launchWatchers.size || head - tipBlock <= 2) refreshLaunchWatchers();
  const moreTip = await advanceTip(head);
  const moreGap = await advanceGap();
  if (Date.now() - launchTipLog > 20000) {
    launchTipLog = Date.now();
    const settings = getSettings();
    const gapFrom = Number(settings.launchGapFrom) || 0;
    const gapTo = Number(settings.launchGapTo) || 0;
    const gapText = gapFrom && gapFrom < gapTo ? `, filling ${gapFrom.toLocaleString()} of ${gapTo.toLocaleString()}` : "";
    console.error(`launch tip at block ${tipBlock.toLocaleString()} watching ${launchWatchers.size.toLocaleString()} wallets${gapText}`);
  }
  return moreTip || moreGap;
}

function runLaunchTip() {
  console.log("Launch detection reads each new block on its own, and fills any blocks it fell behind");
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
