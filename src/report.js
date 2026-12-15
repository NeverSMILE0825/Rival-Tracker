import {
  claimSetting,
  getSettings,
  listBuyers,
  listCompetitors,
  listLivePairsSince,
  livePairCoverage,
  reportLaunches,
  reportPaid,
  reportTokens,
  reportTrades,
  saveSettings,
} from "./db.js";
import { narrativeKeys } from "./narrative.js";
import { sendTelegram } from "./telegram.js";
import { formatEth, formatKst, sleep, zonedUnix } from "./util.js";

const ZONE = 9;
const CLOCK_RPCS = ["https://ethereum.publicnode.com", "https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MARKS = { hour: "reportHourMark", day: "reportDayMark", week: "reportWeekMark", month: "reportMonthMark" };

let started = false;
const logged = new Map();
let chainClock = { at: 0, unix: 0 };

function pad(value) {
  return String(value).padStart(2, "0");
}

function parts(unix) {
  const date = new Date((Number(unix) + ZONE * 3600) * 1000);
  return {
    y: date.getUTCFullYear(),
    m: date.getUTCMonth() + 1,
    d: date.getUTCDate(),
    h: date.getUTCHours(),
    min: date.getUTCMinutes(),
    dow: date.getUTCDay(),
  };
}

function dayStart(unix) {
  const when = parts(unix);
  return zonedUnix(`${when.y}-${pad(when.m)}-${pad(when.d)}`, 0, 0, 0, ZONE);
}

function hourStart(unix) {
  const shifted = Number(unix) + ZONE * 3600;
  return shifted - (shifted % 3600) - ZONE * 3600;
}

function monthStart(year, month) {
  return zonedUnix(`${year}-${pad(month)}-01`, 0, 0, 0, ZONE);
}

function dateKey(unix) {
  const when = parts(unix);
  return `${when.y}-${pad(when.m)}-${pad(when.d)}`;
}

function clockDay(unix) {
  const when = parts(unix);
  return `${pad(when.m)}/${pad(when.d)}`;
}

function clockHour(unix) {
  const when = parts(unix);
  return `${pad(when.h)}:${pad(when.min)}`;
}

export function closedPeriods(unix) {
  const now = Number(unix) || 0;
  const hourOpen = hourStart(now);
  const hourFrom = hourOpen - 3600;
  const today = dayStart(now);
  const when = parts(now);
  const periods = [
    {
      kind: "hour",
      from: hourFrom,
      to: hourOpen,
      key: `${dateKey(hourFrom)}-${pad(parts(hourFrom).h)}`,
      due: now - hourOpen <= 15 * 60,
    },
    {
      kind: "day",
      from: today - 86400,
      to: today,
      key: dateKey(today - 86400),
      due: when.h === 0 && when.min < 45,
    },
  ];
  if (when.dow === 1 && when.h === 0 && when.min < 45) {
    periods.push({
      kind: "week",
      from: today - 7 * 86400,
      to: today,
      key: dateKey(today - 7 * 86400),
      due: true,
    });
  }
  if (when.d === 1 && when.h === 0 && when.min < 45) {
    const previous = when.m === 1 ? { y: when.y - 1, m: 12 } : { y: when.y, m: when.m - 1 };
    periods.push({
      kind: "month",
      from: monthStart(previous.y, previous.m),
      to: today,
      key: `${previous.y}-${pad(previous.m)}`,
      due: true,
    });
  }
  return periods;
}

async function chainNow() {
  if (chainClock.unix && Date.now() - chainClock.at < 60_000) return chainClock.unix;
  for (const url of CLOCK_RPCS) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] }),
        signal: AbortSignal.timeout(8000),
      });
      const payload = await response.json();
      const stamp = Number(BigInt(payload?.result?.timestamp || "0x0"));
      if (stamp > 0) {
        chainClock = { at: Date.now(), unix: stamp };
        return stamp;
      }
    } catch {
      // The next endpoint may still have the chain clock.
    }
  }
  return chainClock.unix || 0;
}

