import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { detectNow, startDetectClock } from "./clock.js";
import { kstDateString, normalizeAddress, nowSec, parseApiKeys } from "./util.js";

startDetectClock();

const dataDir = path.join(process.cwd(), "data");
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, "tracker.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 4000;

  CREATE TABLE IF NOT EXISTS competitors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    address TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#d6f25c',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    cursor_block INTEGER NOT NULL DEFAULT 0,
    last_scan_at INTEGER,
    scan_status TEXT NOT NULL DEFAULT 'idle',
    scan_error TEXT NOT NULL DEFAULT '',
    scan_note TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS fundings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    competitor_id INTEGER NOT NULL,
    deployer TEXT NOT NULL,
    funder TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    timestamp INTEGER NOT NULL,
    value_wei TEXT NOT NULL,
    kind TEXT NOT NULL,
    UNIQUE(competitor_id, tx_hash, deployer)
  );

  CREATE TABLE IF NOT EXISTS deployers (
    address TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    eth_balance_wei TEXT,
    balance_at INTEGER,
    tx_count INTEGER NOT NULL DEFAULT 0,
    first_funded_at INTEGER,
    last_checked_at INTEGER,
    note TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS tokens (
    address TEXT PRIMARY KEY,
    deployer TEXT NOT NULL,
    name TEXT NOT NULL,
    symbol TEXT NOT NULL,
    decimals INTEGER,
    created_at INTEGER,
    created_tx TEXT,
    created_block INTEGER,
    pair_address TEXT,
    dex TEXT,
    price_usd REAL,
    liquidity_usd REAL,
    market_cap REAL,
    fdv REAL,
    volume_24h REAL,
    price_change_24h REAL,
    txns_24h INTEGER,
    peak_liquidity_usd REAL NOT NULL DEFAULT 0,
    pair_created_at INTEGER,
    status TEXT NOT NULL DEFAULT 'unlisted',
    dextools_url TEXT,
    dexscreener_url TEXT,
    market_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    competitor_id INTEGER,
    address TEXT,
    created_at INTEGER NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_fundings_comp ON fundings(competitor_id);
  CREATE INDEX IF NOT EXISTS idx_fundings_dep ON fundings(deployer);
  CREATE INDEX IF NOT EXISTS idx_fundings_comp_dep ON fundings(competitor_id, deployer);
  CREATE INDEX IF NOT EXISTS idx_fundings_funder ON fundings(funder);
  CREATE TABLE IF NOT EXISTS deployer_rivals (
    deployer TEXT NOT NULL,
    competitor_id INTEGER NOT NULL,
    PRIMARY KEY (deployer, competitor_id)
  );
  CREATE INDEX IF NOT EXISTS idx_deployer_rivals_comp ON deployer_rivals(competitor_id);
  CREATE TABLE IF NOT EXISTS token_pairs (
    pair_address TEXT PRIMARY KEY,
    token_address TEXT NOT NULL,
    dex TEXT,
    label TEXT,
    price_usd REAL,
    liquidity_usd REAL,
    market_cap REAL,
    volume_24h REAL,
    price_change_24h REAL,
    txns_24h INTEGER,
    pair_created_at INTEGER,
    status TEXT,
    dextools_url TEXT,
    dexscreener_url TEXT,
    updated_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_tokens_dep ON tokens(deployer);
  CREATE INDEX IF NOT EXISTS idx_tokens_status ON tokens(status);
  CREATE INDEX IF NOT EXISTS idx_token_pairs_token ON token_pairs(token_address);
  CREATE INDEX IF NOT EXISTS idx_deployers_status ON deployers(status);
  CREATE INDEX IF NOT EXISTS idx_deployers_funded ON deployers(status, first_funded_at);

  CREATE TABLE IF NOT EXISTS buyers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    address TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS buyer_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    buyer_id INTEGER NOT NULL,
    token_address TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    timestamp INTEGER NOT NULL,
    side TEXT NOT NULL,
    amount REAL,
    amount_usd REAL,
    amount_wei TEXT,
    market_cap REAL,
    UNIQUE(buyer_id, token_address, tx_hash)
  );

  CREATE INDEX IF NOT EXISTS idx_buyer_trades_time ON buyer_trades(timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_buyer_trades_token ON buyer_trades(token_address, timestamp);
  CREATE INDEX IF NOT EXISTS idx_buyer_trades_buyer ON buyer_trades(buyer_id, id);

  CREATE TABLE IF NOT EXISTS alert_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_address TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    banner_url TEXT NOT NULL DEFAULT '',
    caption TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_alert_messages_token ON alert_messages(token_address, kind);
`);

try {
  db.exec("ALTER TABLE alert_messages ADD COLUMN caption TEXT NOT NULL DEFAULT ''");
} catch {
  /* the column is already there */
}

try {
  db.exec("UPDATE dex_penalties SET address = lower(address) WHERE chain = 'ethereum' AND address != lower(address)");
} catch {
  /* a lowercase penalty row is already stored for that order */
}

if (!db.prepare("SELECT value FROM settings WHERE key = 'deployerRivalsReady'").get()) {
  db.exec(
    `INSERT OR IGNORE INTO deployer_rivals(deployer, competitor_id)
     SELECT deployer, competitor_id FROM fundings GROUP BY deployer, competitor_id`,
  );
  db.prepare(
    "INSERT INTO settings(key, value) VALUES('deployerRivalsReady', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

const DEFAULTS = {
  minFundingEth: "0.01",
  dustEth: "0.005",
  lookbackDays: "30",
  rugLiquidityUsd: "1500",
  maxFundingEth: "20",
  autoScan: "0",
  live: "0",
  scanIntervalMin: "5",
  marketIntervalSec: "90",
  maxPages: "40",
  requireFirstFunder: "1",
  etherscanApiKey: "",
  scanRangeMode: "date",
  scanStartDate: "",
  scanEndDate: "",
  scanStartHour: "0",
  scanStartMinute: "0",
  scanStartSecond: "0",
  scanEndHour: "23",
  scanEndMinute: "59",
  scanEndSecond: "59",
  timezoneOffset: "9",
  scanStartBlock: "",
  scanEndBlock: "",
  telegramBotToken: "",
  telegramChatId: "",
  telegramAlerts: "0",
  telegramSince: "",
  telegramUpdateOffset: "0",
  activityBotToken: "",
  activityChatId: "",
  activityUpdateOffset: "0",
  trendBotToken: "",
  trendChatId: "",
  trendUpdateOffset: "0",
  incomeBotToken: "",
  incomeChatId: "",
  incomeUpdateOffset: "0",
  incomeReady: "",
  incomeEth1: "0.5",
  incomeEth2: "1",
  incomeEth3: "3",
  incomeEth4: "5",
  incomeEth5: "10",
  reportBotToken: "",
  reportChatId: "",
  reportUpdateOffset: "0",
  reportAlerts: "1",
  reportHourMark: "",
  reportDayMark: "",
  reportWeekMark: "",
  reportMonthMark: "",
  paidBaseline: "",
  liveSeenBlock: "",
  launchSeenBlock: "",
  launchGapFrom: "",
  launchGapTo: "",
  launchAuditedBlock: "",
  fastMode: "1",
  fastSince: "",
  buyerSeenBlock: "",
  buyerBotToken: "",
  buyerChatId: "",
  buyerAlerts: "0",
  buyerUpdateOffset: "0",
  trendAlerts: "1",
  solBotToken: "",
  solChatId: "",
  solUpdateOffset: "0",
  solSince: "",
  trendWindowMin: "60",
  trendRising: "3",
  trendTrending: "5",
  trendExploding: "7",
  trendMarket: "10",
};

const SEED = [
  ["0x39F6a6C85d39d5ABAd8A398310c52E7c374F2bA3", "Rival 1", "", "#d6f25c"],
  ["0x6b3aedbd16b6894d7255aab02133b30e8c8c5b72", "Rival 2", "", "#ffb020"],
  ["0xa1abfa21f80ecf401bd41365adbb6fef6fefdf09", "Rival 3", "", "#8eb6ff"],
  ["0xA9D1e08C7793af67e9d92fe308d5697FB81d3E43", "Rival 4", "", "#c9a6ff"],
  ["0xD9188A1F280D81558ec2C9879800163dFc02aa51", "Rival 5", "", "#79e3d6"],
  [
    "0xBA006C66a47fE33550F79D5Bff5328BBB4c1D251",
    "Rival 6",
    "This wallet funds creators through a contract it deploys. The app follows those internal ETH transfers.",
    "#ff8f70",
  ],
];

function seed() {
  const count = Number(db.prepare("SELECT COUNT(*) AS n FROM competitors").get().n);
  if (count > 0) return;
  const insert = db.prepare(
    `INSERT INTO competitors(address, label, notes, color, enabled, created_at, updated_at)
     VALUES(?, ?, ?, ?, 1, ?, ?)`,
  );
  const ts = nowSec();
  for (const [address, label, notes, color] of SEED) {
    insert.run(address.toLowerCase(), label, notes, color, ts, ts);
  }
  const settings = db.prepare("INSERT INTO settings(key, value) VALUES(?, ?)");
  for (const [key, value] of Object.entries(DEFAULTS)) settings.run(key, value);
}

seed();

export function getSettings() {
  const rows = db.prepare("SELECT key, value FROM settings").all();
  const settings = { ...DEFAULTS };
  for (const row of rows) settings[row.key] = row.value;
  const lookback = Math.max(1, Number(settings.lookbackDays) || 30);
  if (!settings.scanStartDate) settings.scanStartDate = kstDateString(-lookback, settings.timezoneOffset);
  if (!settings.scanEndDate) settings.scanEndDate = kstDateString(0, settings.timezoneOffset);
  return settings;
}

export function saveSettings(partial) {
  const update = db.prepare(
    "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  for (const [key, value] of Object.entries(partial)) {
    if (!(key in DEFAULTS)) continue;
    update.run(key, String(value));
  }
  return getSettings();
}

export function claimSetting(key, value) {
  if (!(key in DEFAULTS)) return false;
  const next = String(value ?? "");
  const result = db.prepare("UPDATE settings SET value = ? WHERE key = ? AND IFNULL(value, '') != ?").run(next, key, next);
  return result.changes > 0;
}

export function saveTelegramChat({ chatId, name, username }) {
  db.prepare(
    `INSERT INTO telegram_chats(chat_id, name, username, started_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
  ).run(String(chatId), String(name || ""), String(username || ""), nowSec());
}

export function listTelegramChats() {
  return db.prepare("SELECT chat_id, name, username, started_at FROM telegram_chats ORDER BY started_at").all();
}

export function removeTelegramChat(chatId) {
  db.prepare("DELETE FROM telegram_chats WHERE chat_id = ?").run(String(chatId));
}

export function saveBuyerChat({ chatId, name, username }) {
  db.prepare(
    `INSERT INTO buyer_chats(chat_id, name, username, started_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
  ).run(String(chatId), String(name || ""), String(username || ""), nowSec());
}

export function listBuyerChats() {
  return db.prepare("SELECT chat_id, name, username, started_at FROM buyer_chats ORDER BY started_at").all();
}

export function removeBuyerChat(chatId) {
  db.prepare("DELETE FROM buyer_chats WHERE chat_id = ?").run(String(chatId));
}

export function saveActivityChat({ chatId, name, username }) {
  db.prepare(
    `INSERT INTO activity_chats(chat_id, name, username, started_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
  ).run(String(chatId), String(name || ""), String(username || ""), nowSec());
}

export function listActivityChats() {
  return db.prepare("SELECT chat_id, name, username, started_at FROM activity_chats ORDER BY started_at").all();
}

export function removeActivityChat(chatId) {
  db.prepare("DELETE FROM activity_chats WHERE chat_id = ?").run(String(chatId));
}

export function saveSolChat({ chatId, name, username }) {
  db.prepare(
    `INSERT INTO sol_chats(chat_id, name, username, started_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
  ).run(String(chatId), String(name || ""), String(username || ""), nowSec());
}

export function listSolChats() {
  return db.prepare("SELECT chat_id, name, username, started_at FROM sol_chats ORDER BY started_at").all();
}

export function removeSolChat(chatId) {
  db.prepare("DELETE FROM sol_chats WHERE chat_id = ?").run(String(chatId));
}

export function saveTrendChat({ chatId, name, username }) {
  db.prepare(
    `INSERT INTO trend_chats(chat_id, name, username, started_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
  ).run(String(chatId), String(name || ""), String(username || ""), nowSec());
}

export function listTrendChats() {
  return db.prepare("SELECT chat_id, name, username, started_at FROM trend_chats ORDER BY started_at").all();
}

export function removeTrendChat(chatId) {
  db.prepare("DELETE FROM trend_chats WHERE chat_id = ?").run(String(chatId));
}

export function saveIncomeChat({ chatId, name, username }) {
  db.prepare(
    `INSERT INTO income_chats(chat_id, name, username, started_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
  ).run(String(chatId), String(name || ""), String(username || ""), nowSec());
}

export function listIncomeChats() {
  return db.prepare("SELECT chat_id, name, username, started_at FROM income_chats ORDER BY started_at").all();
}

export function removeIncomeChat(chatId) {
  db.prepare("DELETE FROM income_chats WHERE chat_id = ?").run(String(chatId));
}

export function saveReportChat({ chatId, name, username }) {
  db.prepare(
    `INSERT INTO report_chats(chat_id, name, username, started_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
  ).run(String(chatId), String(name || ""), String(username || ""), nowSec());
}

export function listReportChats() {
  return db.prepare("SELECT chat_id, name, username, started_at FROM report_chats ORDER BY started_at").all();
}

export function removeReportChat(chatId) {
  db.prepare("DELETE FROM report_chats WHERE chat_id = ?").run(String(chatId));
}

export function listTokensSince(since) {
  return db
    .prepare(
      `SELECT address, name, symbol, created_at
       FROM tokens
       WHERE created_at >= ?
       ORDER BY created_at ASC`,
    )
    .all(since);
}

export function readTrendState(key) {
  return db.prepare("SELECT value FROM trend_state WHERE key = ?").get(key)?.value || "";
}

export function writeTrendState(key, value) {
  db.prepare(
    "INSERT INTO trend_state(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, String(value));
}

export function saveLivePair(pair) {
  const found = db.prepare("SELECT 1 AS ok FROM live_pairs WHERE pair_address = ?").get(pair.pair);
  db.prepare(
    `INSERT INTO live_pairs(pair_address, token_address, name, symbol, quote_symbol, created_at)
     VALUES(?, ?, ?, ?, ?, ?)
     ON CONFLICT(pair_address) DO UPDATE SET
       name = excluded.name,
       symbol = excluded.symbol,
       quote_symbol = excluded.quote_symbol`,
  ).run(pair.pair, pair.token, pair.name, pair.symbol, pair.quote, pair.createdAt);
  return !found;
}

export function listLivePairsSince(since) {
  return db
    .prepare(
      `SELECT pair_address AS pair, token_address AS token, name, symbol, quote_symbol AS quote, created_at AS createdAt
       FROM live_pairs
       WHERE created_at >= ?
       ORDER BY created_at ASC`,
    )
    .all(since);
}

export function livePairCoverage() {
  const row = db.prepare("SELECT MIN(created_at) AS oldest, MAX(created_at) AS newest, COUNT(*) AS n FROM live_pairs").get();
  return {
    oldest: Number(row?.oldest) || 0,
    newest: Number(row?.newest) || 0,
    stored: Number(row?.n) || 0,
  };
}

const LAUNCH_AT = `CASE
  WHEN COALESCE(t.created_at, 0) > 0 AND COALESCE(t.created_block, 0) > 0 THEN t.created_at
  WHEN COALESCE(t.created_at, 0) > 0 AND (COALESCE(t.pair_created_at, 0) = 0 OR t.created_at <= t.pair_created_at) THEN t.created_at
  ELSE COALESCE(NULLIF(t.pair_created_at, 0), t.created_at, 0)
END`;

const REPORT_TOKEN_COLUMNS = `t.address, t.symbol, t.name, t.status, t.dex, t.market_cap, t.liquidity_usd,
  t.volume_24h, t.price_change_24h, t.txns_24h, t.ath_market_cap, t.profit_wei, t.profit_buys, t.profit_sells,
  t.gmgn_launchpad, t.gmgn_stage, t.created_at, t.created_block, t.pair_created_at, t.liquidity_added_at`;

export function reportLaunches(from, to) {
  return db
    .prepare(
      `SELECT ${REPORT_TOKEN_COLUMNS}, ${LAUNCH_AT} AS launched, c.label AS rival
       FROM tokens t
       JOIN fundings f ON f.deployer = t.deployer
       JOIN competitors c ON c.id = f.competitor_id
       WHERE ${LAUNCH_AT} >= ? AND ${LAUNCH_AT} < ?`,
    )
    .all(Number(from) || 0, Number(to) || 0);
}

export function reportPaid(from, to) {
  return db
    .prepare(
      `SELECT p.source, p.kind, p.detail, t.symbol, t.address,
              COALESCE(p.paid_at, p.created_at) AS at,
              GROUP_CONCAT(DISTINCT c.label) AS rival
       FROM token_paid p
       JOIN tokens t ON t.address = p.token_address
       LEFT JOIN fundings f ON f.deployer = t.deployer
       LEFT JOIN competitors c ON c.id = f.competitor_id
       WHERE COALESCE(p.paid_at, p.created_at) >= ? AND COALESCE(p.paid_at, p.created_at) < ?
       GROUP BY p.fingerprint
       ORDER BY at ASC`,
    )
    .all(Number(from) || 0, Number(to) || 0);
}

export function reportTrades(from, to) {
  return db
    .prepare(
      `SELECT b.buyer_id AS buyerId, y.label AS buyer, b.side, b.amount, b.amount_wei, b.token_address AS address, IFNULL(t.symbol, '') AS symbol
       FROM buyer_trades b
       JOIN buyers y ON y.id = b.buyer_id
       LEFT JOIN tokens t ON t.address = b.token_address
       WHERE b.timestamp >= ? AND b.timestamp < ?`,
    )
    .all(Number(from) || 0, Number(to) || 0);
}

export function reportTokens(addresses) {
  const list = [...new Set(addresses.map((address) => String(address || "").toLowerCase()).filter((address) => /^0x[a-f0-9]{40}$/.test(address)))].slice(0, 300);
  if (!list.length) return [];
  const marks = list.map(() => "?").join(",");
  const rows = db.prepare(`SELECT ${REPORT_TOKEN_COLUMNS}, ${LAUNCH_AT} AS launched FROM tokens t WHERE t.address IN (${marks})`).all(...list);
  const rivals = db
    .prepare(
      `SELECT t.address, c.label AS rival
       FROM tokens t
       JOIN fundings f ON f.deployer = t.deployer
       JOIN competitors c ON c.id = f.competitor_id
       WHERE t.address IN (${marks})`,
    )
    .all(...list);
  const labels = new Map();
  for (const row of rivals) {
    const bag = labels.get(row.address) || [];
    if (row.rival && !bag.includes(row.rival)) bag.push(row.rival);
    labels.set(row.address, bag);
  }
  return rows.map((row) => ({ ...row, rivals: labels.get(row.address) || [] }));
}

export function pruneLivePairs(before) {
  db.prepare("DELETE FROM live_pairs WHERE created_at < ?").run(before);
}

export function narrativeAlertLevels(key) {
  return new Set(
    db
      .prepare("SELECT level FROM narrative_alerts WHERE narrative_key = ?")
      .all(key)
      .map((row) => row.level),
  );
}

export function markNarrativeAlert(key, level) {
  const result = db
    .prepare(
      `INSERT INTO narrative_alerts(narrative_key, level, alerted_at)
       VALUES(?, ?, ?)
       ON CONFLICT(narrative_key, level) DO NOTHING`,
    )
    .run(key, level, nowSec());
  return Number(result.changes) > 0;
}

export function clearNarrativeAlert(key, level) {
  db.prepare("DELETE FROM narrative_alerts WHERE narrative_key = ? AND level = ?").run(key, level);
}

export function listBuyers() {
  return db.prepare("SELECT * FROM buyers ORDER BY id").all();
}

export function getBuyer(id) {
  return db.prepare("SELECT * FROM buyers WHERE id = ?").get(id);
}

export function createBuyer({ address, label }) {
  const ts = nowSec();
  const result = db
    .prepare("INSERT INTO buyers(address, label, created_at, updated_at) VALUES(?, ?, ?, ?)")
    .run(address, label || "", ts, ts);
  return getBuyer(Number(result.lastInsertRowid));
}

export function updateBuyer(id, fields) {
  const current = getBuyer(id);
  if (!current) return null;
  const enabled = fields.enabled != null ? (fields.enabled ? 1 : 0) : (Number(current.enabled) === 0 ? 0 : 1);
  db.prepare("UPDATE buyers SET address = ?, label = ?, enabled = ?, updated_at = ? WHERE id = ?").run(
    fields.address || current.address,
    fields.label != null ? fields.label : current.label,
    enabled,
    nowSec(),
    id,
  );
  return getBuyer(id);
}

export function deleteBuyer(id) {
  db.prepare("DELETE FROM buyer_trades WHERE buyer_id = ?").run(id);
  db.prepare("DELETE FROM buyers WHERE id = ?").run(id);
}

export function listTrackedTokens() {
  return db.prepare("SELECT address, symbol, name, decimals, market_cap, created_at, liquidity_added_at FROM tokens").all();
}

export function saveBuyerTrades(rows) {
  if (!rows.length) return [];
  const insert = db.prepare(
    `INSERT OR IGNORE INTO buyer_trades(
       buyer_id, token_address, tx_hash, block_number, timestamp, side, amount, amount_usd, amount_wei, market_cap
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const saved = [];
  db.exec("BEGIN");
  try {
    for (const row of rows) {
      const result = insert.run(
        row.buyerId,
        row.tokenAddress,
        row.txHash,
        row.blockNumber,
        row.timestamp,
        row.side,
        row.amount,
        row.amountUsd,
        row.amountWei,
        row.marketCap,
      );
      if (Number(result.changes) > 0) saved.push(row);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return saved;
}

const BUYER_TRADE_SELECT = `SELECT t.id, t.buyer_id, t.token_address, t.tx_hash, t.block_number, t.timestamp, t.side, t.amount, t.amount_usd, t.amount_wei, t.market_cap,
              b.address AS buyer_address, b.label AS buyer_label,
              k.symbol AS token_symbol, k.name AS token_name, k.pair_address, k.dextools_url
       FROM buyer_trades t
       JOIN buyers b ON b.id = t.buyer_id
       LEFT JOIN tokens k ON k.address = t.token_address`;

export function listBuyerTrades(limit = 1000) {
  return db.prepare(`${BUYER_TRADE_SELECT} ORDER BY t.timestamp DESC, t.id DESC LIMIT ?`).all(limit);
}

const BUYER_TRADE_SORT = {
  time: "t.timestamp",
  type: "t.side",
  mcap: "t.market_cap",
  amount: "t.amount",
  token: "IFNULL(k.symbol, k.name)",
  buyer: "IFNULL(b.label, b.address)",
  tx: "t.tx_hash",
};

function buyerTradeFilter({ buyerId = 0, query = "" } = {}) {
  const where = [];
  const params = [];
  if (buyerId) {
    where.push("t.buyer_id = ?");
    params.push(Number(buyerId));
  }
  const text = String(query || "").trim().toLowerCase();
  if (text) {
    where.push(`(
      LOWER(IFNULL(k.symbol, '')) LIKE ? OR LOWER(IFNULL(k.name, '')) LIKE ?
      OR LOWER(t.token_address) LIKE ? OR LOWER(IFNULL(b.label, '')) LIKE ?
      OR LOWER(b.address) LIKE ? OR LOWER(t.tx_hash) LIKE ? OR LOWER(t.side) LIKE ?
    )`);
    const like = `%${text}%`;
    params.push(like, like, like, like, like, like, like);
  }
  return { where: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

export function pageBuyerTrades({ buyerId = 0, query = "", sort = "time", dir = "desc", limit = 50, offset = 0 } = {}) {
  const { where, params } = buyerTradeFilter({ buyerId, query });
  const column = BUYER_TRADE_SORT[sort] || BUYER_TRADE_SORT.time;
  const direction = dir === "asc" ? "ASC" : "DESC";
  const total = Number(
    db.prepare(`SELECT COUNT(*) AS n FROM buyer_trades t JOIN buyers b ON b.id = t.buyer_id LEFT JOIN tokens k ON k.address = t.token_address ${where}`).get(...params).n,
  );
  const trades = db
    .prepare(`${BUYER_TRADE_SELECT} ${where} ORDER BY ${column} ${direction}, t.id ${direction} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { total, trades };
}

export function listBuyerTradesByBuyer(buyerId) {
  return db.prepare(`${BUYER_TRADE_SELECT} WHERE t.buyer_id = ? ORDER BY t.timestamp ASC, t.id ASC`).all(buyerId);
}

function pnlDayKey(unix, offsetHours) {
  const date = new Date((Number(unix) + offsetHours * 3600) * 1000);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function tradeUsd(row) {
  const number = Number(row.amount_usd);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function roundUsd(value) {
  return Math.round(Number(value) * 100) / 100;
}

function foldPnlRows(rows, offsetHours) {
  const days = new Map();
  for (const row of rows) {
    const time = Number(row.timestamp) || 0;
    if (!time) continue;
    const key = pnlDayKey(time, offsetHours);
    const bag = days.get(key) || { day: key, buyWei: 0n, sellWei: 0n, buyUsd: 0, sellUsd: 0, buys: 0, sells: 0 };
    const wei = tradeWei(row);
    const usd = tradeUsd(row);
    if (row.side === "sell") {
      bag.sellWei += wei;
      bag.sellUsd += usd;
      bag.sells += 1;
    } else {
      bag.buyWei += wei;
      bag.buyUsd += usd;
      bag.buys += 1;
    }
    days.set(key, bag);
  }
  return days;
}

function publishPnlDays(days) {
  return [...days.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((day) => ({
      day: day.day,
      buyWei: day.buyWei.toString(),
      sellWei: day.sellWei.toString(),
      pnlWei: (day.sellWei - day.buyWei).toString(),
      buyUsd: day.buyUsd,
      sellUsd: day.sellUsd,
      pnlUsd: day.sellUsd - day.buyUsd,
      buys: day.buys,
      sells: day.sells,
    }));
}

export function buyerPnlDays(buyerId, offsetHours = 9) {
  const rows = db.prepare("SELECT timestamp, side, amount, amount_wei, amount_usd FROM buyer_trades WHERE buyer_id = ?").all(buyerId);
  return publishPnlDays(foldPnlRows(rows, offsetHours)).map((day) => ({
    ...day,
    buyUsd: roundUsd(day.buyUsd),
    sellUsd: roundUsd(day.sellUsd),
    pnlUsd: roundUsd(day.pnlUsd),
  }));
}

export function buyerPnlSlice(buyerId, after = 0, limit = 400, offsetHours = 9) {
  const total = Number(db.prepare("SELECT COUNT(*) AS n FROM buyer_trades WHERE buyer_id = ?").get(buyerId).n);
  const size = Math.max(1, Math.min(1000, Number(limit) || 400));
  const cursor = Number(after) || 0;
  const rows = db.prepare(
    "SELECT id, timestamp, side, amount, amount_wei, amount_usd FROM buyer_trades WHERE buyer_id = ? AND id > ? ORDER BY id LIMIT ?",
  ).all(buyerId, cursor, size);
  const next = rows.length ? Number(rows[rows.length - 1].id) : cursor;
  return {
    total,
    count: rows.length,
    next,
    done: rows.length < size,
    days: publishPnlDays(foldPnlRows(rows, offsetHours)),
  };
}

export function formatLaunchpad(row) {
  const pad = String(row?.launchpad || row?.gmgn_launchpad || "").trim();
  if (pad) return pad;
  const dex = String(row?.dex || "").trim();
  const label = String(row?.label || "").trim();
  const version = /^v\d/i.test(label) ? label.toUpperCase() : "";
  const name = dex ? dex.charAt(0).toUpperCase() + dex.slice(1) : "";
  if (name && version) return `${name} ${version}`;
  return name;
}

export function tokenLaunchpad(address) {
  const row = db.prepare(
    `SELECT IFNULL(t.gmgn_launchpad, '') AS launchpad, IFNULL(t.dex, '') AS dex, IFNULL(p.label, '') AS label
     FROM tokens t
     LEFT JOIN token_pairs p ON p.pair_address = t.pair_address
     WHERE t.address = ?`,
  ).get(String(address || "").toLowerCase());
  return formatLaunchpad(row || {});
}

export function listBuyerTradesInRange({ buyerId = 0, from = 0, to = 0, limit = 20000 } = {}) {
  const where = ["b.timestamp >= ?", "b.timestamp <= ?"];
  const params = [Number(from) || 0, Number(to) || 0];
  if (buyerId) {
    where.push("b.buyer_id = ?");
    params.push(Number(buyerId));
  }
  params.push(Math.max(1, Math.min(50000, Number(limit) || 20000)));
  const rows = db.prepare(
    `SELECT b.timestamp, b.side, b.amount, b.amount_wei,
            IFNULL(t.gmgn_launchpad, '') AS launchpad, IFNULL(t.dex, '') AS dex, IFNULL(p.label, '') AS label
     FROM buyer_trades b
     LEFT JOIN tokens t ON t.address = b.token_address
     LEFT JOIN token_pairs p ON p.pair_address = t.pair_address
     WHERE ${where.join(" AND ")}
     ORDER BY b.timestamp ASC, b.id ASC
     LIMIT ?`,
  ).all(...params);
  return rows.map((row) => ({
    timestamp: row.timestamp,
    side: row.side,
    amount: row.amount,
    amount_wei: row.amount_wei,
    launchpad: formatLaunchpad(row),
  }));
}

function tradeWei(row) {
  const raw = String(row.amount_wei || "").trim();
  if (raw) {
    try {
      const wei = BigInt(raw);
      return wei < 0n ? -wei : wei;
    } catch {
      /* use the decimal amount below */
    }
  }
  const amount = Number(row.amount);
  if (!Number.isFinite(amount) || amount <= 0) return 0n;
  return BigInt(Math.round(amount * 1e18));
}

export function buyerTokenPosition(buyerId, tokenAddress, txHash = "") {
  const token = String(tokenAddress || "").toLowerCase();
  const through = String(txHash || "").toLowerCase();
  const rows = db
    .prepare(
      `SELECT id, tx_hash, side, amount, amount_wei
       FROM buyer_trades
       WHERE buyer_id = ? AND lower(token_address) = ?
       ORDER BY timestamp ASC, id ASC`,
    )
    .all(buyerId, token);
  let buys = 0;
  let sells = 0;
  let net = 0n;
  for (const row of rows) {
    const wei = tradeWei(row);
    if (row.side === "sell") {
      sells += 1;
      net -= wei;
    } else {
      buys += 1;
      net += wei;
    }
    if (through && String(row.tx_hash || "").toLowerCase() === through) break;
  }
  return { buys, sells, netWei: net.toString() };
}

export function listCompetitors() {
  return db.prepare("SELECT * FROM competitors ORDER BY id").all();
}

export function getCompetitor(id) {
  return db.prepare("SELECT * FROM competitors WHERE id = ?").get(id);
}

export function getCompetitorByAddress(address) {
  return db.prepare("SELECT * FROM competitors WHERE address = ?").get(address);
}

export function createCompetitor({ address, label, notes, color }) {
  const ts = nowSec();
  const result = db
    .prepare(
      `INSERT INTO competitors(address, label, notes, color, enabled, created_at, updated_at)
       VALUES(?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(address, label, notes || "", color || "#d6f25c", ts, ts);
  return getCompetitor(Number(result.lastInsertRowid));
}

export function updateCompetitor(id, fields) {
  const current = getCompetitor(id);
  if (!current) return null;
  const address = fields.address || current.address;
  const addressChanged = address !== current.address;
  if (addressChanged) {
    purgeCompetitorResults(id);
    db.prepare("UPDATE competitors SET cursor_block = 0 WHERE id = ?").run(id);
  }
  db.prepare(
    `UPDATE competitors
     SET address = ?, label = ?, notes = ?, color = ?, enabled = ?, updated_at = ?,
         scan_note = CASE WHEN ? = 1 THEN '' ELSE scan_note END,
         scan_error = CASE WHEN ? = 1 THEN '' ELSE scan_error END
     WHERE id = ?`,
  ).run(
    address,
    fields.label ?? current.label,
    fields.notes ?? current.notes,
    fields.color ?? current.color,
    fields.enabled ?? current.enabled,
    nowSec(),
    addressChanged ? 1 : 0,
    addressChanged ? 1 : 0,
    id,
  );
  return getCompetitor(id);
}

export function deleteCompetitor(id) {
  purgeCompetitorResults(id);
  db.prepare("DELETE FROM events WHERE competitor_id = ?").run(id);
  db.prepare("DELETE FROM competitors WHERE id = ?").run(id);
}

export function purgeCompetitorResults(id) {
  const deployers = db.prepare("SELECT DISTINCT deployer FROM fundings WHERE competitor_id = ?").all(id);
  db.prepare("DELETE FROM fundings WHERE competitor_id = ?").run(id);
  db.prepare("DELETE FROM deployer_rivals WHERE competitor_id = ?").run(id);
  for (const row of deployers) {
    const left = Number(db.prepare("SELECT COUNT(*) AS n FROM fundings WHERE deployer = ?").get(row.deployer).n);
    if (left === 0) {
      db.prepare("DELETE FROM token_swaps WHERE token_address IN (SELECT address FROM tokens WHERE deployer = ?)").run(row.deployer);
      db.prepare("DELETE FROM token_pairs WHERE token_address IN (SELECT address FROM tokens WHERE deployer = ?)").run(row.deployer);
      db.prepare("DELETE FROM tokens WHERE deployer = ?").run(row.deployer);
      db.prepare("DELETE FROM deployers WHERE address = ?").run(row.deployer);
    }
  }
}

const competitorColumns = db.prepare("PRAGMA table_info(competitors)").all();
for (const [name, definition] of [
  ["internal_cursor_block", "INTEGER NOT NULL DEFAULT 0"],
  ["history_from_block", "INTEGER NOT NULL DEFAULT 0"],
  ["backfill_block", "INTEGER NOT NULL DEFAULT 0"],
  ["internal_from_block", "INTEGER NOT NULL DEFAULT 0"],
  ["internal_backfill_block", "INTEGER NOT NULL DEFAULT 0"],
]) {
  if (!competitorColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE competitors ADD COLUMN ${name} ${definition}`);
  }
}

const tokenColumns = db.prepare("PRAGMA table_info(tokens)").all();
if (!tokenColumns.some((column) => column.name === "txns_total")) {
  db.exec("ALTER TABLE tokens ADD COLUMN txns_total INTEGER");
}
if (!tokenColumns.some((column) => column.name === "txns_buys")) {
  db.exec("ALTER TABLE tokens ADD COLUMN txns_buys INTEGER");
}
if (!tokenColumns.some((column) => column.name === "txns_sells")) {
  db.exec("ALTER TABLE tokens ADD COLUMN txns_sells INTEGER");
}
if (!tokenColumns.some((column) => column.name === "logo_url")) {
  db.exec("ALTER TABLE tokens ADD COLUMN logo_url TEXT");
}
if (!tokenColumns.some((column) => column.name === "banner_url")) {
  db.exec("ALTER TABLE tokens ADD COLUMN banner_url TEXT");
}
if (!tokenColumns.some((column) => column.name === "ath_market_cap")) {
  db.exec("ALTER TABLE tokens ADD COLUMN ath_market_cap REAL");
}
if (!tokenColumns.some((column) => column.name === "ath_checked_at")) {
  db.exec("ALTER TABLE tokens ADD COLUMN ath_checked_at INTEGER");
}
for (const [name, definition] of [
  ["gmgn_stage", "TEXT"],
  ["gmgn_launchpad", "TEXT"],
  ["gmgn_progress", "REAL"],
  ["gmgn_safety", "TEXT"],
  ["gmgn_reason", "TEXT"],
  ["gmgn_checked_at", "INTEGER"],
  ["income_level", "INTEGER"],
  ["income_mark", "TEXT"],
  ["liquidity_added", "INTEGER NOT NULL DEFAULT 0"],
  ["liquidity_block", "INTEGER"],
  ["liquidity_checked_at", "INTEGER"],
  ["liquidity_added_at", "INTEGER"],
  ["liquidity_time_block", "INTEGER"],
  ["liquidity_time_checked_at", "INTEGER"],
]) {
  if (!tokenColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE tokens ADD COLUMN ${name} ${definition}`);
  }
}
db.prepare("UPDATE tokens SET market_cap = NULL WHERE market_cap > 1000000000000").run();
db.prepare("UPDATE token_pairs SET market_cap = NULL WHERE market_cap > 1000000000000").run();
if (!db.prepare("SELECT value FROM settings WHERE key = 'liquidityAddedReady'").get()) {
  db.prepare(
    `UPDATE tokens SET liquidity_added = 1
     WHERE IFNULL(liquidity_added, 0) = 0
       AND (
         IFNULL(pair_address, '') != ''
         OR IFNULL(pair_created_at, 0) > 0
         OR IFNULL(peak_liquidity_usd, 0) > 0
         OR liquidity_usd IS NOT NULL
         OR address IN (SELECT token_address FROM token_pairs)
       )`,
  ).run();
  db.prepare(
    "INSERT INTO settings(key, value) VALUES('liquidityAddedReady', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}
for (const [name, definition] of [
  ["profit_wei", "TEXT"],
  ["profit_buys", "INTEGER"],
  ["profit_sells", "INTEGER"],
  ["profit_block", "INTEGER"],
  ["profit_checked_at", "INTEGER"],
  ["launch_checked_at", "INTEGER"],
]) {
  if (!tokenColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE tokens ADD COLUMN ${name} ${definition}`);
  }
}

const swapColumns = db.prepare("PRAGMA table_info(token_swaps)").all();
if (!swapColumns.some((column) => column.name === "setup_checked")) {
  db.exec("ALTER TABLE token_swaps ADD COLUMN setup_checked INTEGER NOT NULL DEFAULT 0");
}

const buyerColumns = db.prepare("PRAGMA table_info(buyers)").all();
if (!buyerColumns.some((column) => column.name === "enabled")) {
  db.exec("ALTER TABLE buyers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1");
}

const buyerTradeColumns = db.prepare("PRAGMA table_info(buyer_trades)").all();
if (!buyerTradeColumns.some((column) => column.name === "amount_usd")) {
  db.exec("ALTER TABLE buyer_trades ADD COLUMN amount_usd REAL");
}
if (!buyerTradeColumns.some((column) => column.name === "amount_wei")) {
  db.exec("ALTER TABLE buyer_trades ADD COLUMN amount_wei TEXT");
}

const pairColumns = db.prepare("PRAGMA table_info(token_pairs)").all();
if (!pairColumns.some((column) => column.name === "quote_symbol")) {
  db.exec("ALTER TABLE token_pairs ADD COLUMN quote_symbol TEXT");
}
if (!pairColumns.some((column) => column.name === "txns_total")) {
  db.exec("ALTER TABLE token_pairs ADD COLUMN txns_total INTEGER");
}
if (!pairColumns.some((column) => column.name === "txns_buys")) {
  db.exec("ALTER TABLE token_pairs ADD COLUMN txns_buys INTEGER");
}
if (!pairColumns.some((column) => column.name === "txns_sells")) {
  db.exec("ALTER TABLE token_pairs ADD COLUMN txns_sells INTEGER");
}
if (!pairColumns.some((column) => column.name === "is_main")) {
  db.exec("ALTER TABLE token_pairs ADD COLUMN is_main INTEGER NOT NULL DEFAULT 0");
}

db.exec(`
  CREATE TABLE IF NOT EXISTS telegram_chats (
    chat_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS buyer_chats (
    chat_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS activity_chats (
    chat_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sol_chats (
    chat_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS trend_chats (
    chat_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS income_chats (
    chat_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS report_chats (
    chat_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS narrative_alerts (
    narrative_key TEXT NOT NULL,
    level TEXT NOT NULL,
    alerted_at INTEGER NOT NULL,
    PRIMARY KEY (narrative_key, level)
  );

  CREATE INDEX IF NOT EXISTS idx_tokens_created ON tokens(created_at);

  CREATE TABLE IF NOT EXISTS token_swaps (
    token_address TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    tx_to TEXT,
    side TEXT NOT NULL DEFAULT '',
    amount_wei TEXT NOT NULL DEFAULT '0',
    measured INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (token_address, tx_hash)
  );

  CREATE INDEX IF NOT EXISTS idx_token_swaps_token ON token_swaps(token_address, measured);

  CREATE TABLE IF NOT EXISTS live_pairs (
    pair_address TEXT PRIMARY KEY,
    token_address TEXT NOT NULL,
    name TEXT NOT NULL,
    symbol TEXT NOT NULL,
    quote_symbol TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_live_pairs_created ON live_pairs(created_at);

  CREATE TABLE IF NOT EXISTS trend_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

db.exec(`
  UPDATE tokens
  SET txns_total = txns_24h
  WHERE COALESCE(txns_24h, 0) > COALESCE(txns_total, 0)
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS token_paid (
    fingerprint TEXT PRIMARY KEY,
    token_address TEXT NOT NULL,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    amount INTEGER,
    paid_at INTEGER,
    detail TEXT NOT NULL,
    alerted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_token_paid_token ON token_paid(token_address);
  CREATE INDEX IF NOT EXISTS idx_token_paid_alerted ON token_paid(alerted);

  CREATE TABLE IF NOT EXISTS sol_rivals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    address TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#ffb020',
    enabled INTEGER NOT NULL DEFAULT 1,
    cursor_sig TEXT NOT NULL DEFAULT '',
    seen_at INTEGER,
    backfilled_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sol_tokens (
    address TEXT PRIMARY KEY,
    rival_id INTEGER NOT NULL,
    dev TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    symbol TEXT NOT NULL DEFAULT '',
    created_at INTEGER,
    created_tx TEXT NOT NULL DEFAULT '',
    dex TEXT NOT NULL DEFAULT '',
    pair_address TEXT NOT NULL DEFAULT '',
    price_usd REAL,
    liquidity_usd REAL,
    market_cap REAL,
    volume_24h REAL,
    price_change_24h REAL,
    txns_24h INTEGER,
    status TEXT NOT NULL DEFAULT 'unlisted',
    image_url TEXT NOT NULL DEFAULT '',
    website TEXT NOT NULL DEFAULT '',
    twitter TEXT NOT NULL DEFAULT '',
    market_at INTEGER,
    launch_alerted INTEGER NOT NULL DEFAULT 0,
    launch_lamports TEXT NOT NULL DEFAULT '',
    rug_lamports TEXT NOT NULL DEFAULT '',
    last_sell_lamports TEXT NOT NULL DEFAULT '',
    rug_tx TEXT NOT NULL DEFAULT '',
    rug_at INTEGER,
    rug_alerted INTEGER NOT NULL DEFAULT 0,
    peak_liquidity_usd REAL NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS sol_paid (
    fingerprint TEXT PRIMARY KEY,
    token_address TEXT NOT NULL,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    amount INTEGER,
    paid_at INTEGER,
    detail TEXT NOT NULL,
    alerted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sol_tokens_rival ON sol_tokens(rival_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sol_paid_token ON sol_paid(token_address);
  CREATE INDEX IF NOT EXISTS idx_sol_paid_alerted ON sol_paid(alerted);
`);

for (const column of [
  "funder TEXT NOT NULL DEFAULT ''",
  "funder_cursor TEXT NOT NULL DEFAULT ''",
  "funder_before TEXT NOT NULL DEFAULT ''",
  "funder_empty INTEGER NOT NULL DEFAULT 0",
]) {
  try {
    db.exec(`ALTER TABLE sol_rivals ADD COLUMN ${column}`);
  } catch {
    // The column is already there.
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS sol_devs (
    rival_id INTEGER NOT NULL,
    address TEXT NOT NULL,
    found_at INTEGER NOT NULL,
    cursor_sig TEXT NOT NULL DEFAULT '',
    seen_at INTEGER,
    source TEXT NOT NULL DEFAULT '',
    launched INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (rival_id, address)
  );
  CREATE INDEX IF NOT EXISTS idx_sol_devs_address ON sol_devs(address);
`);

for (const column of [
  "launch_lamports TEXT NOT NULL DEFAULT ''",
  "rug_lamports TEXT NOT NULL DEFAULT ''",
  "last_sell_lamports TEXT NOT NULL DEFAULT ''",
  "rug_tx TEXT NOT NULL DEFAULT ''",
  "rug_at INTEGER",
  "rug_alerted INTEGER NOT NULL DEFAULT 0",
  "peak_liquidity_usd REAL NOT NULL DEFAULT 0",
  "thin_at INTEGER",
  "thin_alerted INTEGER NOT NULL DEFAULT 0",
  "cap_rug_at INTEGER",
  "cap_rug_alerted INTEGER NOT NULL DEFAULT 0",
]) {
  try {
    db.exec(`ALTER TABLE sol_tokens ADD COLUMN ${column}`);
  } catch {
    // The column is already there.
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS token_gmgn_activity (
    id INTEGER PRIMARY KEY,
    token_address TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT '',
    launchpad TEXT NOT NULL DEFAULT '',
    progress REAL,
    safety TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    detected_at INTEGER NOT NULL,
    anchor_at INTEGER,
    alerted INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_token_gmgn_activity_token ON token_gmgn_activity(token_address, id);
  CREATE INDEX IF NOT EXISTS idx_token_gmgn_activity_alerted ON token_gmgn_activity(alerted);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS dex_penalties (
    id INTEGER PRIMARY KEY,
    chain TEXT NOT NULL,
    address TEXT NOT NULL,
    symbol TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    order_type TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    paid_at INTEGER NOT NULL DEFAULT 0,
    detected_at INTEGER NOT NULL,
    cleared_at INTEGER,
    reason TEXT NOT NULL DEFAULT '',
    liquidity_usd REAL,
    market_cap REAL,
    pair_created_at INTEGER,
    hidden INTEGER NOT NULL DEFAULT 0,
    alerted INTEGER NOT NULL DEFAULT 0,
    UNIQUE(chain, address, order_type, paid_at)
  );
  CREATE INDEX IF NOT EXISTS idx_dex_penalties_open ON dex_penalties(status, detected_at);
  CREATE INDEX IF NOT EXISTS idx_dex_penalties_alerted ON dex_penalties(alerted);
`);

db.prepare(
  `INSERT INTO token_gmgn_activity(token_address, stage, launchpad, progress, safety, reason, detected_at, alerted)
   SELECT address, IFNULL(gmgn_stage, ''), IFNULL(gmgn_launchpad, ''), gmgn_progress, IFNULL(gmgn_safety, ''), IFNULL(gmgn_reason, ''), gmgn_checked_at, 1
   FROM tokens
   WHERE gmgn_checked_at IS NOT NULL
     AND (IFNULL(gmgn_stage, '') != '' OR IFNULL(gmgn_launchpad, '') != '' OR IFNULL(gmgn_safety, '') != '')
     AND address NOT IN (SELECT token_address FROM token_gmgn_activity)
     AND ${rivalDeployerSql()}`,
).run();
db.prepare(
  `UPDATE token_gmgn_activity
   SET alerted = 1
   WHERE alerted = 0
     AND token_address NOT IN (SELECT address FROM tokens WHERE ${rivalDeployerSql()})`,
).run();

export function resetCursor(id) {
  db.prepare(
    `UPDATE competitors
     SET cursor_block = 0, internal_cursor_block = 0, history_from_block = 0, backfill_block = 0,
         internal_from_block = 0, internal_backfill_block = 0, scan_note = '', scan_error = ''
     WHERE id = ?`,
  ).run(id);
}

export function setHistoryFrom(id, block) {
  db.prepare("UPDATE competitors SET history_from_block = ?, updated_at = ? WHERE id = ?").run(block, nowSec(), id);
}

export function setBackfill(id, block) {
  db.prepare("UPDATE competitors SET backfill_block = ?, updated_at = ? WHERE id = ?").run(block, nowSec(), id);
}

export function setInternalFrom(id, block) {
  db.prepare("UPDATE competitors SET internal_from_block = ?, updated_at = ? WHERE id = ?").run(block, nowSec(), id);
}

export function setInternalBackfill(id, block) {
  db.prepare("UPDATE competitors SET internal_backfill_block = ?, updated_at = ? WHERE id = ?").run(block, nowSec(), id);
}

export function setInternalCursor(id, block) {
  db.prepare("UPDATE competitors SET internal_cursor_block = ?, updated_at = ? WHERE id = ?").run(block, nowSec(), id);
}

export function setScanState(id, { status, note, error, cursor, scanned }) {
  const current = getCompetitor(id);
  if (!current) return;
  db.prepare(
    `UPDATE competitors
     SET scan_status = ?, scan_note = ?, scan_error = ?, cursor_block = ?, last_scan_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    status ?? current.scan_status,
    note ?? current.scan_note,
    error ?? current.scan_error,
    cursor ?? current.cursor_block,
    scanned ? nowSec() : current.last_scan_at,
    nowSec(),
    id,
  );
}

export function recordFunding({ competitorId, deployer, funder, txHash, blockNumber, timestamp, valueWei, kind }) {
  db.prepare(
    `INSERT INTO fundings(competitor_id, deployer, funder, tx_hash, block_number, timestamp, value_wei, kind)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(competitor_id, tx_hash, deployer) DO NOTHING`,
  ).run(competitorId, deployer, funder, txHash, blockNumber, timestamp, valueWei, kind);
  db.prepare("INSERT OR IGNORE INTO deployer_rivals(deployer, competitor_id) VALUES(?, ?)").run(deployer, competitorId);

  const existing = db.prepare("SELECT status, first_funded_at FROM deployers WHERE address = ?").get(deployer);
  if (!existing) {
    db.prepare(
      `INSERT INTO deployers(address, status, first_funded_at, note)
       VALUES(?, 'queued', ?, '')`,
    ).run(deployer, timestamp);
    return { created: true };
  }
  if (existing.first_funded_at == null || timestamp < existing.first_funded_at) {
    db.prepare("UPDATE deployers SET first_funded_at = ? WHERE address = ?").run(timestamp, deployer);
  }
  if (existing.status === "ignored") {
    db.prepare("UPDATE deployers SET status = 'queued', last_checked_at = NULL, note = '' WHERE address = ?").run(deployer);
  }
  return { created: false };
}

export function listLaunchWatchers() {
  return db
    .prepare(
      `SELECT f.deployer AS address, c.label, c.id AS competitor_id
       FROM competitors c
       CROSS JOIN fundings f INDEXED BY idx_fundings_funder
       JOIN deployers d ON d.address = f.deployer
       WHERE c.enabled = 1
         AND f.funder = c.address
         AND d.status IN ('waiting', 'queued', 'launched', 'drained')
       GROUP BY f.deployer`,
    )
    .all();
}

export function rivalForCreator(creator) {
  const address = String(creator || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(address)) return null;
  return db
    .prepare(
      `SELECT c.id, c.label, c.address
       FROM fundings f
       JOIN competitors c ON c.id = f.competitor_id AND c.enabled = 1
       WHERE f.deployer = ? AND f.funder = c.address
       LIMIT 1`,
    )
    .get(address) || null;
}

export function linkGmgnCreator(deployer, competitorId, fundedAt) {
  const address = String(deployer || "").toLowerCase();
  const rivalId = Number(competitorId) || 0;
  if (!/^0x[a-f0-9]{40}$/.test(address) || !rivalId) return;
  db.prepare("INSERT OR IGNORE INTO deployer_rivals(deployer, competitor_id) VALUES(?, ?)").run(address, rivalId);
  const existing = db.prepare("SELECT status FROM deployers WHERE address = ?").get(address);
  if (!existing) {
    db.prepare(
      `INSERT INTO deployers(address, status, first_funded_at, note)
       VALUES(?, 'launched', ?, 'GMGN funding')`,
    ).run(address, Number(fundedAt) || null);
    return;
  }
  if (existing.status === "ignored") {
    db.prepare("UPDATE deployers SET status = 'launched', note = '' WHERE address = ?").run(address);
  }
}

export function releaseLaunchEvent(address) {
  db.prepare("DELETE FROM events WHERE kind = 'launch' AND address = ?").run(String(address || "").toLowerCase());
}

export function listRivalCreators() {
  return db
    .prepare(
      `SELECT d.address, c.label, c.id AS competitor_id, c.address AS competitor_address, MIN(f.timestamp) AS funded_at
       FROM deployers d
       JOIN fundings f ON f.deployer = d.address
       JOIN competitors c ON c.id = f.competitor_id AND c.enabled = 1
       WHERE d.status != 'ignored'
       GROUP BY d.address`,
    )
    .all();
}

export function listFundingsForDeployer(address) {
  return db
    .prepare(
      `SELECT f.*, c.address AS competitor_address, c.label, c.color
       FROM fundings f JOIN competitors c ON c.id = f.competitor_id
       WHERE f.deployer = ?
       ORDER BY f.timestamp ASC`,
    )
    .all(address);
}

export function queuedDeployers(competitorId, limit) {
  return db
    .prepare(
      `SELECT d.*
       FROM deployers d
       WHERE d.status = 'queued'
         AND d.address IN (SELECT deployer FROM fundings WHERE competitor_id = ?)
       ORDER BY d.first_funded_at DESC
       LIMIT ?`,
    )
    .all(competitorId, limit);
}

const queuedCountCache = new Map();

export function countQueued(competitorId) {
  const id = Number(competitorId) || 0;
  const cached = queuedCountCache.get(id);
  if (cached && Date.now() - cached.at < 4000) return cached.n;
  const n = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS n
         FROM deployer_rivals r
         JOIN deployers d ON d.address = r.deployer
         WHERE r.competitor_id = ? AND d.status = 'queued'`,
      )
      .get(id).n,
  );
  queuedCountCache.set(id, { at: Date.now(), n });
  return n;
}

export function pageDeployers({ status = "", rivalId = 0, query = "", limit = 50, offset = 0 } = {}) {
  const where = ["d.status != 'ignored'"];
  const params = [];
  if (status) {
    where.push("d.status = ?");
    params.push(status);
  }
  if (rivalId) {
    where.push("d.address IN (SELECT deployer FROM fundings WHERE competitor_id = ?)");
    params.push(Number(rivalId));
  }
  const text = String(query || "").trim().toLowerCase();
  if (text) {
    where.push(`(
      LOWER(d.address) LIKE ?
      OR d.address IN (
        SELECT f.deployer FROM fundings f JOIN competitors c ON c.id = f.competitor_id
        WHERE LOWER(IFNULL(c.label, '')) LIKE ? OR LOWER(c.address) LIKE ?
      )
    )`);
    const like = `%${text}%`;
    params.push(like, like, like);
  }
  const whereSql = where.join(" AND ");
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM deployers d WHERE ${whereSql}`).get(...params).n);
  const rows = db
    .prepare(`SELECT * FROM deployers d WHERE ${whereSql} ORDER BY d.first_funded_at DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  const fundingByDeployer = fundingsFor(rows.map((row) => row.address));
  return {
    total,
    deployers: rows.map((deployer) => ({ ...deployer, fundings: fundingByDeployer.get(deployer.address) || [] })),
  };
}

export function listLiveDeployers() {
  return db
    .prepare(
      `SELECT address, status, first_funded_at, tx_count
       FROM deployers
       WHERE status IN ('waiting', 'queued', 'drained')
       ORDER BY first_funded_at DESC`,
    )
    .all();
}

export function listDeployerPage({ since = 0, before = 0, limit = 400, offset = 0 } = {}) {
  const clauses = ["status IN ('waiting', 'queued', 'drained')"];
  const params = [];
  if (since) {
    clauses.push("first_funded_at >= ?");
    params.push(since);
  }
  if (before) {
    clauses.push("first_funded_at < ?");
    params.push(before);
  }
  params.push(Math.max(1, Number(limit) || 1), Math.max(0, Number(offset) || 0));
  return db
    .prepare(
      `SELECT address, status, first_funded_at, tx_count
       FROM deployers
       WHERE ${clauses.join(" AND ")}
       ORDER BY first_funded_at DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params);
}

export function listHotDeployers(seconds, limit) {
  const since = nowSec() - Math.max(60, Number(seconds) || 0);
  return db
    .prepare(
      `SELECT address, status, first_funded_at, tx_count
       FROM deployers
       WHERE status IN ('waiting', 'queued', 'drained')
         AND first_funded_at > ?
       ORDER BY first_funded_at DESC
       LIMIT ?`,
    )
    .all(since, Math.max(1, Number(limit) || 1));
}

export function dueDeployers(competitorId, limit) {
  const now = nowSec();
  return db
    .prepare(
      `SELECT d.*
       FROM deployers d
       WHERE d.address IN (SELECT deployer FROM fundings WHERE competitor_id = ?)
         AND (
           d.status = 'queued'
           OR (d.status = 'waiting' AND (d.last_checked_at IS NULL OR d.last_checked_at < ?))
           OR (d.status = 'drained' AND (d.last_checked_at IS NULL OR d.last_checked_at < ?))
           OR (d.status = 'launched' AND (d.last_checked_at IS NULL OR d.last_checked_at < ?))
         )
       ORDER BY CASE d.status WHEN 'queued' THEN 0 WHEN 'waiting' THEN 1 WHEN 'drained' THEN 2 ELSE 3 END,
                d.first_funded_at DESC
       LIMIT ?`,
    )
    .all(competitorId, now - 30, now - 3 * 3600, now - 12 * 3600, limit);
}

export function markDeployer(address, fields) {
  const current = db.prepare("SELECT * FROM deployers WHERE address = ?").get(address);
  if (!current) return;
  db.prepare(
    `UPDATE deployers
     SET status = ?, eth_balance_wei = ?, balance_at = ?, tx_count = ?, last_checked_at = ?, note = ?
     WHERE address = ?`,
  ).run(
    fields.status ?? current.status,
    fields.ethBalanceWei ?? current.eth_balance_wei,
    fields.balanceAt ?? current.balance_at,
    fields.txCount ?? current.tx_count,
    fields.lastCheckedAt ?? nowSec(),
    fields.note ?? current.note,
    address,
  );
}

export function getDeployer(address) {
  return db.prepare("SELECT * FROM deployers WHERE address = ?").get(address);
}

export function tokenExists(address) {
  return db.prepare("SELECT address FROM tokens WHERE address = ?").get(address);
}

export function upsertToken(token) {
  const existing = tokenExists(token.address);
  db.prepare(
    `INSERT INTO tokens(address, deployer, name, symbol, decimals, created_at, created_tx, created_block, status, peak_liquidity_usd)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'unlisted', 0)
     ON CONFLICT(address) DO UPDATE SET
       deployer = excluded.deployer,
       name = excluded.name,
       symbol = excluded.symbol,
       decimals = excluded.decimals,
       created_at = CASE WHEN tokens.created_block = 0 AND excluded.created_block > 0 THEN excluded.created_at ELSE tokens.created_at END,
       created_tx = CASE WHEN tokens.created_block = 0 AND excluded.created_tx != '' THEN excluded.created_tx ELSE tokens.created_tx END,
       created_block = CASE WHEN tokens.created_block = 0 AND excluded.created_block > 0 THEN excluded.created_block ELSE tokens.created_block END`,
  ).run(
    token.address,
    token.deployer,
    token.name,
    token.symbol,
    token.decimals,
    token.createdAt,
    token.createdTx,
    token.createdBlock,
  );
  return { created: !existing };
}

export function listTokensForLaunchCheck() {
  return db
    .prepare(
      `SELECT address, created_tx, created_at, created_block
       FROM tokens
       WHERE IFNULL(launch_checked_at, 0) = 0
       ORDER BY created_at DESC`,
    )
    .all();
}

export function setTokenLaunch(address, launch) {
  const createdAt = Number(launch.createdAt) || 0;
  const block = Number(launch.createdBlock) || 0;
  const tx = String(launch.createdTx || "");
  const confirmed = launch.confirmed ? 1 : 0;
  db.prepare(
    `UPDATE tokens
     SET created_at = ?,
         created_block = CASE
           WHEN ? > 0 THEN ?
           WHEN ? = 1 AND ABS(IFNULL(created_at, 0) - ?) > 180 THEN 0
           ELSE created_block
         END,
         created_tx = CASE
           WHEN ? != '' THEN ?
           WHEN ? = 1 AND ABS(IFNULL(created_at, 0) - ?) > 180 THEN ''
           ELSE created_tx
         END,
         launch_checked_at = CASE WHEN ? = 1 THEN ? ELSE 0 END
     WHERE address = ?`,
  ).run(
    createdAt,
    block,
    block,
    confirmed,
    createdAt,
    tx,
    tx,
    confirmed,
    createdAt,
    confirmed,
    confirmed ? nowSec() : 0,
    String(address || "").toLowerCase(),
  );
}

export function listTokenAddresses(whereSql = "", params = []) {
  return db.prepare(`SELECT address FROM tokens ${whereSql}`).all(...params).map((row) => row.address);
}

export function listPaidBannerTargets() {
  return db
    .prepare(
      `SELECT t.address, IFNULL(t.banner_url, '') AS banner_url
       FROM tokens t
       JOIN token_paid p ON p.token_address = t.address
       GROUP BY t.address`,
    )
    .all();
}

export function listTokensForAth(limit = 20) {
  const now = nowSec();
  return db
    .prepare(
      `SELECT address FROM tokens
       WHERE ath_checked_at IS NULL
          OR (COALESCE(created_at, 0) >= ? AND ath_checked_at < ?)
          OR ath_checked_at < ?
       ORDER BY CASE WHEN ath_checked_at IS NULL THEN 0 ELSE 1 END,
                COALESCE(created_at, 0) DESC
       LIMIT ?`,
    )
    .all(now - 6 * 3600, now - 10 * 60, now - 6 * 3600, limit)
    .map((row) => row.address);
}

export function nextProfitToken(now) {
  return db
    .prepare(
      `SELECT address, symbol, created_at, created_block, profit_block, profit_checked_at
       FROM tokens
       WHERE profit_checked_at IS NULL
          OR (COALESCE(created_at, 0) >= ? AND profit_checked_at < ?)
          OR profit_checked_at < ?
       ORDER BY CASE WHEN profit_checked_at IS NULL THEN 0 ELSE 1 END,
                CASE WHEN profit_checked_at IS NULL THEN -COALESCE(created_at, 0) ELSE profit_checked_at END
       LIMIT 1`,
    )
    .get(now - 24 * 3600, now - 3 * 60, now - 15 * 60);
}

export function listProfitPairs(token) {
  return db
    .prepare("SELECT pair_address FROM token_pairs WHERE token_address = ?")
    .all(token)
    .map((row) => String(row.pair_address || "").toLowerCase())
    .filter((pair) => /^0x[a-f0-9]{40}$/.test(pair));
}

export function rememberSwapTxs(token, rows) {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO token_swaps(token_address, tx_hash, block_number) VALUES(?, ?, ?)",
  );
  db.exec("BEGIN");
  try {
    for (const row of rows) insert.run(token, row.hash, row.block);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function setProfitBlock(token, block) {
  db.prepare("UPDATE tokens SET profit_block = ? WHERE address = ?").run(block, token);
}

export function missingSwapTargets(token, limit) {
  return db
    .prepare(
      `SELECT tx_hash FROM token_swaps
       WHERE token_address = ? AND tx_to IS NULL
       ORDER BY block_number
       LIMIT ?`,
    )
    .all(token, limit)
    .map((row) => row.tx_hash);
}

export function saveSwapTarget(token, hash, to) {
  db.prepare("UPDATE token_swaps SET tx_to = ? WHERE token_address = ? AND tx_hash = ?").run(to, token, hash);
}

export function swapTargetCounts(token) {
  return db
    .prepare(
      `SELECT tx_to AS dest, COUNT(*) AS n
       FROM token_swaps
       WHERE token_address = ? AND tx_to IS NOT NULL AND tx_to != ''
       GROUP BY tx_to`,
    )
    .all(token);
}

export function listCreationSwaps() {
  return db
    .prepare(
      `SELECT s.token_address, s.tx_hash
       FROM token_swaps s
       JOIN tokens t ON t.address = s.token_address
       WHERE s.measured = 1 AND s.side IN ('buy', 'sell') AND IFNULL(s.tx_to, '') = ''
         AND NOT (IFNULL(t.created_block, 0) > 0 AND s.block_number = t.created_block)`,
    )
    .all();
}

export function nextUnmeasuredSwap(token, team) {
  const excluded = team.length ? team : ["__none__"];
  const marks = excluded.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT s.tx_hash, s.attempts
       FROM token_swaps s
       JOIN tokens t ON t.address = s.token_address
       WHERE s.token_address = ? AND s.measured = 0 AND IFNULL(s.tx_to, '') NOT IN (${marks})
         AND NOT (IFNULL(t.created_block, 0) > 0 AND s.block_number = t.created_block)
       ORDER BY s.attempts, s.block_number
       LIMIT 1`,
    )
    .get(token, ...excluded);
}

export function saveSwapMeasure(token, hash, side, wei) {
  db.prepare(
    `UPDATE token_swaps
     SET side = ?, amount_wei = ?, measured = 1, setup_checked = 1
     WHERE token_address = ? AND tx_hash = ?`,
  ).run(side, wei, token, hash);
}

export function nextSetupSwap() {
  return db
    .prepare(
      `SELECT s.token_address, s.tx_hash
       FROM token_swaps s
       JOIN tokens t ON t.address = s.token_address
       WHERE s.measured = 1 AND s.side IN ('buy', 'sell') AND IFNULL(s.setup_checked, 0) = 0
         AND NOT (IFNULL(t.created_block, 0) > 0 AND s.block_number = t.created_block)
       ORDER BY s.block_number DESC
       LIMIT 1`,
    )
    .get();
}

export function markSetupChecked(token, hash) {
  db.prepare("UPDATE token_swaps SET setup_checked = 1 WHERE token_address = ? AND tx_hash = ?").run(token, hash);
}

export function noteSwapAttempt(token, hash) {
  db.prepare("UPDATE token_swaps SET attempts = attempts + 1 WHERE token_address = ? AND tx_hash = ?").run(token, hash);
}

export function profitTotals(token, team) {
  const excluded = team.length ? team : ["__none__"];
  const marks = excluded.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT s.side, s.amount_wei
       FROM token_swaps s
       JOIN tokens t ON t.address = s.token_address
       WHERE s.token_address = ?
         AND s.measured = 1
         AND s.side IN ('buy', 'sell')
         AND IFNULL(s.tx_to, '') NOT IN (${marks})
         AND NOT (IFNULL(t.created_block, 0) > 0 AND s.block_number = t.created_block)`,
    )
    .all(token, ...excluded);
}

export function listStoredProfits() {
  return db
    .prepare(
      `SELECT address, symbol, profit_block, profit_checked_at
       FROM tokens
       WHERE profit_wei IS NOT NULL`,
    )
    .all();
}

export function saveTokenProfit(token, fields) {
  db.prepare(
    `UPDATE tokens
     SET profit_wei = ?, profit_buys = ?, profit_sells = ?, profit_block = ?, profit_checked_at = ?
     WHERE address = ?`,
  ).run(fields.wei, fields.buys, fields.sells, fields.block, fields.checkedAt, token);
}

export function setIncomeLevel(address, level) {
  db.prepare("UPDATE tokens SET income_level = ? WHERE address = ?").run(Number(level) || 0, String(address || "").toLowerCase());
}

export function setIncomeMark(address, wei) {
  db.prepare("UPDATE tokens SET income_mark = ? WHERE address = ?").run(String(wei), String(address || "").toLowerCase());
}

export function claimIncomeLine(address, previous, next) {
  const key = String(address || "").toLowerCase();
  const nextText = String(next);
  if (previous == null) {
    const result = db.prepare("UPDATE tokens SET income_mark = ? WHERE address = ? AND income_mark IS NULL").run(nextText, key);
    return Number(result.changes) > 0;
  }
  const result = db.prepare("UPDATE tokens SET income_mark = ? WHERE address = ? AND income_mark = ?").run(nextText, key, String(previous));
  return Number(result.changes) > 0;
}

function rivalDeployerSql(alias = "") {
  const column = alias ? `${alias}.deployer` : "deployer";
  return `(
    ${column} IN (SELECT address FROM competitors WHERE enabled = 1)
    OR EXISTS (
      SELECT 1 FROM deployer_rivals r
      JOIN competitors c ON c.id = r.competitor_id AND c.enabled = 1
      JOIN deployers d ON d.address = r.deployer AND d.status != 'ignored'
      WHERE r.deployer = ${column}
    )
  )`;
}

function isRivalToken(address) {
  return Boolean(
    db.prepare(`SELECT 1 AS ok FROM tokens WHERE address = ? AND ${rivalDeployerSql()} LIMIT 1`).get(String(address || "").toLowerCase()),
  );
}

export function listTokensForGmgn(limit = 4) {
  const now = nowSec();
  const fresh = now - 30 * 60;
  const soon = now - 20;
  return db
    .prepare(
      `SELECT address, created_at, gmgn_stage, gmgn_checked_at FROM tokens
       WHERE ${rivalDeployerSql()}
         AND (
           gmgn_checked_at IS NULL
           OR (COALESCE(created_at, 0) >= ? AND gmgn_checked_at < ?)
           OR (gmgn_stage IN ('new', 'bonding') AND gmgn_checked_at < ?)
           OR (COALESCE(created_at, 0) >= ? AND gmgn_checked_at < ?)
           OR gmgn_checked_at < ?
         )
       ORDER BY CASE
                  WHEN COALESCE(created_at, 0) >= ? OR gmgn_stage IN ('new', 'bonding') THEN 0
                  WHEN gmgn_checked_at IS NULL THEN 1
                  ELSE 2
                END,
                COALESCE(created_at, 0) DESC
       LIMIT ?`,
    )
    .all(fresh, soon, soon, now - 6 * 3600, now - 60, now - 6 * 3600, fresh, limit);
}

export function saveTokenGmgn(address, fields) {
  const key = String(address || "").toLowerCase();
  const current = db
    .prepare(
      `SELECT created_at, pair_created_at, gmgn_stage, gmgn_launchpad, gmgn_safety, gmgn_checked_at
       FROM tokens WHERE address = ?`,
    )
    .get(key);
  if (!current || !isRivalToken(key)) return;
  const progress = Number(fields.progress);
  const stage = fields.stage || "";
  const launchpad = fields.launchpad || "";
  const safety = fields.safety || "";
  const reason = fields.reason || "";
  const now = detectNow();
  db.prepare(
    `UPDATE tokens
     SET gmgn_stage = ?, gmgn_launchpad = ?, gmgn_progress = ?, gmgn_safety = ?, gmgn_reason = ?, gmgn_checked_at = ?
     WHERE address = ?`,
  ).run(stage, launchpad, Number.isFinite(progress) && progress > 0 ? progress : null, safety, reason, now, key);
  const meaningful = Boolean(stage || launchpad || safety);
  if (!meaningful) return;
  const first = !current.gmgn_checked_at;
  const changed = Boolean(current.gmgn_checked_at) && (
    (current.gmgn_stage || "") !== stage
    || (current.gmgn_launchpad || "") !== launchpad
    || (current.gmgn_safety || "") !== safety
  );
  if (!first && !changed) return;
  const launched = Number(current.created_at) || Number(current.pair_created_at) || 0;
  const fresh = first && launched > 0 && now - launched <= 90;
  const noticed = changed ? Number(current.gmgn_checked_at) || now : launched;
  const lag = noticed > 0 ? now - noticed : 0;
  const alert = fresh || (changed && lag <= 90);
  db.prepare(
    `INSERT INTO token_gmgn_activity(token_address, stage, launchpad, progress, safety, reason, detected_at, anchor_at, alerted)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    key,
    stage,
    launchpad,
    Number.isFinite(progress) && progress > 0 ? progress : null,
    safety,
    reason,
    now,
    noticed || now,
    alert ? 0 : 1,
  );
}

export function listPendingGmgnAlerts() {
  return db
    .prepare(
      `SELECT a.id, a.token_address, a.stage, a.launchpad, a.progress, a.safety, a.reason, a.detected_at, a.anchor_at,
              t.symbol, t.name, t.deployer, t.created_at, t.pair_created_at, t.market_cap, t.liquidity_usd,
              t.volume_24h, t.price_change_24h, t.banner_url, t.logo_url, t.pair_address, t.dextools_url, t.dexscreener_url
       FROM token_gmgn_activity a
       JOIN tokens t ON t.address = a.token_address
       WHERE a.alerted = 0
         AND ${rivalDeployerSql("t")}
       ORDER BY a.id ASC
       LIMIT 5`,
    )
    .all();
}

export function markGmgnAlerted(id) {
  const result = db.prepare("UPDATE token_gmgn_activity SET alerted = 1 WHERE id = ? AND alerted = 0").run(Number(id) || 0);
  return Number(result.changes) > 0;
}

export function releaseGmgnAlert(id) {
  db.prepare("UPDATE token_gmgn_activity SET alerted = 0 WHERE id = ?").run(Number(id) || 0);
}

export function noteMarketCap(address, cap) {
  const value = Number(cap);
  if (!(value > 0) || value > 1e12) return;
  db.prepare("UPDATE tokens SET market_cap = ?, market_at = ? WHERE address = ?").run(
    value,
    nowSec(),
    String(address || "").toLowerCase(),
  );
}

export function touchTokenMarket(address) {
  db.prepare("UPDATE tokens SET market_at = ? WHERE address = ?").run(nowSec(), String(address || "").toLowerCase());
}

export function touchSolMarket(address) {
  db.prepare("UPDATE sol_tokens SET market_at = ? WHERE address = ?").run(nowSec(), String(address || "").trim());
}

export function saveSolCap(address, cap) {
  const key = String(address || "").trim();
  const value = Number(cap);
  if (!key || !Number.isFinite(value) || !(value > 0) || value > 1e12) return { becameThin: false, becameRugged: false };
  const current = db.prepare("SELECT status, market_cap FROM sol_tokens WHERE address = ?").get(key);
  if (!current) return { becameThin: false, becameRugged: false };
  const status = capStatus(value) || current.status || "unlisted";
  const previousCap = Number(current.market_cap);
  const hadCap = Number.isFinite(previousCap) && previousCap > 0;
  const becameThin = hadCap && previousCap >= SOL_LIVE_CAP && value < SOL_LIVE_CAP && value >= SOL_THIN_CAP;
  const becameRugged = hadCap && previousCap >= SOL_THIN_CAP && value < SOL_THIN_CAP;
  db.prepare("UPDATE sol_tokens SET market_cap = ?, status = ?, market_at = ? WHERE address = ?").run(value, status, nowSec(), key);
  const at = detectNow();
  if (becameThin) db.prepare("UPDATE sol_tokens SET thin_at = ?, thin_alerted = 0 WHERE address = ?").run(at, key);
  if (becameRugged) db.prepare("UPDATE sol_tokens SET cap_rug_at = ?, cap_rug_alerted = 0 WHERE address = ?").run(at, key);
  return { becameThin, becameRugged };
}

export function saveTokenCap(address, cap) {
  const key = String(address || "").toLowerCase();
  const value = Number(cap);
  if (!key || !Number.isFinite(value) || value < 0 || value > 1e12) return "";
  const status = capStatus(value);
  if (!status) return "";
  db.prepare("UPDATE tokens SET market_cap = ?, status = ?, market_at = ? WHERE address = ?").run(value, status, nowSec(), key);
  return status;
}

export function saveTokenAth(address, ath) {
  const value = Number(ath);
  db.prepare("UPDATE tokens SET ath_market_cap = ?, ath_checked_at = ? WHERE address = ?").run(
    Number.isFinite(value) && value > 0 ? value : null,
    nowSec(),
    String(address).toLowerCase(),
  );
}

export function noteLiquidityAdded(address, addedAt = 0) {
  const key = String(address || "").toLowerCase();
  const row = db.prepare("SELECT status, liquidity_added_at FROM tokens WHERE address = ?").get(key);
  if (!row) return false;
  const stamp = Number(addedAt) || 0;
  const previous = Number(row.liquidity_added_at) || 0;
  const next = stamp > 0 && (!previous || stamp < previous) ? stamp : previous;
  db.prepare(
    `UPDATE tokens
     SET liquidity_added = 1,
         liquidity_added_at = CASE WHEN ? > 0 THEN ? ELSE liquidity_added_at END,
         status = CASE WHEN status = 'unlisted' THEN 'thin' ELSE status END
     WHERE address = ?`,
  ).run(next, next, key);
  return row.status === "unlisted";
}

export function nextAddTime(now) {
  return db.prepare(
    `SELECT * FROM tokens
     WHERE liquidity_added = 1
       AND IFNULL(liquidity_added_at, 0) = 0
       AND IFNULL(liquidity_time_block, 0) >= 0
       AND (
         IFNULL(liquidity_time_checked_at, 0) = 0
         OR liquidity_time_checked_at <= ?
       )
     ORDER BY COALESCE(liquidity_time_checked_at, 0) ASC, COALESCE(created_at, 0) DESC
     LIMIT 1`,
  ).get(now);
}

export function saveAddTime(address, block, checkedAt) {
  db.prepare("UPDATE tokens SET liquidity_time_block = ?, liquidity_time_checked_at = ? WHERE address = ?").run(
    Number(block) || 0,
    Number(checkedAt) || null,
    String(address || "").toLowerCase(),
  );
}

export function nextUnlistedLiquidity(now) {
  return db.prepare(
    `SELECT * FROM tokens
     WHERE status = 'unlisted' AND IFNULL(liquidity_added, 0) = 0
       AND (
         IFNULL(liquidity_checked_at, 0) = 0
         OR (IFNULL(created_at, 0) >= ? AND liquidity_checked_at <= ?)
         OR liquidity_checked_at <= ?
       )
     ORDER BY COALESCE(liquidity_checked_at, 0) ASC, COALESCE(created_at, 0) DESC
     LIMIT 1`,
  ).get(now - 12 * 3600, now - 90, now - 2 * 3600);
}

export function saveLiquidityCursor(address, block, done) {
  db.prepare("UPDATE tokens SET liquidity_block = ?, liquidity_checked_at = ? WHERE address = ?").run(
    Number(block) || 0,
    done ? nowSec() : null,
    String(address || "").toLowerCase(),
  );
}

export function updateTokenMarket(address, fields) {
  const current = db.prepare("SELECT peak_liquidity_usd, status FROM tokens WHERE address = ?").get(address);
  if (!current) return;
  const peak = Math.max(Number(current.peak_liquidity_usd) || 0, Number(fields.peakLiquidityUsd) || 0);
  const rawCap = fields.marketCap;
  const cap = Number(rawCap);
  const capOk = rawCap != null && rawCap !== "" && Number.isFinite(cap) && cap >= 0 && cap <= 1e12;
  const status = capOk ? capStatus(cap) : current.status || "unlisted";
  db.prepare(
    `UPDATE tokens SET
       pair_address = ?, dex = ?, price_usd = ?, liquidity_usd = ?, market_cap = ?, fdv = ?,
       volume_24h = ?, price_change_24h = ?, txns_24h = ?, txns_buys = COALESCE(?, txns_buys), txns_sells = COALESCE(?, txns_sells), txns_total = COALESCE(?, txns_total), peak_liquidity_usd = ?,
       pair_created_at = ?, status = ?, dextools_url = ?, dexscreener_url = ?, market_at = ?
     WHERE address = ?`,
  ).run(
    fields.pairAddress,
    fields.dex,
    fields.priceUsd,
    fields.liquidityUsd,
    fields.marketCap,
    fields.fdv,
    fields.volume24h,
    fields.priceChange24h,
    fields.txns24h,
    fields.txnsBuys == null ? null : fields.txnsBuys,
    fields.txnsSells == null ? null : fields.txnsSells,
    fields.txnsTotal == null ? null : fields.txnsTotal,
    peak,
    fields.pairCreatedAt,
    status,
    fields.dextoolsUrl,
    fields.dexscreenerUrl,
    nowSec(),
    address,
  );
}

export function getToken(address) {
  return db.prepare("SELECT * FROM tokens WHERE address = ?").get(address);
}

export function listTokenSwaps(token) {
  return db
    .prepare(
      `SELECT tx_hash, block_number, tx_to, side, amount_wei, measured
       FROM token_swaps WHERE token_address = ?`,
    )
    .all(String(token || "").toLowerCase());
}

export function listTokenPairAddresses(token) {
  return listBuyerPairs(token).map((pair) => pair.address);
}

export function listBuyerPairs(token) {
  return db
    .prepare(
      `SELECT pair_address, IFNULL(txns_total, 0) AS txns_total
       FROM token_pairs WHERE token_address = ?`,
    )
    .all(String(token || "").toLowerCase())
    .map((row) => ({
      address: String(row.pair_address || "").toLowerCase(),
      txns: Number(row.txns_total) || 0,
    }))
    .filter((pair) => /^0x[a-f0-9]{40}$/.test(pair.address) || /^0x[a-f0-9]{64}$/.test(pair.address));
}

export function mainTokenPair(token) {
  const address = String(token || "").toLowerCase();
  const row = db
    .prepare(
      `SELECT pair_address FROM token_pairs
       WHERE token_address = ? AND IFNULL(pair_address, '') != ''
       ORDER BY is_main DESC, IFNULL(txns_total, 0) DESC, IFNULL(liquidity_usd, 0) DESC
       LIMIT 1`,
    )
    .get(address);
  const pair = String(row?.pair_address || "").toLowerCase();
  if (/^0x[a-f0-9]{40}$/.test(pair) || /^0x[a-f0-9]{64}$/.test(pair)) return pair;
  const saved = getToken(address);
  const fallback = String(saved?.pair_address || "").toLowerCase();
  return /^0x[a-f0-9]{40}$/.test(fallback) || /^0x[a-f0-9]{64}$/.test(fallback) ? fallback : "";
}

export function setTokenLogo(address, url) {
  const logo = String(url || "").trim();
  if (!logo.startsWith("https://")) return;
  const current = db.prepare("SELECT logo_url FROM tokens WHERE address = ?").get(String(address).toLowerCase());
  if (!current) return;
  const existing = current.logo_url || "";
  if (existing.includes("cdn.dexscreener.com")) return;
  if (existing && !logo.includes("cdn.dexscreener.com")) return;
  if (existing === logo) return;
  db.prepare("UPDATE tokens SET logo_url = ? WHERE address = ?").run(logo, String(address).toLowerCase());
}

const bannerListeners = [];

export function onTokenBanner(listener) {
  bannerListeners.push(listener);
}

export function setTokenBanner(address, url) {
  const banner = String(url || "").trim();
  const key = String(address || "").toLowerCase();
  if (!banner.startsWith("https://")) return;
  const current = db.prepare("SELECT banner_url FROM tokens WHERE address = ?").get(key);
  if (!current || current.banner_url === banner) return;
  db.prepare("UPDATE tokens SET banner_url = ? WHERE address = ?").run(banner, key);
  for (const listener of bannerListeners) {
    try {
      listener(key, banner);
    } catch (error) {
      console.error("banner hook", error.message);
    }
  }
}

export function saveAlertMessage({ tokenAddress, chatId, messageId, kind, caption = "" }) {
  const token = String(tokenAddress || "").toLowerCase();
  const chat = String(chatId || "");
  const id = Number(messageId) || 0;
  if (!/^0x[a-f0-9]{40}$/.test(token) || !chat || !id) return;
  db.prepare(
    `INSERT INTO alert_messages(token_address, chat_id, message_id, kind, banner_url, caption, created_at)
     VALUES(?, ?, ?, ?, '', ?, ?)`,
  ).run(token, chat, id, kind || "launch", String(caption || ""), nowSec());
}

export function launchAlertMessages(tokenAddress) {
  return db
    .prepare("SELECT * FROM alert_messages WHERE token_address = ? AND kind = 'launch' ORDER BY id ASC")
    .all(String(tokenAddress || "").toLowerCase());
}

export function markAlertBanner(id, banner) {
  db.prepare("UPDATE alert_messages SET banner_url = ? WHERE id = ?").run(String(banner || ""), Number(id) || 0);
}

export function listTokenTouches(tokenAddress) {
  return db
    .prepare(
      `SELECT t.side, t.timestamp, t.amount, b.label AS buyer_label
       FROM buyer_trades t JOIN buyers b ON b.id = t.buyer_id
       WHERE t.token_address = ?
       ORDER BY t.timestamp ASC, t.id ASC
       LIMIT 20`,
    )
    .all(String(tokenAddress || "").toLowerCase());
}

let dayboardCache = null;

function medianSeconds(values) {
  if (!values.length) return null;
  const gaps = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  return gaps.length % 2 ? gaps[mid] : Math.round((gaps[mid - 1] + gaps[mid]) / 2);
}

export function rivalDayboard() {
  if (dayboardCache && Date.now() - dayboardCache.at < 20000) return dayboardCache.rows;
  const since = nowSec() - 24 * 3600;
  const offset = Number(getSettings().timezoneOffset);
  const zone = Number.isFinite(offset) ? offset : 9;
  const rows = db
    .prepare(
      `SELECT f.competitor_id AS rival, t.address, t.created_at, MIN(f.timestamp) AS funded_at,
              EXISTS(SELECT 1 FROM token_paid p WHERE p.token_address = t.address) AS paid
       FROM tokens t
       JOIN fundings f ON f.deployer = t.deployer
       WHERE t.created_at >= ?
       GROUP BY f.competitor_id, t.address`,
    )
    .all(since);
  const grouped = new Map();
  const tokens = new Map();
  for (const row of rows) {
    const bag = grouped.get(row.rival) || { id: row.rival, launches: 0, paid: 0, gaps: [], hours: Array(24).fill(0) };
    bag.launches += 1;
    if (Number(row.paid)) bag.paid += 1;
    const funded = Number(row.funded_at) || 0;
    const created = Number(row.created_at) || 0;
    const gap = funded && created >= funded && created - funded <= 48 * 3600 ? created - funded : null;
    if (gap != null) bag.gaps.push(gap);
    if (created) bag.hours[new Date((created + zone * 3600) * 1000).getUTCHours()] += 1;
    grouped.set(row.rival, bag);
    const address = String(row.address || "").toLowerCase();
    const seen = tokens.get(address) || { paid: 0, gap: null };
    seen.paid = seen.paid || Number(row.paid);
    if (gap != null && (seen.gap == null || gap < seen.gap)) seen.gap = gap;
    tokens.set(address, seen);
  }
  const board = [...grouped.values()].map((bag) => {
    let hour = null;
    let best = 0;
    bag.hours.forEach((count, index) => {
      if (count > best) {
        best = count;
        hour = index;
      }
    });
    return { id: bag.id, launches: bag.launches, paid: bag.paid, gap: medianSeconds(bag.gaps), hour: best ? hour : null };
  });
  const nights = [...tokens.values()];
  dayboardCache = {
    at: Date.now(),
    rows: board,
    summary: {
      launches: nights.length,
      paid: nights.filter((token) => token.paid).length,
      gap: medianSeconds(nights.map((token) => token.gap).filter((gap) => gap != null)),
    },
  };
  return board;
}

let deskCache = null;

export function overviewDesk() {
  if (deskCache && Date.now() - deskCache.at < 15000) return deskCache.desk;
  rivalDayboard();
  const summary = dayboardCache?.summary || { launches: 0, paid: 0, gap: null };
  const since = nowSec() - 24 * 3600;
  const buys = Number(db.prepare("SELECT COUNT(*) AS n FROM buyer_trades WHERE timestamp >= ?").get(since).n);
  const rivals = new Map(listCompetitors().map((rival) => [rival.id, rival]));
  const ranked = (dayboardCache?.rows || []).slice().sort((a, b) => b.launches - a.launches || a.id - b.id);
  const top = ranked.find((row) => row.launches > 0);
  const rival = top ? rivals.get(top.id) : null;
  const fresh = db
    .prepare(
      `SELECT d.address, d.first_funded_at AS at, d.eth_balance_wei AS balance, d.tx_count,
              f.value_wei AS wei, f.tx_hash, f.funder, c.label AS rival, c.color, c.id AS rival_id
       FROM deployers d
       JOIN fundings f ON f.id = (
         SELECT id FROM fundings WHERE deployer = d.address ORDER BY timestamp ASC, id ASC LIMIT 1
       )
       JOIN competitors c ON c.id = f.competitor_id
       WHERE d.status = 'waiting' AND d.first_funded_at >= ?
       ORDER BY d.first_funded_at DESC
       LIMIT 12`,
    )
    .all(since);
  const touched = db
    .prepare(
      `SELECT b.token_address AS address, y.label AS label
       FROM buyer_trades b
       JOIN buyers y ON y.id = b.buyer_id
       WHERE b.id IN (SELECT MAX(id) FROM buyer_trades GROUP BY token_address)`,
    )
    .all();
  const desk = {
    launches: summary.launches,
    paid: summary.paid,
    gap: summary.gap,
    buys,
    hot: rival
      ? { id: rival.id, label: rival.label, color: rival.color, launches: top.launches, hour: top.hour }
      : null,
    fresh,
    touched,
  };
  deskCache = { at: Date.now(), desk };
  return desk;
}

export function savePaid(event) {
  const paidAt = Number(event.paidAt) || 0;
  const amount = event.amount == null ? null : Number(event.amount);
  const silent = paidAt > 0 && paidAt < Number(event.baseline);
  const stale = paidAt > 0 && detectNow() - paidAt > 180;
  const hold = silent || stale;
  const existing = db
    .prepare("SELECT paid_at, detail, amount, alerted FROM token_paid WHERE fingerprint = ?")
    .get(event.fingerprint);
  if (!existing) {
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO token_paid(
           fingerprint, token_address, source, kind, amount, paid_at, detail, alerted, created_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.fingerprint,
        String(event.tokenAddress).toLowerCase(),
        event.source,
        event.kind,
        amount,
        paidAt || null,
        event.detail,
        hold ? 1 : 0,
        detectNow(),
      );
    return Number(result.changes) > 0 && !hold;
  }
  const same =
    Number(existing.paid_at) === paidAt &&
    existing.detail === event.detail &&
    Number(existing.amount || 0) === Number(amount || 0);
  if (same) {
    if (hold && !existing.alerted) {
      db.prepare("UPDATE token_paid SET alerted = 1 WHERE fingerprint = ?").run(event.fingerprint);
    }
    return false;
  }
  db.prepare("UPDATE token_paid SET amount = ?, paid_at = ?, detail = ?, alerted = ? WHERE fingerprint = ?").run(
    amount,
    paidAt || null,
    event.detail,
    hold ? 1 : 0,
    event.fingerprint,
  );
  return !hold;
}

export function listUnalertedPaid() {
  return db
    .prepare(
      `SELECT p.fingerprint, p.token_address, p.source, p.kind, p.amount, p.paid_at, p.detail,
              t.symbol, t.name, t.deployer, t.pair_address, t.dextools_url, t.dexscreener_url, t.banner_url,
              t.liquidity_usd, t.market_cap, t.volume_24h, t.price_change_24h, t.created_at, t.pair_created_at,
              p.created_at AS detected_at
       FROM token_paid p JOIN tokens t ON t.address = p.token_address
       WHERE p.alerted = 0
       ORDER BY p.paid_at ASC`,
    )
    .all();
}

export function markPaidAlerted(fingerprint) {
  const result = db.prepare("UPDATE token_paid SET alerted = 1 WHERE fingerprint = ? AND alerted = 0").run(fingerprint);
  return Number(result.changes) > 0;
}

export function releasePaidAlert(fingerprint) {
  db.prepare("UPDATE token_paid SET alerted = 0 WHERE fingerprint = ?").run(fingerprint);
}

export function replaceTokenPairs(tokenAddress, pairs) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM token_pairs WHERE token_address = ?").run(tokenAddress);
    const insert = db.prepare(
      `INSERT INTO token_pairs(
         pair_address, token_address, dex, label, quote_symbol, price_usd, liquidity_usd, market_cap,
         volume_24h, price_change_24h, txns_24h, txns_buys, txns_sells, txns_total, is_main, pair_created_at, status, dextools_url, dexscreener_url, updated_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const seen = new Set();
    for (const pair of pairs) {
      const key = String(pair.pairAddress || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      db.prepare("DELETE FROM token_pairs WHERE lower(pair_address) = ?").run(key);
      insert.run(
        key,
        tokenAddress,
        pair.dex,
        pair.label,
        pair.quoteSymbol,
        pair.priceUsd,
        pair.liquidityUsd,
        pair.marketCap,
        pair.volume24h,
        pair.priceChange24h,
        pair.txns24h,
        pair.txnsBuys == null ? null : pair.txnsBuys,
        pair.txnsSells == null ? null : pair.txnsSells,
        pair.txnsTotal ?? null,
        pair.isMain ? 1 : 0,
        pair.pairCreatedAt,
        pair.status,
        pair.dextoolsUrl,
        pair.dexscreenerUrl,
        nowSec(),
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function countTokensForDeployer(address) {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE deployer = ?").get(address).n);
}

export function pruneLargeFundings(maxWei) {
  const limit = BigInt(maxWei).toString();
  const rows = db
    .prepare(
      `SELECT id, competitor_id, deployer, value_wei FROM fundings
       WHERE length(value_wei) > length(?)
          OR (length(value_wei) = length(?) AND value_wei > ?)`,
    )
    .all(limit, limit, limit);
  const remove = db.prepare("DELETE FROM fundings WHERE id = ?");
  const dropPair = db.prepare("DELETE FROM deployer_rivals WHERE deployer = ? AND competitor_id = ?");
  const pairLeft = db.prepare("SELECT 1 AS ok FROM fundings WHERE competitor_id = ? AND deployer = ? LIMIT 1");
  for (const row of rows) {
    if (countTokensForDeployer(row.deployer) === 0) {
      remove.run(row.id);
      if (!pairLeft.get(row.competitor_id, row.deployer)) dropPair.run(row.deployer, row.competitor_id);
    }
  }
  const orphans = db
    .prepare(
      `SELECT d.address FROM deployers d
       WHERE NOT EXISTS (SELECT 1 FROM fundings f WHERE f.deployer = d.address)
         AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.deployer = d.address)
       LIMIT 400`,
    )
    .all();
  const removeDeployer = db.prepare("DELETE FROM deployers WHERE address = ?");
  const dropDeployerPairs = db.prepare("DELETE FROM deployer_rivals WHERE deployer = ?");
  for (const row of orphans) {
    dropDeployerPairs.run(row.address);
    removeDeployer.run(row.address);
  }
}

export function addEvent({ kind, message, competitorId, address }) {
  db.prepare(
    `INSERT INTO events(kind, message, competitor_id, address, created_at, seen) VALUES(?, ?, ?, ?, ?, 0)`,
  ).run(kind, message, competitorId ?? null, address ?? null, nowSec());
}

export function claimEvent({ kind, message, competitorId, address }) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.prepare("SELECT id FROM events WHERE kind = ? AND address = ? LIMIT 1").get(kind, address);
    if (existing) {
      db.exec("ROLLBACK");
      return false;
    }
    db.prepare(
      `INSERT INTO events(kind, message, competitor_id, address, created_at, seen) VALUES(?, ?, ?, ?, ?, 0)`,
    ).run(kind, message, competitorId ?? null, address ?? null, nowSec());
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* the transaction is already closed */
    }
    throw error;
  }
}

export function markEventsSeen() {
  db.prepare("UPDATE events SET seen = 1 WHERE seen = 0").run();
}

export function hasEvent(kind, address) {
  return Boolean(db.prepare("SELECT id FROM events WHERE kind = ? AND address = ? LIMIT 1").get(kind, address));
}

export function requeueIgnored() {
  const result = db
    .prepare("UPDATE deployers SET status = 'queued', last_checked_at = NULL, note = '' WHERE status = 'ignored'")
    .run();
  return Number(result.changes);
}

function rowsByKey(rows, key) {
  const grouped = new Map();
  for (const row of rows) {
    const bag = grouped.get(row[key]) || {};
    bag[row.status] = Number(row.n);
    grouped.set(row[key], bag);
  }
  return grouped;
}

function fundingsFor(addresses) {
  const grouped = new Map();
  const unique = [...new Set(addresses.filter(Boolean))];
  for (let index = 0; index < unique.length; index += 400) {
    const chunk = unique.slice(index, index + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT f.*, c.label, c.color, c.address AS competitor_address
         FROM fundings f JOIN competitors c ON c.id = f.competitor_id
         WHERE f.deployer IN (${marks})
         ORDER BY f.timestamp ASC`,
      )
      .all(...chunk);
    for (const funding of rows) {
      const list = grouped.get(funding.deployer) || [];
      list.push(funding);
      grouped.set(funding.deployer, list);
    }
  }
  return grouped;
}

let snapshotCountCache = null;

function loadSnapshotCounts() {
  if (snapshotCountCache && Date.now() - snapshotCountCache.at < 5000) return snapshotCountCache;
  let saved = null;
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'rivalCountCache'").get();
    saved = row ? JSON.parse(row.value) : null;
  } catch {
    saved = null;
  }
  snapshotCountCache = {
    at: Date.now(),
    deployerStatus: rowsByKey(saved?.deployers || [], "competitor_id"),
    tokenStatus: rowsByKey(saved?.tokens || [], "competitor_id"),
    trackedByRival: new Map((saved?.tracked || []).map((row) => [row.competitor_id, Number(row.n)])),
  };
  return snapshotCountCache;
}

export function refreshRivalCounts() {
  const deployers = db
    .prepare(
      `SELECT r.competitor_id, d.status, COUNT(*) AS n
       FROM deployer_rivals r
       JOIN deployers d ON d.address = r.deployer
       GROUP BY r.competitor_id, d.status`,
    )
    .all();
  const tokens = db
    .prepare(
      `SELECT r.competitor_id, t.status, COUNT(*) AS n
       FROM tokens t
       JOIN deployer_rivals r ON r.deployer = t.deployer
       GROUP BY r.competitor_id, t.status`,
    )
    .all();
  const tracked = db.prepare("SELECT competitor_id, COUNT(*) AS n FROM deployer_rivals GROUP BY competitor_id").all();
  db.prepare(
    "INSERT INTO settings(key, value) VALUES('rivalCountCache', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(JSON.stringify({ deployers, tokens, tracked }));
}

export function listSolRivals() {
  return db.prepare("SELECT * FROM sol_rivals ORDER BY id").all();
}

export function getSolRival(id) {
  return db.prepare("SELECT * FROM sol_rivals WHERE id = ?").get(id);
}

export function getSolRivalByAddress(address) {
  return db.prepare("SELECT * FROM sol_rivals WHERE address = ?").get(address);
}

export function ensureSolRival({ address, label, color, funder }) {
  const existing = getSolRivalByAddress(address);
  const nextFunder = String(funder || "").trim();
  if (existing) {
    if (nextFunder && existing.funder !== nextFunder) {
      db.prepare("UPDATE sol_rivals SET funder = ?, funder_cursor = '', funder_before = '', funder_empty = 0, updated_at = ? WHERE id = ?").run(nextFunder, nowSec(), existing.id);
      return getSolRival(existing.id);
    }
    return existing;
  }
  const ts = nowSec();
  db.prepare(
    `INSERT INTO sol_rivals(address, label, notes, color, enabled, funder, created_at, updated_at)
     VALUES(?, ?, '', ?, 1, ?, ?, ?)`,
  ).run(address, label, color || "#ffb020", nextFunder, ts, ts);
  return getSolRivalByAddress(address);
}

export function createSolRival({ address, label, notes, color, funder }) {
  const ts = nowSec();
  const result = db
    .prepare(
      `INSERT INTO sol_rivals(address, label, notes, color, enabled, funder, created_at, updated_at)
       VALUES(?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .run(address, label, notes || "", color || "#ffb020", String(funder || "").trim(), ts, ts);
  return getSolRival(Number(result.lastInsertRowid));
}

export function updateSolRival(id, fields) {
  const current = getSolRival(id);
  if (!current) return null;
  const address = fields.address || current.address;
  if (address !== current.address) {
    db.prepare("UPDATE sol_rivals SET cursor_sig = '' WHERE id = ?").run(id);
  }
  const funder = fields.funder != null ? String(fields.funder || "").trim() : current.funder || "";
  if (funder !== (current.funder || "")) {
    db.prepare("UPDATE sol_rivals SET funder_cursor = '', funder_before = '', funder_empty = 0 WHERE id = ?").run(id);
  }
  db.prepare(
    `UPDATE sol_rivals
     SET address = ?, label = ?, notes = ?, color = ?, enabled = ?, funder = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    address,
    fields.label ?? current.label,
    fields.notes ?? current.notes,
    fields.color ?? current.color,
    fields.enabled ?? current.enabled,
    funder,
    nowSec(),
    id,
  );
  return getSolRival(id);
}

export function deleteSolRival(id) {
  const mints = db.prepare("SELECT address FROM sol_tokens WHERE rival_id = ?").all(id);
  for (const row of mints) db.prepare("DELETE FROM sol_paid WHERE token_address = ?").run(row.address);
  db.prepare("DELETE FROM sol_tokens WHERE rival_id = ?").run(id);
  db.prepare("DELETE FROM sol_devs WHERE rival_id = ?").run(id);
  db.prepare("DELETE FROM sol_rivals WHERE id = ?").run(id);
}

export function setSolCursor(id, signature) {
  db.prepare("UPDATE sol_rivals SET cursor_sig = ?, seen_at = ?, updated_at = ? WHERE id = ?").run(
    signature || "",
    nowSec(),
    nowSec(),
    id,
  );
}

export function markSolSeen(id) {
  db.prepare("UPDATE sol_rivals SET seen_at = ? WHERE id = ?").run(nowSec(), id);
}

export function setSolFunderCursor(id, signature) {
  db.prepare("UPDATE sol_rivals SET funder_cursor = ?, updated_at = ? WHERE id = ?").run(signature || "", nowSec(), id);
}

export function setSolFunderProgress(id, cursor, before, empty = 0) {
  db.prepare("UPDATE sol_rivals SET funder_cursor = ?, funder_before = ?, funder_empty = ?, updated_at = ? WHERE id = ?").run(
    cursor || "",
    before || "",
    Number(empty) || 0,
    nowSec(),
    id,
  );
}

export function saveSolDev(rivalId, address, source = "funded") {
  const wallet = String(address || "").trim();
  if (!wallet) return { created: false };
  const existing = db.prepare("SELECT address, launched FROM sol_devs WHERE rival_id = ? AND address = ?").get(rivalId, wallet);
  if (existing) return { created: false, launched: Number(existing.launched) === 1 };
  db.prepare(
    "INSERT INTO sol_devs(rival_id, address, found_at, source, launched) VALUES(?, ?, ?, ?, 0)",
  ).run(rivalId, wallet, nowSec(), source || "funded");
  return { created: true, launched: false };
}

export function markSolDevLaunched(rivalId, address) {
  db.prepare("UPDATE sol_devs SET launched = 1 WHERE rival_id = ? AND address = ?").run(rivalId, address);
}

export function markKnownSolDevLaunches() {
  db.prepare(
    `UPDATE sol_devs SET launched = 1
     WHERE launched = 0
       AND EXISTS (
         SELECT 1 FROM sol_tokens t
         WHERE t.rival_id = sol_devs.rival_id AND t.dev = sol_devs.address
       )`,
  ).run();
}

export function listSolDevs() {
  return db.prepare("SELECT rival_id, address, found_at, source, launched, cursor_sig, seen_at FROM sol_devs ORDER BY found_at DESC").all();
}

export function listSolDevWatch(limit = 4) {
  return db
    .prepare(
      `SELECT d.rival_id, d.address, d.cursor_sig, d.found_at, r.label, r.enabled
       FROM sol_devs d
       JOIN sol_rivals r ON r.id = d.rival_id
       WHERE r.enabled = 1
         AND d.address NOT IN (SELECT address FROM sol_rivals)
       ORDER BY CASE WHEN d.cursor_sig = '' THEN 0 ELSE 1 END,
                CASE WHEN d.cursor_sig = '' THEN d.found_at ELSE 0 END DESC,
                COALESCE(d.seen_at, 0) ASC
       LIMIT ?`,
    )
    .all(limit);
}

export function setSolDevCursor(rivalId, address, signature) {
  db.prepare("UPDATE sol_devs SET cursor_sig = ?, seen_at = ? WHERE rival_id = ? AND address = ?").run(
    signature || "",
    nowSec(),
    rivalId,
    address,
  );
}

export function markSolBackfill(id) {
  db.prepare("UPDATE sol_rivals SET backfilled_at = ? WHERE id = ?").run(nowSec(), id);
}

export function listUnalertedSolLaunches() {
  return db
    .prepare(
      `SELECT t.address, r.label AS rival
       FROM sol_tokens t
       JOIN sol_rivals r ON r.id = t.rival_id
       WHERE t.launch_alerted = 0`,
    )
    .all();
}

export function saveSolToken(fields) {
  const address = String(fields.address || "").trim();
  const existing = db.prepare("SELECT * FROM sol_tokens WHERE address = ?").get(address);
  if (!existing) {
    db.prepare(
      `INSERT INTO sol_tokens(
         address, rival_id, dev, name, symbol, created_at, created_tx, status, launch_alerted
       ) VALUES(?, ?, ?, ?, ?, ?, ?, 'unlisted', 0)`,
    ).run(
      address,
      fields.rivalId,
      fields.dev,
      fields.name || "",
      fields.symbol || "",
      Number(fields.createdAt) || null,
      fields.createdTx || "",
    );
    return { inserted: true, token: db.prepare("SELECT * FROM sol_tokens WHERE address = ?").get(address) };
  }
  const createdAt = Number(fields.createdAt) || 0;
  db.prepare(
    `UPDATE sol_tokens
     SET name = CASE WHEN name = '' THEN ? ELSE name END,
         symbol = CASE WHEN symbol = '' THEN ? ELSE symbol END,
         created_at = CASE WHEN created_at IS NULL OR (? > 0 AND ? < created_at) THEN ? ELSE created_at END,
         created_tx = CASE WHEN created_tx = '' THEN ? ELSE created_tx END
     WHERE address = ?`,
  ).run(
    fields.name || "",
    fields.symbol || "",
    createdAt,
    createdAt,
    createdAt || existing.created_at,
    fields.createdTx || "",
    address,
  );
  return { inserted: false, token: db.prepare("SELECT * FROM sol_tokens WHERE address = ?").get(address) };
}

const SOL_LIVE_CAP = 20000;
const SOL_THIN_CAP = 3000;

export function capStatus(marketCap) {
  if (marketCap == null || marketCap === "") return "";
  const cap = Number(marketCap);
  if (!Number.isFinite(cap) || cap < 0 || cap > 1e12) return "";
  if (cap >= SOL_LIVE_CAP) return "live";
  if (cap >= SOL_THIN_CAP) return "thin";
  return "rugged";
}

const CAP_BAND_SQL = `CASE
  WHEN market_cap >= ${SOL_LIVE_CAP} THEN 'live'
  WHEN market_cap >= ${SOL_THIN_CAP} THEN 'thin'
  WHEN market_cap IS NOT NULL AND market_cap >= 0 THEN 'rugged'
  ELSE status
END`;

export function applySolCapBands() {
  db.prepare(
    `UPDATE tokens
     SET market_cap = (
       SELECT MAX(p.market_cap) FROM token_pairs p
       WHERE p.token_address = tokens.address AND p.market_cap > 0 AND p.market_cap <= 1000000000000
     )
     WHERE (market_cap IS NULL OR market_cap <= 0)
       AND EXISTS (
         SELECT 1 FROM token_pairs p
         WHERE p.token_address = tokens.address AND p.market_cap > 0 AND p.market_cap <= 1000000000000
       )`,
  ).run();
  db.prepare(`UPDATE sol_tokens SET status = ${CAP_BAND_SQL}`).run();
  db.prepare(`UPDATE tokens SET status = ${CAP_BAND_SQL}`).run();
  db.prepare(`UPDATE token_pairs SET status = ${CAP_BAND_SQL}`).run();
}

applySolCapBands();

export function updateSolMarket(address, fields) {
  const current = db.prepare("SELECT status, peak_liquidity_usd, market_cap FROM sol_tokens WHERE address = ?").get(address);
  if (!current) return { becameThin: false, becameRugged: false };
  const liquidity = Number(fields.liquidityUsd);
  const seenLiquidity = Number.isFinite(liquidity) ? liquidity : 0;
  const peak = Math.max(Number(current.peak_liquidity_usd) || 0, seenLiquidity);
  const nextCap = Number(fields.marketCap);
  const capOk = Number.isFinite(nextCap) && nextCap >= 0 && nextCap <= 1e12;
  const status = capOk ? capStatus(nextCap) : current.status || "unlisted";
  const previousCap = Number(current.market_cap);
  const hadCap = Number.isFinite(previousCap) && previousCap > 0;
  const becameThin = capOk && hadCap && previousCap >= SOL_LIVE_CAP && nextCap < SOL_LIVE_CAP && nextCap >= SOL_THIN_CAP;
  const becameRugged = capOk && hadCap && previousCap >= SOL_THIN_CAP && nextCap < SOL_THIN_CAP;
  db.prepare(
    `UPDATE sol_tokens
     SET name = CASE WHEN ? != '' THEN ? ELSE name END,
         symbol = CASE WHEN ? != '' THEN ? ELSE symbol END,
         dex = ?,
         pair_address = ?,
         price_usd = ?,
         liquidity_usd = ?,
         market_cap = ?,
         volume_24h = ?,
         price_change_24h = ?,
         txns_24h = ?,
         status = ?,
         peak_liquidity_usd = ?,
         image_url = CASE WHEN ? != '' THEN ? ELSE image_url END,
         website = CASE WHEN ? != '' THEN ? ELSE website END,
         twitter = CASE WHEN ? != '' THEN ? ELSE twitter END,
         market_at = ?
     WHERE address = ?`,
  ).run(
    fields.name || "",
    fields.name || "",
    fields.symbol || "",
    fields.symbol || "",
    fields.dex || "",
    fields.pairAddress || "",
    Number.isFinite(Number(fields.priceUsd)) ? Number(fields.priceUsd) : null,
    Number.isFinite(liquidity) ? liquidity : null,
    capOk ? nextCap : Number.isFinite(previousCap) ? previousCap : null,
    Number.isFinite(Number(fields.volume24h)) ? Number(fields.volume24h) : null,
    Number.isFinite(Number(fields.priceChange24h)) ? Number(fields.priceChange24h) : null,
    Number.isFinite(Number(fields.txns24h)) ? Number(fields.txns24h) : null,
    status,
    peak,
    fields.imageUrl || "",
    fields.imageUrl || "",
    fields.website || "",
    fields.website || "",
    fields.twitter || "",
    fields.twitter || "",
    nowSec(),
    address,
  );
  const at = detectNow();
  if (becameThin) db.prepare("UPDATE sol_tokens SET thin_at = ?, thin_alerted = 0 WHERE address = ?").run(at, address);
  if (becameRugged) db.prepare("UPDATE sol_tokens SET cap_rug_at = ?, cap_rug_alerted = 0 WHERE address = ?").run(at, address);
  return { becameThin, becameRugged };
}

export function listSolBandAlerts() {
  return db
    .prepare(
      `SELECT t.address, t.symbol, t.name, t.market_cap, t.liquidity_usd, t.price_change_24h, t.image_url,
              t.website, t.twitter, t.launch_lamports, t.rug_lamports, t.created_at, t.thin_at, t.thin_alerted,
              t.cap_rug_at, t.cap_rug_alerted, r.label AS rival
       FROM sol_tokens t
       JOIN sol_rivals r ON r.id = t.rival_id
       WHERE (t.thin_alerted = 0 AND t.thin_at IS NOT NULL)
          OR (t.cap_rug_alerted = 0 AND t.cap_rug_at IS NOT NULL)`,
    )
    .all();
}

export function markSolThinAlerted(address) {
  const result = db.prepare("UPDATE sol_tokens SET thin_alerted = 1 WHERE address = ? AND thin_alerted = 0").run(address);
  return Number(result.changes) > 0;
}

export function releaseSolThinAlert(address) {
  db.prepare("UPDATE sol_tokens SET thin_alerted = 0 WHERE address = ?").run(address);
}

export function markSolCapRugAlerted(address) {
  const result = db.prepare("UPDATE sol_tokens SET cap_rug_alerted = 1 WHERE address = ? AND cap_rug_alerted = 0").run(address);
  return Number(result.changes) > 0;
}

export function releaseSolCapRugAlert(address) {
  db.prepare("UPDATE sol_tokens SET cap_rug_alerted = 0 WHERE address = ?").run(address);
}

export function saveSolLaunchBalance(address, lamports, tx) {
  const amount = String(lamports || "");
  if (!amount) return false;
  const result = db
    .prepare(
      `UPDATE sol_tokens
       SET launch_lamports = ?, created_tx = ?
       WHERE address = ? AND launch_lamports = ''`,
    )
    .run(amount, tx || "", address);
  return Number(result.changes) > 0;
}

export function saveSolSellBalance(address, lamports) {
  const amount = String(lamports || "");
  if (!amount) return;
  db.prepare("UPDATE sol_tokens SET last_sell_lamports = ? WHERE address = ?").run(amount, address);
}

export function saveSolRugBalance(address, lamports, tx, at, alerted) {
  const amount = String(lamports || "");
  if (!amount) return false;
  const result = db
    .prepare(
      `UPDATE sol_tokens
       SET rug_lamports = ?, rug_tx = ?, rug_at = ?, rug_alerted = ?
       WHERE address = ? AND rug_lamports = ''`,
    )
    .run(amount, tx || "", Number(at) || nowSec(), alerted ? 1 : 0, address);
  return Number(result.changes) > 0;
}

export function markSolRugAlerted(address) {
  const result = db.prepare("UPDATE sol_tokens SET rug_alerted = 1 WHERE address = ? AND rug_alerted = 0").run(address);
  return Number(result.changes) > 0;
}

export function releaseSolRugAlert(address) {
  db.prepare("UPDATE sol_tokens SET rug_alerted = 0 WHERE address = ?").run(address);
}

export function markSolRugSearched(address) {
  db.prepare("UPDATE sol_tokens SET rug_tx = 'none' WHERE address = ? AND rug_lamports = '' AND rug_tx = ''").run(address);
}

export function resetSolRugBalances() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'solPnlRug'").get();
  if (row) return;
  db.prepare("UPDATE sol_tokens SET rug_lamports = '', rug_tx = '', rug_at = NULL, rug_alerted = 0, last_sell_lamports = ''").run();
  db.prepare("INSERT INTO settings(key, value) VALUES('solPnlRug', '1')").run();
}

export function listSolBalanceTargets() {
  return db
    .prepare(
      `SELECT t.address, t.dev, t.created_at, t.launch_lamports, t.rug_lamports, t.rug_tx, t.rug_alerted, t.rug_at,
              t.symbol, t.name, t.status, t.market_cap, t.market_at, t.liquidity_usd, t.price_change_24h, t.image_url,
              t.website, t.twitter, t.pair_address, r.label AS rival
       FROM sol_tokens t
       JOIN sol_rivals r ON r.id = t.rival_id
       ORDER BY COALESCE(t.created_at, 0) DESC`,
    )
    .all();
}

export function markSolLaunchAlerted(address) {
  const result = db.prepare("UPDATE sol_tokens SET launch_alerted = 1 WHERE address = ? AND launch_alerted = 0").run(address);
  return Number(result.changes) > 0;
}

export function releaseSolLaunchAlert(address) {
  db.prepare("UPDATE sol_tokens SET launch_alerted = 0 WHERE address = ?").run(address);
}

export function listSolTokenMints() {
  return db.prepare("SELECT address FROM sol_tokens").all().map((row) => row.address);
}

const DEX_PENALTY_STATUSES = new Set(["rejected", "on-hold"]);
const DEX_STUCK_SEC = 20 * 60;

function stuckPenaltyReason(paidAt, now) {
  const minutes = Math.max(1, Math.round((now - paidAt) / 60));
  return `Still processing ${minutes} min after payment. Dexscreener usually publishes within minutes, so this payment is held.`;
}

function openPenaltyWhere(alias = "") {
  const column = alias ? `${alias}.` : "";
  return `${column}cleared_at IS NULL AND (${column}status IN ('rejected', 'on-hold') OR (${column}status = 'processing' AND ${column}paid_at > 0 AND ${column}paid_at <= ?))`;
}

export function noteDexPenalty(row) {
  const chain = String(row.chain || "");
  const address = chain === "ethereum" ? String(row.address || "").toLowerCase() : String(row.address || "");
  const orderType = String(row.orderType || "");
  const status = String(row.status || "").toLowerCase();
  const paidAt = Number(row.paidAt) || 0;
  const now = detectNow();
  const penalty = DEX_PENALTY_STATUSES.has(status);
  const known = chain === "ethereum"
    ? db.prepare("SELECT symbol, name FROM tokens WHERE address = ?").get(address)
    : db.prepare("SELECT symbol, name FROM sol_tokens WHERE address = ?").get(address);
  const symbol = String(row.symbol || known?.symbol || "");
  const name = String(row.name || known?.name || "");
  const reason = String(row.reason || "") || (status === "processing" && paidAt && now - paidAt >= DEX_STUCK_SEC ? stuckPenaltyReason(paidAt, now) : "");
  const current = db
    .prepare("SELECT id, status, reason FROM dex_penalties WHERE chain = ? AND address = ? AND order_type = ? AND paid_at = ?")
    .get(chain, address, orderType, paidAt);
  if (!current) {
    const fresh = penalty && paidAt > 0 && now - paidAt <= 30 * 60;
    const info = db
      .prepare(
        `INSERT INTO dex_penalties(
           chain, address, symbol, name, order_type, status, paid_at, detected_at, reason,
           liquidity_usd, market_cap, pair_created_at, hidden, alerted
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        chain,
        address,
        symbol,
        name,
        orderType,
        status,
        paidAt,
        now,
        reason,
        row.liquidityUsd ?? null,
        row.marketCap ?? null,
        row.pairCreatedAt ?? null,
        row.hidden ? 1 : 0,
        fresh ? 0 : 1,
      );
    return { id: Number(info.lastInsertRowid), alert: fresh };
  }
  if (current.status === status) {
    if (status === "processing" && reason && reason !== current.reason) {
      db.prepare("UPDATE dex_penalties SET reason = ?, detected_at = ? WHERE id = ?").run(reason, now, current.id);
    } else if (!penalty) {
      db.prepare("UPDATE dex_penalties SET detected_at = ? WHERE id = ?").run(now, current.id);
    }
    return { id: current.id, alert: false };
  }
  const wasPenalty = DEX_PENALTY_STATUSES.has(current.status);
  const became = penalty && !wasPenalty && paidAt > 0 && now - paidAt <= 30 * 60;
  const cleared = !penalty && wasPenalty;
  db.prepare(
    `UPDATE dex_penalties
     SET status = ?, symbol = ?, name = ?, reason = ?, liquidity_usd = ?, market_cap = ?, pair_created_at = ?,
         hidden = ?, detected_at = ?, cleared_at = ?, alerted = CASE WHEN ? = 1 THEN 0 ELSE alerted END
     WHERE id = ?`,
  ).run(
    status,
    symbol,
    name,
    reason || String(row.reason || ""),
    row.liquidityUsd ?? null,
    row.marketCap ?? null,
    row.pairCreatedAt ?? null,
    row.hidden ? 1 : 0,
    now,
    cleared ? now : null,
    became ? 1 : 0,
    current.id,
  );
  return { id: current.id, alert: became };
}

export function dexHasApprovedInfo(chain, address) {
  const key = chain === "ethereum" ? String(address || "").toLowerCase() : String(address || "");
  return Boolean(
    db
      .prepare(
        `SELECT 1 AS ok FROM dex_penalties
         WHERE chain = ? AND address = ? AND status = 'approved'
           AND order_type IN ('tokenProfile', 'communityTakeover')
         LIMIT 1`,
      )
      .get(chain, key),
  );
}

export function listDexWatchAddresses(limit = 4) {
  const open = db
    .prepare(
      `SELECT chain, address FROM dex_penalties
       WHERE cleared_at IS NULL AND status IN ('processing', 'on-hold', 'rejected') AND detected_at < ?
       ORDER BY CASE status WHEN 'on-hold' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END, detected_at ASC
       LIMIT ?`,
    )
    .all(nowSec() - 90, limit);
  if (open.length >= limit) return open;
  const seen = new Set(open.map((row) => `${row.chain}:${row.address}`));
  const unsettled = db
    .prepare(
      `SELECT chain, address FROM (
         SELECT 'ethereum' AS chain, lower(token_address) AS address, MAX(paid_at) AS paid_at
         FROM token_paid
         WHERE source = 'dexscreener'
           AND kind IN ('tokenProfile', 'communityTakeover', 'tokenAd', 'trendingBarAd')
           AND (detail LIKE '%on-hold%' OR detail LIKE '%rejected%' OR detail LIKE '%processing%')
         GROUP BY lower(token_address)
         UNION ALL
         SELECT 'solana' AS chain, token_address AS address, MAX(paid_at) AS paid_at
         FROM sol_paid
         WHERE source = 'dexscreener'
           AND kind IN ('tokenProfile', 'communityTakeover', 'tokenAd', 'trendingBarAd')
           AND (detail LIKE '%on-hold%' OR detail LIKE '%rejected%' OR detail LIKE '%processing%')
         GROUP BY token_address
       )
       ORDER BY paid_at DESC
       LIMIT ?`,
    )
    .all(limit * 4);
  for (const row of unsettled) {
    if (open.length >= limit) break;
    const key = `${row.chain}:${row.address}`;
    if (seen.has(key)) continue;
    const recorded = db
      .prepare("SELECT status FROM dex_penalties WHERE chain = ? AND address = ? ORDER BY paid_at DESC LIMIT 1")
      .get(row.chain, row.address);
    if (recorded && recorded.status === "approved") continue;
    seen.add(key);
    open.push({ chain: row.chain, address: row.address });
  }
  return open;
}

export function dexPenaltyCounts() {
  const cutoff = nowSec() - DEX_STUCK_SEC;
  const solana = db
    .prepare(
      `SELECT t.rival_id AS id, COUNT(DISTINCT p.address) AS n
       FROM dex_penalties p
       JOIN sol_tokens t ON t.address = p.address
       WHERE p.chain = 'solana' AND ${openPenaltyWhere("p")}
       GROUP BY t.rival_id`,
    )
    .all(cutoff);
  const ethereum = db
    .prepare(
      `SELECT r.competitor_id AS id, COUNT(DISTINCT p.address) AS n
       FROM dex_penalties p
       JOIN tokens t ON t.address = p.address
       JOIN deployer_rivals r ON r.deployer = t.deployer
       WHERE p.chain = 'ethereum' AND ${openPenaltyWhere("p")}
       GROUP BY r.competitor_id`,
    )
    .all(cutoff);
  return {
    solana: new Map(solana.map((row) => [row.id, Number(row.n) || 0])),
    ethereum: new Map(ethereum.map((row) => [row.id, Number(row.n) || 0])),
  };
}

export function listPendingDexPenalties() {
  return db
    .prepare(
      `SELECT * FROM dex_penalties
       WHERE alerted = 0 AND status IN ('rejected', 'on-hold') AND cleared_at IS NULL
       ORDER BY id ASC LIMIT 3`,
    )
    .all();
}

export function claimDexPenalty(id) {
  return db.prepare("UPDATE dex_penalties SET alerted = 1 WHERE id = ? AND alerted = 0").run(id).changes > 0;
}

export function releaseDexPenalty(id) {
  db.prepare("UPDATE dex_penalties SET alerted = 0 WHERE id = ?").run(id);
}

export function listDexPenalties() {
  const cutoff = nowSec() - DEX_STUCK_SEC;
  return db
    .prepare(
      `SELECT id, chain, address, symbol, name, order_type, status, paid_at, detected_at, reason,
              liquidity_usd, market_cap, hidden,
              (SELECT r.competitor_id FROM tokens t
                JOIN deployer_rivals r ON r.deployer = t.deployer
                WHERE t.address = dex_penalties.address LIMIT 1) AS competitor_id,
              (SELECT t.rival_id FROM sol_tokens t WHERE t.address = dex_penalties.address) AS rival_id
       FROM dex_penalties
       WHERE ${openPenaltyWhere()}
       ORDER BY detected_at DESC
       LIMIT 200`,
    )
    .all(cutoff);
}

export function listRecentSolMints(since) {
  return db
    .prepare("SELECT address FROM sol_tokens WHERE COALESCE(created_at, 0) >= ? ORDER BY created_at DESC")
    .all(since)
    .map((row) => row.address);
}

export function solPaidBaseline() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'solPaidBaseline'").get();
  const saved = Number(row?.value) || 0;
  if (saved) return saved;
  const now = nowSec();
  db.prepare("INSERT INTO settings(key, value) VALUES('solPaidBaseline', ?)").run(String(now));
  return now;
}

export function saveSolPaid(event) {
  const paidAt = Number(event.paidAt) || 0;
  const amount = event.amount == null ? null : Number(event.amount);
  const silent = paidAt > 0 && paidAt < Number(event.baseline);
  const stale = paidAt > 0 && detectNow() - paidAt > 180;
  const hold = silent || stale;
  const address = String(event.tokenAddress || "").trim();
  const existing = db.prepare("SELECT paid_at, detail, amount, alerted FROM sol_paid WHERE fingerprint = ?").get(event.fingerprint);
  if (!existing) {
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO sol_paid(
           fingerprint, token_address, source, kind, amount, paid_at, detail, alerted, created_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(event.fingerprint, address, event.source, event.kind, amount, paidAt || null, event.detail, hold ? 1 : 0, detectNow());
    return Number(result.changes) > 0 && !hold;
  }
  return false;
}

export function listUnalertedSolPaid() {
  return db
    .prepare(
      `SELECT p.*, t.symbol, t.name, t.dev, t.pair_address, t.liquidity_usd, t.market_cap, t.volume_24h,
              t.price_change_24h, t.image_url, t.website, t.twitter, t.created_at, r.label AS rival
       FROM sol_paid p
       JOIN sol_tokens t ON t.address = p.token_address
       JOIN sol_rivals r ON r.id = t.rival_id
       WHERE p.alerted = 0
       ORDER BY p.paid_at ASC`,
    )
    .all();
}

export function markSolPaidAlerted(fingerprint) {
  const result = db.prepare("UPDATE sol_paid SET alerted = 1 WHERE fingerprint = ? AND alerted = 0").run(fingerprint);
  return Number(result.changes) > 0;
}

export function releaseSolPaidAlert(fingerprint) {
  db.prepare("UPDATE sol_paid SET alerted = 0 WHERE fingerprint = ?").run(fingerprint);
}

export function solSnapshot() {
  const rivals = listSolRivals();
  const devsByRival = new Map();
  for (const dev of listSolDevs()) {
    const list = devsByRival.get(dev.rival_id) || [];
    list.push({
      address: dev.address,
      found_at: dev.found_at,
      source: dev.source,
      launched: dev.launched,
    });
    devsByRival.set(dev.rival_id, list);
  }
  const counts = new Map(
    db
      .prepare("SELECT rival_id, COUNT(*) AS n, MAX(created_at) AS last_launch FROM sol_tokens GROUP BY rival_id")
      .all()
      .map((row) => [row.rival_id, row]),
  );
  const penalties = dexPenaltyCounts().solana;
  const paidRows = db.prepare("SELECT * FROM sol_paid ORDER BY paid_at DESC").all();
  const paidByToken = new Map();
  for (const payment of paidRows) {
    const list = paidByToken.get(payment.token_address) || [];
    list.push(payment);
    paidByToken.set(payment.token_address, list);
  }
  const tokens = db
    .prepare(
      `SELECT t.*, r.label AS rival, r.color AS rival_color
       FROM sol_tokens t
       JOIN sol_rivals r ON r.id = t.rival_id
       ORDER BY COALESCE(t.created_at, 0) DESC`,
    )
    .all()
    .map((token) => ({ ...token, payments: paidByToken.get(token.address) || [] }));
  return {
    rivals: rivals.map((rival) => {
      const count = counts.get(rival.id) || {};
      return {
        ...rival,
        tokens: count.n || 0,
        lastLaunch: count.last_launch || 0,
        devs: devsByRival.get(rival.id) || [],
        penalties: penalties.get(rival.id) || 0,
      };
    }),
    tokens,
  };
}

function breathe() {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function snapshot(onStep = () => {}) {
  onStep(8, "Reading rival counts");
  await breathe();
  const { deployerStatus, tokenStatus, trackedByRival } = loadSnapshotCounts();
  const dayboard = new Map(rivalDayboard().map((row) => [row.id, row]));
  const penalties = dexPenaltyCounts().ethereum;
  const competitors = listCompetitors().map((competitor) => {
    const wallets = deployerStatus.get(competitor.id) || {};
    const launched = tokenStatus.get(competitor.id) || {};
    const tokens = Object.values(launched).reduce((sum, count) => sum + count, 0);
    return {
      ...competitor,
      waiting: wallets.waiting || 0,
      queued: wallets.queued || 0,
      live: launched.live || 0,
      thin: launched.thin || 0,
      rugged: launched.rugged || 0,
      unlisted: launched.unlisted || 0,
      tokens,
      penalties: penalties.get(competitor.id) || 0,
      tracked: trackedByRival.get(competitor.id) || 0,
      day: dayboard.get(competitor.id) || { launches: 0, paid: 0, gap: null, hour: null },
    };
  });

  onStep(22, "Reading funded wallets");
  await breathe();
  const deployerRows = db
    .prepare(
      `SELECT * FROM deployers
       WHERE status != 'ignored'
       ORDER BY CASE status WHEN 'waiting' THEN 0 WHEN 'queued' THEN 1 WHEN 'launched' THEN 2 ELSE 3 END,
                first_funded_at DESC
       LIMIT 2000`,
    )
    .all();
  onStep(40, "Reading tokens");
  await breathe();
  const tokenRows = db.prepare("SELECT * FROM tokens ORDER BY COALESCE(pair_created_at, created_at) DESC").all();
  const fundingByDeployer = fundingsFor([
    ...deployerRows.map((deployer) => deployer.address),
    ...tokenRows.map((token) => token.deployer),
  ]);
  const deployers = deployerRows.map((deployer) => ({
    ...deployer,
    fundings: fundingByDeployer.get(deployer.address) || [],
  }));

  onStep(58, "Reading pools and payments");
  await breathe();
  const pairRows = db.prepare("SELECT * FROM token_pairs").all();
  const pairsByToken = new Map();
  for (const pair of pairRows) {
    const list = pairsByToken.get(pair.token_address) || [];
    list.push(pair);
    pairsByToken.set(pair.token_address, list);
  }

  const paidRows = db.prepare("SELECT * FROM token_paid ORDER BY paid_at DESC").all();
  const paidByToken = new Map();
  for (const payment of paidRows) {
    const list = paidByToken.get(payment.token_address) || [];
    list.push(payment);
    paidByToken.set(payment.token_address, list);
  }

  const gmgnRows = db.prepare("SELECT * FROM token_gmgn_activity ORDER BY detected_at ASC, id ASC").all();
  const gmgnByToken = new Map();
  for (const activity of gmgnRows) {
    const list = gmgnByToken.get(activity.token_address) || [];
    list.push(activity);
    gmgnByToken.set(activity.token_address, list);
  }

  onStep(74, "Matching tokens to rivals");
  await breathe();
  const tokens = tokenRows.map((token) => ({
    ...token,
    fundings: fundingByDeployer.get(token.deployer) || [],
    pairs: pairsByToken.get(token.address) || [],
    payments: paidByToken.get(token.address) || [],
    gmgnActivity: gmgnByToken.get(token.address) || [],
  }));

  onStep(88, "Reading recent alerts");
  await breathe();
  const events = db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 40").all();
  const unseen = Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE seen = 0").get().n);
  const counts = {
    rivals: competitors.length,
    waiting: Number(db.prepare("SELECT COUNT(*) AS n FROM deployers WHERE status = 'waiting'").get().n),
    queued: Number(db.prepare("SELECT COUNT(*) AS n FROM deployers WHERE status = 'queued'").get().n),
    drained: Number(db.prepare("SELECT COUNT(*) AS n FROM deployers WHERE status = 'drained'").get().n),
    ignored: Number(db.prepare("SELECT COUNT(*) AS n FROM deployers WHERE status = 'ignored'").get().n),
    live: Number(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE status = 'live'").get().n),
    thin: Number(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE status = 'thin'").get().n),
    rugged: Number(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE status = 'rugged'").get().n),
    unlisted: Number(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE status = 'unlisted'").get().n),
    tokens: Number(db.prepare("SELECT COUNT(*) AS n FROM tokens").get().n),
    buyers: Number(db.prepare("SELECT COUNT(*) AS n FROM buyers").get().n),
    liquidity: Number(db.prepare("SELECT COALESCE(SUM(liquidity_usd), 0) AS n FROM tokens WHERE status = 'live'").get().n),
    unseen,
  };

  onStep(92, "Reading settings and Solana");
  await breathe();
  const settings = getSettings();
  const etherscanKeys = parseApiKeys(settings.etherscanApiKey);
  const preview = etherscanKeys.slice(0, 4).map((key) => `${key.slice(0, 3)}…${key.slice(-4)}`);
  const extra = etherscanKeys.length > preview.length ? ` +${etherscanKeys.length - preview.length} more` : "";
  const body = {
    competitors,
    desk: overviewDesk(),
    buyers: listBuyers(),
    buyerTradeCount: Number(db.prepare("SELECT COUNT(*) AS n FROM buyer_trades").get().n),
    deployers,
    tokens,
    penalties: listDexPenalties(),
    events,
    counts,
    settings: {
      ...settings,
      etherscanApiKey: "",
      etherscanKeyCount: etherscanKeys.length,
      etherscanApiKeySet: etherscanKeys.length > 0,
      etherscanApiKeyHint: preview.length ? `${preview.join(", ")}${extra}` : "",
      telegramBotToken: "",
      telegramBotTokenSet: Boolean(settings.telegramBotToken),
      telegramUpdateOffset: undefined,
      activityBotToken: "",
      activityBotTokenSet: Boolean(settings.activityBotToken),
      activityUpdateOffset: undefined,
      trendBotToken: "",
      trendBotTokenSet: Boolean(settings.trendBotToken),
      trendUpdateOffset: undefined,
      incomeBotToken: "",
      incomeBotTokenSet: Boolean(settings.incomeBotToken),
      incomeUpdateOffset: undefined,
      reportBotToken: "",
      reportBotTokenSet: Boolean(settings.reportBotToken),
      reportUpdateOffset: undefined,
      buyerBotToken: "",
      buyerBotTokenSet: Boolean(settings.buyerBotToken),
      buyerUpdateOffset: undefined,
      solBotToken: "",
      solBotTokenSet: Boolean(settings.solBotToken),
      solUpdateOffset: undefined,
      liveSeenBlock: undefined,
    },
    telegramChats: listTelegramChats().map((chat) => ({
      name: chat.name || chat.username || "Teammate",
      username: chat.username,
    })),
    activityChats: listActivityChats().map((chat) => ({
      name: chat.name || chat.username || "Teammate",
      username: chat.username,
    })),
    trendChats: listTrendChats().map((chat) => ({
      name: chat.name || chat.username || "Teammate",
      username: chat.username,
    })),
    incomeChats: listIncomeChats().map((chat) => ({
      name: chat.name || chat.username || "Teammate",
      username: chat.username,
    })),
    reportChats: listReportChats().map((chat) => ({
      name: chat.name || chat.username || "Teammate",
      username: chat.username,
    })),
    buyerChats: listBuyerChats().map((chat) => ({
      name: chat.name || chat.username || "Teammate",
      username: chat.username,
    })),
    solChats: listSolChats().map((chat) => ({
      name: chat.name || chat.username || "Teammate",
      username: chat.username,
    })),
    solana: solSnapshot(),
  };
  onStep(100, "Ready");
  return body;
}

export function deployerDetail(address) {
  const deployer = getDeployer(address);
  if (!deployer) return null;
  const fundings = listFundingsForDeployer(address);
  const tokens = db.prepare("SELECT * FROM tokens WHERE deployer = ? ORDER BY created_at DESC").all(address);
  return { deployer, fundings, tokens };
}

export { normalizeAddress };
