import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listPendingGmgnAlerts, listTokensForAth, listTokensForGmgn, markGmgnAlerted, releaseGmgnAlert, saveTokenAth, saveTokenGmgn } from "./db.js";
import { notifyGmgn } from "./telegram.js";
import { detectNow } from "./clock.js";
import { nowSec, sleep } from "./util.js";

const port = 9334;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profile = path.join(root, "data", "gmgn-chrome");
const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const BLOCKED_TYPES = new Set(["Script", "Stylesheet", "Image", "Media", "Font", "TextTrack", "Manifest", "Prefetch", "WebSocket", "EventSource", "SignedExchange"]);
const QUIET_PAGE = "https://gmgn.ai/?chain=sol";

let pageSocket = null;
let launchTask = null;
let commandId = 1;
let started = false;
let gmgnStarted = false;

const pageJobs = [];
let pageBusy = false;

function enqueue(task, priority = 0) {
  return new Promise((resolve, reject) => {
    pageJobs.push({ task, priority, resolve, reject });
    pumpPage();
  });
}

function pumpPage() {
  if (pageBusy) return;
  pageJobs.sort((a, b) => b.priority - a.priority);
  const job = pageJobs.shift();
  if (!job) return;
  pageBusy = true;
  Promise.resolve()
    .then(job.task)
    .then(job.resolve, job.reject)
    .finally(() => {
      pageBusy = false;
      pumpPage();
    });
}

function dropSocket(ws) {
  try {
    ws.close();
  } catch {
    // The page socket is already gone.
  }
  if (pageSocket === ws) pageSocket = null;
}

function send(ws, method, params = {}, timeout = 20000) {
  const id = commandId++;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      dropSocket(ws);
      reject(new Error("GMGN browser timed out"));
    }, timeout);
    const onMessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      if (message.error) reject(new Error(message.error.message || "GMGN browser failed"));
      else resolve(message);
    };
    ws.addEventListener("message", onMessage);
  });
}

async function debuggerTargets() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("GMGN browser list failed");
  return response.json();
}

function profileChromeRunning() {
  const needle = profile.replaceAll("'", "''");
  const command = `$hit = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" | Where-Object { $_.CommandLine -like '*${needle}*' -and $_.CommandLine -notlike '*--type=*' }; if ($hit) { exit 0 } else { exit 1 }`;
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-Command", command], { timeout: 15000, windowsHide: true }, (error) => resolve(!error));
  });
}

function rememberOneTab() {
  const prefsPath = path.join(profile, "Default", "Preferences");
  try {
    const prefs = JSON.parse(readFileSync(prefsPath, "utf8"));
    prefs.session = { ...(prefs.session || {}), restore_on_startup: 5, startup_urls: ["about:blank"] };
    prefs.profile = { ...(prefs.profile || {}), exit_type: "Normal" };
    writeFileSync(prefsPath, JSON.stringify(prefs));
  } catch {
    // A missing profile still starts from the launch address.
  }
  rmSync(path.join(profile, "Default", "Sessions"), { recursive: true, force: true });
}

function launchChrome() {
  mkdirSync(profile, { recursive: true });
  rememberOneTab();
  const child = spawn(
    chromePath,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-session-crashed-bubble",
      "--hide-crash-restore-bubble",
      "--disable-blink-features=AutomationControlled",
      "--disable-extensions",
      "--disable-component-extensions-with-background-pages",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-translate",
      "--disable-default-apps",
      "--disable-domain-reliability",
      "--disable-breakpad",
      "--mute-audio",
      "--no-pings",
      "--disable-gpu",
      "--disable-software-rasterizer",
      "--disable-gpu-compositing",
      "--disable-3d-apis",
      "--disable-accelerated-2d-canvas",
      "--disable-dev-shm-usage",
      "--disable-site-isolation-trials",
      "--renderer-process-limit=1",
      "--js-flags=--max-old-space-size=64",
      "--blink-settings=imagesEnabled=false",
      "--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints,AudioServiceOutOfProcess,SpareRendererForSitePerProcess,IsolateOrigins,site-per-process,ServiceWorker",
      "--window-position=-2400,-2400",
      "--window-size=480,320",
      "about:blank",
    ],
    { stdio: "ignore", detached: true },
  );
  child.unref();
}

async function debuggerUp() {
  try {
    await debuggerTargets();
    return true;
  } catch {
    return false;
  }
}