function rewindFastClock(settings, unix) {
  const hourOpen = hourStart(unix);
  const closed = hourOpen - 3600;
  const hourKey = `${dateKey(closed)}-${pad(parts(closed).h)}`;
  const today = dayStart(unix);
  const patch = {};
  if (settings.reportHourMark && settings.reportHourMark > hourKey) patch.reportHourMark = hourKey;
  if (settings.reportDayMark && settings.reportDayMark >= dateKey(today)) patch.reportDayMark = dateKey(today - 86400);
  if (!Object.keys(patch).length) return settings;
  const saved = saveSettings(patch);
  console.log("report clock", patch.reportHourMark || settings.reportHourMark, patch.reportDayMark || settings.reportDayMark);
  return saved;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
}

function sane(value, ceiling) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > ceiling) return 0;
  return number;
}

function exactMoney(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 1e12) return "";
  if (number >= 1e9) return `$${(number / 1e9).toFixed(2)}B`;
  if (number >= 1e6) return `$${(number / 1e6).toFixed(2)}M`;
  if (number >= 1e3) return `$${(number / 1e3).toFixed(2)}K`;
  if (number >= 0.01) return `$${number.toFixed(2)}`;
  return `$${number.toPrecision(2)}`;
}

function money(value) {
  const number = sane(value, 1e12);
  if (!number) return "";
  if (number >= 1e9) return `$${trim(number / 1e9)}B`;
  if (number >= 1e6) return `$${trim(number / 1e6)}M`;
  if (number >= 1e3) return `$${trim(number / 1e3)}K`;
  if (number >= 1) return `$${number.toFixed(2)}`;
  return `$${number.toPrecision(2)}`;
}

function trim(value) {
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function move(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) > 1e6) return "";
  const sign = number > 0 ? "+" : "";
  const digits = Math.abs(number) >= 100 ? 0 : 1;
  return `${sign}${number.toFixed(digits)}%`;
}

function profitEth(wei) {
  try {
    const value = BigInt(wei || "0");
    if (value <= 0n) return 0;
    return Number(value) / 1e18;
  } catch {
    return 0;
  }
}

function symbol(token) {
  const text = String(token.symbol || "").trim();
  return text || String(token.address || "").slice(0, 8);
}

function rivalsOf(token) {
  if (Array.isArray(token.rivals) && token.rivals.length) return token.rivals.join(", ");
  return token.rival || "";
}