function launchOnce() {
  if (!launchTask) {
    launchTask = (async () => {
      if (await debuggerUp() || await profileChromeRunning()) return;
      launchChrome();
      for (let attempt = 0; attempt < 25; attempt += 1) {
        if (await debuggerUp()) return;
        await sleep(200);
      }
    })().finally(() => {
      launchTask = null;
    });
  }
  return launchTask;
}

async function closeExtraPages(targets) {
  const pages = (targets || []).filter((target) => target.type === "page" && target.id);
  const keep = pages.find((target) => String(target.url || "").includes("gmgn.ai")) || pages[0];
  if (!keep || pages.length < 2) return;
  const extra = pages.filter((target) => target.id !== keep.id);
  for (let index = 0; index < extra.length; index += 8) {
    await Promise.all(extra.slice(index, index + 8).map((target) => (
      fetch(`http://127.0.0.1:${port}/json/close/${target.id}`, { signal: AbortSignal.timeout(2000) }).catch(() => {})
    )));
  }
}

function armQuiet(ws) {
  if (ws.quietArmed) return;
  ws.quietArmed = true;
  ws.addEventListener("message", (event) => {
    let body;
    try {
      body = JSON.parse(event.data);
    } catch {
      return;
    }
    if (body.method !== "Fetch.requestPaused") return;
    const fail = BLOCKED_TYPES.has(body.params?.resourceType);
    const params = fail
      ? { requestId: body.params.requestId, errorReason: "BlockedByClient" }
      : { requestId: body.params.requestId };
    try {
      ws.send(JSON.stringify({ id: commandId++, method: fail ? "Fetch.failRequest" : "Fetch.continueRequest", params }));
    } catch {
      // The page socket is already gone.
    }
  });
}

async function closeWorkers() {
  const targets = await debuggerTargets().catch(() => []);
  const workers = targets.filter((target) => target.id && /worker/.test(target.type || ""));
  for (let index = 0; index < workers.length; index += 8) {
    await Promise.all(workers.slice(index, index + 8).map((target) => (
      fetch(`http://127.0.0.1:${port}/json/close/${target.id}`, { signal: AbortSignal.timeout(2000) }).catch(() => {})
    )));
  }
}

async function quietPage(ws, pageUrl) {
  armQuiet(ws);
  await send(ws, "Page.addScriptToEvaluateOnNewDocument", { source: "window.stop();" }).catch(() => {});
  await send(ws, "Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }).catch(() => {});
  const title = await send(ws, "Runtime.evaluate", { expression: "document.title", returnByValue: true }, 4000).catch(() => null);
  if (String(pageUrl || "").includes("gmgn.ai") && String(title?.result?.result?.value || "") === "gmgn") return;
  let scripts = 0;
  if (String(pageUrl || "").includes("gmgn.ai")) {
    const message = await send(ws, "Runtime.evaluate", { expression: "document.scripts.length", returnByValue: true }, 5000).catch(() => null);
    scripts = Number(message?.result?.result?.value) || 0;
  }
  if (!String(pageUrl || "").includes("gmgn.ai") || scripts > 0) {
    await send(ws, "Page.navigate", { url: QUIET_PAGE });
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await sleep(200);
      const message = await send(ws, "Runtime.evaluate", { expression: "location.href", returnByValue: true }, 3000).catch(() => null);
      if (String(message?.result?.result?.value || "").includes("gmgn.ai")) break;
    }
    const tree = await send(ws, "Page.getFrameTree").catch(() => null);
    const frameId = tree?.result?.frameTree?.frame?.id;
    if (frameId) await send(ws, "Page.setDocumentContent", { frameId, html: "<!doctype html><title>gmgn</title>" }).catch(() => {});
    await closeWorkers();
  }
}

async function ensureChrome() {
  try {
    const targets = await debuggerTargets();
    if (targets.filter((target) => target.type === "page").length > 1) {
      await closeExtraPages(targets);
      return debuggerTargets();
    }
    return targets;
  } catch {
    if (await profileChromeRunning()) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await sleep(500);
        try {
          const targets = await debuggerTargets();
          await closeExtraPages(targets);
          return debuggerTargets();
        } catch {
          // The open browser is busy. Another launch would only add a tab.
        }
      }
      throw new Error("GMGN browser is open but not answering");
    }
    await launchOnce();
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(400);
    try {
      const targets = await debuggerTargets();
      await closeExtraPages(targets);
      return debuggerTargets();
    } catch {
      // Chrome is still starting.
    }
  }
  throw new Error("GMGN browser did not start");
}

async function ensureSocket() {
  if (pageSocket && pageSocket.readyState === WebSocket.OPEN) return pageSocket;
  pageSocket = null;
  const targets = await ensureChrome();
  const pages = targets.filter((target) => target.type === "page" && target.webSocketDebuggerUrl);
  const page = pages.find((target) => String(target.url || "").includes("gmgn.ai")) || pages[0];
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
  await quietPage(ws, page.url);
  return ws;
}

async function fetchAth(addresses) {
  return enqueue(() => readAth(addresses));
}

async function readAth(addresses) {
  const ws = await ensureSocket();
  const message = await send(ws, "Runtime.evaluate", {
    expression: `(async () => {
      const response = await fetch("/mrwapi/v1/multi_token_info", {
        method: "POST",
        credentials: "include",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ chain: "eth", addresses: ${JSON.stringify(addresses)} }),
        signal: AbortSignal.timeout(8000)
      });
      const text = await response.text();
      if (!response.ok) return { status: response.status, head: text.slice(0, 140) };
      const json = JSON.parse(text);
      const rows = Array.isArray(json.data) ? json.data : [];
      return {
        status: 200,
        rows: rows.map((row) => {
          const price = Number(row.ath_price);
          const supply = Number(row.total_supply);
          return {
            address: String(row.address || "").toLowerCase(),
            ath: price > 0 && supply > 0 ? price * supply : null
          };
        })
      };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const value = message.result?.result?.value;
  if (!value || value.status !== 200) throw new Error(value?.head || "GMGN ATH did not respond");
  return value.rows.filter((row) => /^0x[a-f0-9]{40}$/.test(row.address));
}

export async function fetchNewEthPairs() {
  return enqueue(() => readNewEthPairs(), 2);
}

export async function fetchLaunchAndCaps(ethAddresses, solAddresses) {
  const eth = [...new Set((ethAddresses || []).map((address) => String(address || "").toLowerCase()))].filter((address) => /^0x[a-f0-9]{40}$/.test(address)).slice(0, 60);
  const sol = [...new Set((solAddresses || []).map((address) => String(address || "").trim()))].filter((address) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)).slice(0, 60);
  return enqueue(() => readLaunchAndCaps(eth, sol), 2);
}

async function readLaunchAndCaps(ethAddresses, solAddresses) {
  const ws = await ensureSocket();
  const message = await send(ws, "Runtime.evaluate", {
    expression: `(async () => {
      const chunks = (list, size) => {
        const out = [];
        for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
        return out;
      };
      const readCaps = async (chain, addresses) => {
        if (!addresses.length) return [];
        const response = await fetch("/api/v1/mutil_window_token_info", {
          method: "POST",
          credentials: "include",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ chain, addresses }),
          signal: AbortSignal.timeout(8000)
        });
        const text = await response.text();
        if (!response.ok) return [];
        const json = JSON.parse(text);
        if (json && json.code && json.code !== 0) return [];
        const rows = Array.isArray(json.data) ? json.data : [];
        return rows.map((row) => {
          const price = Number(row.price?.price ?? row.price) || 0;
          const supply = Number(row.circulating_supply) || Number(row.total_supply) || 0;
          return {
            address: String(row.address || ""),
            marketCap: Number(row.market_cap || row.marketCap) || (price > 0 && supply > 0 ? price * supply : 0)
          };
        });
      };
      const pairResponse = await fetch("/defi/quotation/v1/pairs/eth/new_pairs/1h?limit=100&orderby=open_timestamp&direction=desc", {
        credentials: "include",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8000)
      });
      const pairText = await pairResponse.text();
      if (!pairResponse.ok) return { status: pairResponse.status, head: pairText.slice(0, 160) };
      const pairJson = JSON.parse(pairText);
      const rawPairs = Array.isArray(pairJson?.data?.pairs) ? pairJson.data.pairs : [];
      const capGroups = await Promise.all([
        ...chunks(${JSON.stringify(ethAddresses)}, 10).map((group) => readCaps("eth", group)),
        ...chunks(${JSON.stringify(solAddresses)}, 10).map((group) => readCaps("sol", group))
      ]);
      return {
        status: 200,
        pairs: rawPairs.map((pair) => {
          const info = pair.base_token_info || {};
          return {
            pair: String(pair.address || "").toLowerCase(),
            token: String(pair.base_address || info.address || "").toLowerCase(),
            quote: String(pair.quote_address || "").toLowerCase(),
            exchange: String(pair.exchange || ""),
            launchpad: String(pair.launchpad_platform || ""),
            openAt: Number(pair.open_timestamp) || 0,
            createdAt: Number(info.creation_timestamp) || Number(pair.open_timestamp) || 0,
            name: String(info.name || ""),
            symbol: String(info.symbol || ""),
            creator: String(info.creator || "").toLowerCase(),
            fundFrom: String(info.fund_from_address || "").toLowerCase(),
            price: Number(info.price) || null,
            liquidity: Number(info.liquidity) || null,
            marketCap: Number(info.market_cap) || null,
            volume: Number(info.volume) || null,
            change: Number(info.price_change_percent24h) || null,
            swaps: Number(info.swaps) || null,
            logo: String(info.logo || "")
          };
        }),
        caps: capGroups.flat(),
        sample: capGroups.flat()[0] || null
      };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  }, 16000);
  const thrown = message.result?.exceptionDetails?.exception?.description || message.result?.exceptionDetails?.text;
  if (thrown) throw new Error(String(thrown).split("\n")[0]);
  const value = message.result?.result?.value;
  if (!value || value.status !== 200) throw new Error(value?.head || "GMGN launch watch did not respond");
  return {
    pairs: (value.pairs || []).filter((row) => /^0x[a-f0-9]{40}$/.test(row.token)),
    caps: Array.isArray(value.caps) ? value.caps : [],
  };
}