function statusWord(status) {
  const text = String(status || "").trim();
  if (!text) return "";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function venue(token) {
  const pad = String(token.gmgn_launchpad || "").trim();
  if (pad) return pad;
  const dex = String(token.dex || "").toLowerCase();
  const known = { v2: "Uniswap V2", v3: "Uniswap V3", v4: "Uniswap V4", uniswap: "Uniswap" };
  return known[dex] || "";
}

function paidMark(row) {
  if (row.source === "dextools" && row.kind === "nitro") return "⚡ Dextools Nitro";
  if (row.source === "dextools") return "🟣 Dextools";
  if (row.kind === "boost") return "🚀 Dexscreener boost";
  return "🟢 Dexscreener";
}

function mergeLaunches(rows) {
  const tokens = new Map();
  for (const row of rows) {
    const address = String(row.address || "").toLowerCase();
    const found = tokens.get(address);
    if (!found) {
      tokens.set(address, { ...row, address, rivals: row.rival ? [row.rival] : [] });
      continue;
    }
    if (row.rival && !found.rivals.includes(row.rival)) found.rivals.push(row.rival);
  }
  return [...tokens.values()];
}

function top(rows, count, score) {
  return rows
    .map((row) => ({ row, score: score(row) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || symbol(a.row).localeCompare(symbol(b.row)))
    .slice(0, count)
    .map((item) => item.row);
}

function tokenLine(token, detail) {
  const who = rivalsOf(token);
  const state = statusWord(token.status);
  const added = Number(token.liquidity_added_at) || 0;
  const parts = [
    `$${esc(symbol(token))}`,
    who ? esc(who) : "",
    detail,
    state ? esc(state) : "",
    added ? `Added ${formatKst(added, ZONE)} UTC+9` : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

function hotNames(from, to) {
  const pairs = listLivePairsSince(from).filter((pair) => Number(pair.createdAt) < to);
  const groups = new Map();
  for (const pair of pairs) {
    for (const key of narrativeKeys(pair.name, pair.symbol)) {
      const group = groups.get(key) || { key, count: 0, symbols: [] };
      group.count += 1;
      const shown = String(pair.symbol || "").trim();
      if (shown && !group.symbols.includes(shown) && group.symbols.length < 4) group.symbols.push(shown);
      groups.set(key, group);
    }
  }
  const coverage = livePairCoverage();
  return {
    rows: [...groups.values()].filter((group) => group.count >= 2).sort((a, b) => b.count - a.count).slice(0, 5),
    pairs: pairs.length,
    partial: Boolean(coverage.oldest) && coverage.oldest > from + 3600,
    oldest: coverage.oldest,
  };
}

function headline(tokens, paid, trades) {
  const live = tokens.filter((token) => token.status === "live").length;
  return `🚀 ${tokens.length} launched · 💚 ${live} still live · 💸 ${paid.length} paid · 👛 ${trades.length} watched trades`;
}

function statusMix(tokens) {
  const marks = { Live: "🟢", Thin: "🟡", Rugged: "🔴", Unlisted: "⚪" };
  const counts = new Map();
  for (const token of tokens) {
    const word = statusWord(token.status) || "Unknown";
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([word, count]) => `${marks[word] || "🔸"} ${word} ${count}`)
    .join(" · ");
}

function rivalLines(tokens, paid, rivals) {
  const byRival = new Map();
  for (const rival of rivals) {
    if (Number(rival.enabled) === 0) continue;
    byRival.set(rival.label, { label: rival.label, launches: 0, live: 0, paid: 0 });
  }
  for (const token of tokens) {
    for (const label of token.rivals) {
      const bag = byRival.get(label) || { label, launches: 0, live: 0, paid: 0 };
      bag.launches += 1;
      if (token.status === "live") bag.live += 1;
      byRival.set(label, bag);
    }
  }
  for (const row of paid) {
    for (const label of String(row.rival || "").split(",").map((item) => item.trim()).filter(Boolean)) {
      const bag = byRival.get(label);
      if (bag) bag.paid += 1;
    }
  }
  return [...byRival.values()].sort((a, b) => b.launches - a.launches || a.label.localeCompare(b.label));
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

function signedEth(wei) {
  const value = typeof wei === "bigint" ? wei : 0n;
  if (value === 0n) return "0 ETH";
  const negative = value < 0n;
  return `${negative ? "-" : "+"}${formatEth((negative ? -value : value).toString())} ETH`;
}

function buyerLines(trades, buyers) {
  const byBuyer = new Map();
  const off = new Set();
  for (const buyer of buyers) {
    if (Number(buyer.enabled) === 0) {
      off.add(buyer.id);
      continue;
    }
    byBuyer.set(buyer.id, { label: buyer.label || "Buyer", buys: 0, sells: 0, net: 0n });
  }
  for (const trade of trades) {
    if (off.has(trade.buyerId)) continue;
    const bag = byBuyer.get(trade.buyerId) || { label: trade.buyer || "Buyer", buys: 0, sells: 0, net: 0n };
    const wei = tradeWei(trade);
    if (trade.side === "sell") {
      bag.sells += 1;
      bag.net -= wei;
    } else {
      bag.buys += 1;
      bag.net += wei;
    }
    byBuyer.set(trade.buyerId, bag);
  }
  return [...byBuyer.values()].sort((a, b) => b.buys + b.sells - (a.buys + a.sells) || a.label.localeCompare(b.label));
}

function buyerText(buyer, withState) {
  const mark = buyer.net > 0n ? "📈" : buyer.net < 0n ? "📉" : "➖";
  const state = withState ? "🟢 active · " : "";
  return `${mark} ${esc(buyer.label)} · ${state}${buyer.buys} buys + ${buyer.sells} sells · ${signedEth(buyer.net)}`;
}

function tradeLeaders(trades, known) {
  const counts = new Map();
  for (const trade of trades) {
    const address = String(trade.address || "").toLowerCase();
    if (!address) continue;
    const bag = counts.get(address) || { address, symbol: trade.symbol, buys: 0, sells: 0 };
    if (trade.side === "sell") bag.sells += 1;
    else bag.buys += 1;
    counts.set(address, bag);
  }
  return [...counts.values()]
    .sort((a, b) => b.buys + b.sells - (a.buys + a.sells))
    .slice(0, 5)
    .map((row) => ({ ...row, token: known.get(row.address) }));
}

function venues(tokens) {
  const counts = new Map();
  for (const token of tokens) {
    const name = venue(token) || "Unknown venue";
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
}

function title(period) {
  if (period.kind === "hour") return `🕐 <b>HOUR</b> · ${clockDay(period.from)} ${clockHour(period.from)}–${clockHour(period.to)} UTC+9`;
  if (period.kind === "day") return `📅 <b>DAY</b> · ${clockDay(period.from)} UTC+9`;
  if (period.kind === "week") return `📆 <b>WEEK</b> · ${clockDay(period.from)}–${clockDay(period.to - 1)} UTC+9`;
  const when = parts(period.from);
  return `🗓 <b>MONTH</b> · ${MONTHS[when.m - 1]} ${when.y} UTC+9`;
}

function pushSection(lines, heading, rows) {
  if (!rows.length) return;
  lines.push("", `<b>${heading}</b>`, ...rows);
}

function pack(lines) {
  const messages = [];
  let bag = [];
  let size = 0;
  for (const line of lines) {
    const extra = line.length + 1;
    if (bag.length && size + extra > 3600) {
      messages.push(bag.join("\n").trim());
      bag = [];
      size = 0;
    }
    bag.push(line);
    size += extra;
  }
  if (bag.length) messages.push(bag.join("\n").trim());
  return messages.filter(Boolean);
}

export function renderReport(period) {
  const launches = mergeLaunches(reportLaunches(period.from, period.to));
  const paid = reportPaid(period.from, period.to);
  const trades = reportTrades(period.from, period.to);
  const traded = reportTokens(trades.map((trade) => trade.address));
  const known = new Map();
  for (const token of [...launches, ...traded]) known.set(String(token.address || "").toLowerCase(), token);
  const limit = period.kind === "hour" ? 4 : 5;
  const rivals = rivalLines(launches, paid, listCompetitors());
  const buyers = buyerLines(trades, listBuyers());
  const names = hotNames(period.from, period.to);
  const lines = [title(period), headline(launches, paid, trades)];
  const mix = statusMix(launches);
  if (mix) lines.push(mix);
  if (!launches.length && !paid.length && !trades.length && !names.rows.length) {
    lines.push("", "🌙 Quiet window. No launches, paid listings, or watched trades.");
    return pack(lines);
  }

  const longReport = period.kind === "day" || period.kind === "week" || period.kind === "month";
  if (longReport) {
    pushSection(lines, "👥 Rivals", rivals.map((rival) => (
      rival.launches
        ? `🟢 ${esc(rival.label)} · active · ${rival.launches} launched · ${rival.live} still live${rival.paid ? ` · ${rival.paid} paid` : ""}`
        : `⚪ ${esc(rival.label)} · quiet · no launches`
    )));
    const activeBuyers = buyers.filter((buyer) => buyer.buys + buyer.sells > 0);
    const quietBuyers = buyers.filter((buyer) => buyer.buys + buyer.sells === 0).map((buyer) => buyer.label);
    pushSection(lines, "👛 Buyers", [
      ...activeBuyers.map((buyer) => buyerText(buyer, true)),
      quietBuyers.length ? `⚪ Quiet · ${esc(quietBuyers.join(", "))}` : "",
    ].filter(Boolean));
  } else {
    const working = rivals.filter((rival) => rival.launches > 0);
    const quiet = rivals.length - working.length;
    pushSection(lines, "👥 Rivals", [
      ...working.map((rival) => `🟢 ${esc(rival.label)} · ${rival.launches} launched · ${rival.live} still live${rival.paid ? ` · ${rival.paid} paid` : ""}`),
      quiet ? `⚪ ${quiet} quiet` : "",
    ].filter(Boolean));
    const activeBuyers = buyers.filter((buyer) => buyer.buys + buyer.sells > 0).slice(0, 6);
    pushSection(lines, "👛 Buyers", activeBuyers.map((buyer) => buyerText(buyer, false)));
  }

  if (period.kind === "week" || period.kind === "month") {
    const survivors = launches.filter((token) => token.status === "live").sort((a, b) => Number(a.launched) - Number(b.launched)).slice(0, 5);
    pushSection(lines, "🌱 Long live", survivors.map((token) => tokenLine(token, `launched ${clockDay(token.launched)} ${clockHour(token.launched)} · MC ${exactMoney(token.market_cap) || "—"} · ATH ${money(token.ath_market_cap) || "—"}`)));
    pushSection(lines, "💰 Top income", top(launches, limit, (token) => profitEth(token.profit_wei)).map((token) => tokenLine(token, `+${formatEth(token.profit_wei)} ETH · ${Number(token.profit_buys) || 0} buys + ${Number(token.profit_sells) || 0} sells · MC ${exactMoney(token.market_cap) || "—"}`)));
    pushSection(lines, "🚀 Biggest runs", top(launches, limit, (token) => sane(token.ath_market_cap, 1e12)).map((token) => tokenLine(token, `ATH ${money(token.ath_market_cap)} · now ${exactMoney(token.market_cap) || "—"}`)));
  } else {
    pushSection(lines, "🚀 Pumps", top(launches, limit, (token) => {
      const change = Number(token.price_change_24h);
      return Number.isFinite(change) && change > 0 && change < 1e6 ? change : 0;
    }).map((token) => tokenLine(token, `${move(token.price_change_24h)} in 24h · MC ${exactMoney(token.market_cap) || "—"}`)));
    pushSection(lines, "💰 Income", top(launches, limit, (token) => profitEth(token.profit_wei)).map((token) => tokenLine(token, `+${formatEth(token.profit_wei)} ETH · ${Number(token.profit_buys) || 0} buys + ${Number(token.profit_sells) || 0} sells`)));
    pushSection(lines, "🔄 Most swaps", top(launches, limit, (token) => sane(token.txns_24h, 1e8)).map((token) => tokenLine(token, `${Math.round(sane(token.txns_24h, 1e8))} swaps in 24h · MC ${exactMoney(token.market_cap) || "—"}`)));
    pushSection(lines, "🏔️ High ATH", top(launches, limit, (token) => sane(token.ath_market_cap, 1e12)).map((token) => tokenLine(token, `ATH ${money(token.ath_market_cap)} · now ${exactMoney(token.market_cap) || "—"}`)));
  }

  const leaders = tradeLeaders(trades, known);
  pushSection(lines, "📊 Watched trading", leaders.map((row) => {
    const who = row.token ? rivalsOf(row.token) : "";
    return [`$${esc(row.symbol || row.address.slice(0, 8))}`, who ? esc(who) : "", `${row.buys} buys + ${row.sells} sells`].filter(Boolean).join(" · ");
  }));
  pushSection(lines, "🏷️ Where they launched", venues(launches).map(([name, count]) => `${esc(name)} · ${count}`));

  const paidRows = paid.slice(0, 8).map((row) => [paidMark(row), row.symbol ? `$${esc(row.symbol)}` : "", row.rival ? esc(row.rival) : ""].filter(Boolean).join(" · "));
  if (paid.length > 8) paidRows.push(`and ${paid.length - 8} more`);
  pushSection(lines, "💸 Dex paid", paidRows);

  const trendRows = names.rows.map((group) => `${esc(group.key)} · ${group.count} new pairs${group.symbols.length ? ` · ${esc(group.symbols.map((item) => `$${item}`).join(" "))}` : ""}`);
  if (names.partial && names.rows.length) trendRows.push(`Dextools history on hand starts ${clockDay(names.oldest)}, so this is not the full window.`);
  pushSection(lines, "🔥 Hot names", trendRows);
  if (period.kind === "hour" || period.kind === "day") {
    lines.push("", "ℹ️ Pumps, swaps, and ATH use the latest 24h figures.");
  }
  return pack(lines);
}

async function sendReport(text) {
  await sendTelegram(text, { bot: "report", buttons: { inline_keyboard: [] }, report: true });
}

export function startReportWatch() {
  if (started) return;
  started = true;
  console.log("Report bot sends the hour, day, week, and month writeups");
  const loop = async () => {
    while (true) {
      try {
        const unix = await chainNow();
        if (!unix) throw new Error("report clock is waiting for the chain");
        const settings = rewindFastClock(getSettings(), unix);
        if (settings.reportAlerts === "1" && String(settings.reportBotToken || "").trim()) {
          for (const period of closedPeriods(unix)) {
            if (!period.due) continue;
            const messages = renderReport(period);
            if (!claimSetting(MARKS[period.kind], period.key)) continue;
            try {
              for (const text of messages) await sendReport(text);
              console.log("report", period.kind, period.key);
            } catch (error) {
              console.error("report", period.kind, period.key, "kept", error.message);
            }
          }
        }
      } catch (error) {
        const key = String(error.message || "report");
        const last = logged.get(key) || 0;
        if (Date.now() - last > 5 * 60 * 1000) {
          logged.set(key, Date.now());
          console.error("report", key);
        }
      }
      await sleep(20000);
    }
  };
  loop();
}