export async function fetchTokenCaps(addresses) {
  const list = [...new Set((addresses || []).map((address) => String(address || "").toLowerCase()))].filter((address) => /^0x[a-f0-9]{40}$/.test(address));
  if (!list.length) return [];
  return enqueue(() => readTokenCaps(list), 1);
}

async function readTokenCaps(addresses) {
  const ws = await ensureSocket();
  const message = await send(ws, "Runtime.evaluate", {
    expression: `(async () => {
      const response = await fetch("/api/v1/mutil_window_token_info", {
        method: "POST",
        credentials: "include",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ chain: "eth", addresses: ${JSON.stringify(addresses)} }),
        signal: AbortSignal.timeout(8000)
      });
      const text = await response.text();
      if (!response.ok) return { status: response.status, head: text.slice(0, 140) };
      const json = JSON.parse(text);
      if (json && json.code && json.code !== 0) return { status: 400, head: text.slice(0, 140) };
      const rows = Array.isArray(json.data) ? json.data : [];
      return {
        status: 200,
        rows: rows.map((row) => {
          const price = Number(row.price?.price ?? row.price) || 0;
          const supply = Number(row.circulating_supply) || Number(row.total_supply) || 0;
          return {
            address: String(row.address || "").toLowerCase(),
            marketCap: Number(row.market_cap || row.marketCap) || (price > 0 && supply > 0 ? price * supply : 0),
            liquidity: Number(row.liquidity) || 0,
            price
          };
        })
      };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  }, 12000);
  const thrown = message.result?.exceptionDetails?.exception?.description || message.result?.exceptionDetails?.text;
  if (thrown) throw new Error(String(thrown).split("\n")[0]);
  const value = message.result?.result?.value;
  if (!value || value.status !== 200) throw new Error(value?.head || "GMGN market caps did not respond");
  return value.rows.filter((row) => /^0x[a-f0-9]{40}$/.test(row.address));
}

export function evaluateGmgn(expression, timeout = 12000) {
  return enqueue(() => runEvaluate(expression, timeout), 1);
}

async function runEvaluate(expression, timeout) {
  const ws = await ensureSocket();
  const message = await send(ws, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, timeout);
  const thrown = message.result?.exceptionDetails?.exception?.description || message.result?.exceptionDetails?.text;
  if (thrown) throw new Error(String(thrown).split("\n")[0]);
  return message.result?.result?.value;
}

async function readNewEthPairs() {
  const ws = await ensureSocket();
  const message = await send(ws, "Runtime.evaluate", {
    expression: `(async () => {
      const readWindow = async (windowName) => {
        const response = await fetch("/defi/quotation/v1/pairs/eth/new_pairs/" + windowName + "?limit=100&orderby=open_timestamp&direction=desc", {
          credentials: "include",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(8000)
        });
        const text = await response.text();
        if (!response.ok) return { status: response.status, head: text.slice(0, 160), pairs: [] };
        const json = JSON.parse(text);
        return { status: 200, pairs: Array.isArray(json?.data?.pairs) ? json.data.pairs : [] };
      };
      const hour = await readWindow("1h");
      if (hour.status !== 200) return { status: hour.status, head: hour.head };
      const recent = hour.pairs.length >= 100 ? await readWindow("5m") : { status: 200, pairs: [] };
      const seenPairs = new Set();
      const pairs = [];
      for (const pair of [...(recent.pairs || []), ...hour.pairs]) {
        const key = String(pair.address || pair.base_address || "");
        if (!key || seenPairs.has(key)) continue;
        seenPairs.add(key);
        pairs.push(pair);
      }
      return {
        status: 200,
        pairs: pairs.map((pair) => {
          const info = pair.base_token_info || {};
          return {
            pair: String(pair.address || "").toLowerCase(),
            token: String(pair.base_address || info.address || "").toLowerCase(),
            quote: String(pair.quote_address || "").toLowerCase(),
            exchange: String(pair.exchange || ""),
            launchpad: String(pair.launchpad_platform || ""),
            openAt: Number(pair.open_timestamp) || 0,
            createdAt: Number(info.creation_timestamp) || Number(pair.open_timestamp) || 0,
            name: String(info.name || ""),
            symbol: String(info.symbol || ""),
            creator: String(info.creator || "").toLowerCase(),
            fundFrom: String(info.fund_from_address || "").toLowerCase(),
            price: Number(info.price) || null,
            liquidity: Number(info.liquidity) || null,
            marketCap: Number(info.market_cap) || null,
            volume: Number(info.volume) || null,
            change: Number(info.price_change_percent24h) || null,
            swaps: Number(info.swaps) || null,
            logo: String(info.logo || "")
          };
        })
      };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  }, 12000);
  const thrown = message.result?.exceptionDetails?.exception?.description || message.result?.exceptionDetails?.text;
  if (thrown) throw new Error(String(thrown).split("\n")[0]);
  const value = message.result?.result?.value;
  if (!value || value.status !== 200) throw new Error(value?.head || "GMGN new pairs did not respond");
  return value.pairs.filter((row) => /^0x[a-f0-9]{40}$/.test(row.token));
}

export async function tokenCreation(address) {
  const token = String(address || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(token)) return null;
  return enqueue(() => readCreation(token));
}

async function readCreation(token) {
  const ws = await ensureSocket();
  const message = await send(ws, "Runtime.evaluate", {
    expression: `(async () => {
      const response = await fetch("/mrwapi/v1/multi_token_info", {
        method: "POST",
        credentials: "include",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ chain: "eth", addresses: ${JSON.stringify([token])} })
      });
      if (!response.ok) return null;
      const json = await response.json();
      const row = (Array.isArray(json.data) ? json.data : []).find((item) => String(item.address || "").toLowerCase() === ${JSON.stringify(token)}) || {};
      const createdAt = Number(row.creation_timestamp) || 0;
      return createdAt > 0 ? createdAt : 0;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  }, 8000);
  const createdAt = Number(message.result?.result?.value) || 0;
  return createdAt > 0 ? { createdAt } : null;
}

const LAUNCHPADS = {
  stockereum: "Stockereum",
  trench: "Trench",
  flap: "Flap",
  fourmeme: "Four.meme",
  pump: "Pump",
  pumpfun: "Pump.fun",
  clanker: "Clanker",
  virtuals: "Virtuals",
  ethervista: "EtherVista",
  uniswap_v2: "Uniswap V2",
  pool_uniswap_v2: "Uniswap V2",
  uniswap_v3: "Uniswap V3",
  pool_uniswap_v3: "Uniswap V3",
  uniswap_v4: "Uniswap V4",
  pool_uniswap_v4: "Uniswap V4",
};

const PRIVILEGES = {
  blacklist: "Owner can blacklist holders",
  anti_whale: "Buys can be size-limited",
  take_back_ownership: "Owner can reclaim ownership",
  proxy_calls: "The contract can make proxy calls",
  whitelist: "A whitelist can block wallets",
};

function venueName(value) {
  const key = String(value || "").toLowerCase();
  if (!key) return "";
  if (LAUNCHPADS[key]) return LAUNCHPADS[key];
  return key.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function gmgnStage(row) {
  const platform = row.platform || row.launchpad || "";
  const progress = Number(row.progress) || 0;
  const migrated = Number(row.migrated) || 0;
  const status = Number(row.status);
  if (migrated > 0 || status === 1 || status === 2) return "migrated";
  if (!platform) return "";
  if (progress >= 0.08) return "bonding";
  return "new";
}

function gmgnLaunchpad(row) {
  const names = [];
  const platform = venueName(row.platform || row.launchpad);
  const exchange = venueName(row.exchange);
  if (platform) names.push(platform);
  if (exchange && exchange !== platform) names.push(exchange);
  return names.join(" · ");
}

function gmgnSafety(security) {
  const open = Number(security?.open_source);
  const honeypot = security?.honeypot == null ? null : Number(security.honeypot);
  const renounced = security?.renounced == null ? null : Number(security.renounced);
  const tax = Math.max(Number(security?.high_tax) || 0, Number(security?.buy_tax) || 0, Number(security?.sell_tax) || 0);
  const privileges = Array.isArray(security?.privileges) ? security.privileges.map((item) => String(item)) : [];
  const highs = (Array.isArray(security?.vulnerabilities) ? security.vulnerabilities : []).filter(
    (item) => String(item?.level || "").toUpperCase() === "HIGH" && !item?.mitigated,
  );
  const reasons = [];
  if (honeypot === 1) reasons.push("Honeypot: sells can be blocked");
  if (tax >= 0.1) reasons.push(`Tax reaches ${Math.round(tax * 100)}%`);
  for (const privilege of privileges) {
    if (PRIVILEGES[privilege]) reasons.push(PRIVILEGES[privilege]);
  }
  for (const item of highs) {
    const title = String(item.title || "Risk");
    const detail = String(item.description || "").trim();
    reasons.push(detail ? `${title}: ${detail}` : title);
  }
  if (reasons.length || security?.is_show_alert) {
    const text = reasons.join("; ") || String(security?.audit || "GMGN flagged this contract");
    return { safety: "unsafe", reason: text.slice(0, 240) };
  }
  if (open === 1 && honeypot === 0 && renounced === 1) {
    const audit = String(security?.audit || "").trim();
    return { safety: "safe", reason: (audit || "Open source, ownership renounced, and sells are allowed.").slice(0, 240) };
  }
  const unknown = [];
  if (open !== 1) unknown.push("Source is not verified");
  if (honeypot == null || honeypot === -1) unknown.push("Honeypot check has no result");
  if (renounced === 0) unknown.push("Ownership is not renounced");
  else if (renounced !== 1) unknown.push("Ownership check has no result");
  return { safety: "unknown", reason: (unknown.join("; ") || "GMGN has not finished this contract check.").slice(0, 240) };
}

async function fetchGmgn(addresses) {
  return enqueue(() => readGmgn(addresses));
}

async function readGmgn(addresses) {
  const ws = await ensureSocket();
  const message = await send(ws, "Runtime.evaluate", {
    expression: `(async () => {
      const addresses = ${JSON.stringify(addresses)};
      const infoResponse = await fetch("/mrwapi/v1/multi_token_info", {
        method: "POST",
        credentials: "include",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ chain: "eth", addresses }),
        signal: AbortSignal.timeout(6000)
      });
      if (!infoResponse.ok) return { status: infoResponse.status, head: (await infoResponse.text()).slice(0, 140) };
      const infoJson = await infoResponse.json();
      const infoRows = new Map((Array.isArray(infoJson.data) ? infoJson.data : []).map((row) => [String(row.address || "").toLowerCase(), row]));
      const rows = await Promise.all(addresses.map(async (address) => {
        const info = infoRows.get(address) || {};
        let security = {};
        let exchange = "";
        try {
          const securityResponse = await fetch("/api/v1/token_security_evm/eth/" + address, { credentials: "include", headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) });
          const securityJson = await securityResponse.json();
          const data = securityJson.data || {};
          security = {
            open_source: data.open_source,
            honeypot: data.honeypot,
            renounced: data.renounced,
            buy_tax: data.buy_tax,
            sell_tax: data.sell_tax,
            high_tax: data.high_tax,
            is_show_alert: data.is_show_alert,
            privileges: data.privileges || [],
            audit: data.audit && data.audit.description || "",
            vulnerabilities: (data.audit && data.audit.vulnerabilities || []).slice(0, 6).map((item) => ({
              title: String(item.title || "").slice(0, 80),
              description: String(item.description || "").slice(0, 180),
              level: item.level,
              mitigated: item.mitigated
            }))
          };
        } catch {}
        try {
          const poolResponse = await fetch("/api/v1/token_pool_info_evm/eth/" + address, { credentials: "include", headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) });
          const poolJson = await poolResponse.json();
          exchange = poolJson.data && poolJson.data.exchange || "";
        } catch {}
        return {
          address,
          launchpad: info.launchpad || "",
          platform: info.launchpad_platform || "",
          progress: Number(info.launchpad_progress) || 0,
          status: Number(info.launchpad_status) || 0,
          migrated: Number(info.migrated_timestamp) || 0,
          exchange,
          security
        };
      }));
      return { status: 200, rows };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  }, 12000);
  const value = message.result?.result?.value;
  if (!value || value.status !== 200) throw new Error(value?.head || "GMGN token check did not respond");
  return value.rows;
}

async function deliverGmgnAlerts() {
  const now = detectNow();
  for (const row of listPendingGmgnAlerts()) {
    if (now - Number(row.detected_at) > 90) {
      markGmgnAlerted(row.id);
      continue;
    }
    if (!markGmgnAlerted(row.id)) continue;
    try {
      const sent = await notifyGmgn(row);
      if (!sent) releaseGmgnAlert(row.id);
    } catch (error) {
      releaseGmgnAlert(row.id);
      console.error("gmgn alert", error.message);
    }
  }
}

export function startGmgnWatch() {
  if (gmgnStarted) return;
  gmgnStarted = true;
  const loop = async () => {
    console.log("GMGN stage, launchpad, and contract checks are filling the token table");
    while (true) {
      let urgent = false;
      try {
        const now = detectNow();
        const picked = listTokensForGmgn(4).filter((row) => /^0x[a-f0-9]{40}$/.test(String(row.address || "")));
        urgent = picked.some((row) => {
          const created = Number(row.created_at) || 0;
          const stage = String(row.gmgn_stage || "");
          return created >= now - 30 * 60 || stage === "new" || stage === "bonding";
        });
        const addresses = picked.map((row) => String(row.address).toLowerCase());
        if (!addresses.length) {
          await deliverGmgnAlerts();
          await sleep(5000);
          continue;
        }
        const rows = await fetchGmgn(addresses);
        const found = new Set();
        for (const row of rows) {
          const address = String(row.address || "").toLowerCase();
          if (!/^0x[a-f0-9]{40}$/.test(address)) continue;
          found.add(address);
          const safety = gmgnSafety(row.security);
          saveTokenGmgn(address, {
            stage: gmgnStage(row),
            launchpad: gmgnLaunchpad(row),
            progress: row.progress,
            safety: safety.safety,
            reason: safety.reason,
          });
        }
        for (const address of addresses) {
          if (!found.has(address)) saveTokenGmgn(address, {});
        }
        await deliverGmgnAlerts();
      } catch (error) {
        console.error("gmgn", error.message);
        if (pageSocket) {
          pageSocket.close();
          pageSocket = null;
        }
        await sleep(8000);
        continue;
      }
      await sleep(urgent ? 400 : 1500);
    }
  };
  loop();
}

export function startAthWatch() {
  if (started) return;
  started = true;
  const loop = async () => {
    console.log("GMGN all-time-high market caps are filling the token table");
    while (true) {
      try {
        const addresses = listTokensForAth(10).filter((address) => /^0x[a-f0-9]{40}$/.test(address));
        if (!addresses.length) {
          await sleep(15000);
          continue;
        }
        const rows = await fetchAth(addresses);
        const found = new Set(rows.map((row) => row.address));
        for (const row of rows) saveTokenAth(row.address, row.ath);
        for (const address of addresses) {
          if (!found.has(address)) saveTokenAth(address, null);
        }
      } catch (error) {
        console.error("gmgn ath", error.message);
        if (pageSocket) {
          pageSocket.close();
          pageSocket = null;
        }
        await sleep(8000);
        continue;
      }
      await sleep(4000);
    }
  };
  loop();
}
