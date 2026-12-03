import { claimIncomeLine, getSettings, getToken, saveSettings, setIncomeMark } from "./db.js";
import { notifyIncome } from "./telegram.js";

const LEGACY = [0n, 500000000000000000n, 1000000000000000000n, 3000000000000000000n, 5000000000000000000n, 10000000000000000000n];
const LINE_KEYS = ["incomeEth1", "incomeEth2", "incomeEth3", "incomeEth4", "incomeEth5"];

let baselining = false;

export function beginIncomeBaseline() {
  baselining = true;
}

export function finishIncomeBaseline() {
  baselining = false;
  if (getSettings().incomeReady !== "1") saveSettings({ incomeReady: "1" });
}

export function parseIncomeEth(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d+(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ""] = raw.split(".");
  if (whole.length > 6) return null;
  const wei = BigInt(whole) * 10n ** 18n + BigInt((frac + "000000000000000000").slice(0, 18));
  if (wei < 100000000000000n || wei > 100000n * 10n ** 18n) return null;
  const label = `${whole.replace(/^0+(?=\d)/, "") || "0"}${frac.replace(/0+$/, "") ? `.${frac.replace(/0+$/, "")}` : ""}`;
  return { wei, label };
}

export function incomeLines(settings) {
  const lines = [];
  for (const key of LINE_KEYS) {
    const line = parseIncomeEth(settings[key]);
    if (!line) return { error: "Income lines must be ETH amounts from 0.0001 to 100000." };
    lines.push(line);
  }
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].wei <= lines[i - 1].wei) {
      return { error: "Each income line must be higher than the one before it." };
    }
  }
  return { lines };
}

function highestLine(weiText, lines) {
  let value = 0n;
  try {
    value = BigInt(weiText || "0");
  } catch {
    return null;
  }
  let best = null;
  for (const line of lines) {
    if (value > line.wei) best = line;
  }
  return best;
}

function savedMark(token) {
  if (token.income_mark != null && token.income_mark !== "") {
    try {
      return BigInt(token.income_mark);
    } catch {
      return 0n;
    }
  }
  if (token.income_level == null || token.income_level === "") return null;
  const index = Number(token.income_level);
  if (!Number.isInteger(index) || index < 0 || index >= LEGACY.length) return 0n;
  return LEGACY[index];
}

export function noteIncome(address) {
  try {
    const ready = getSettings().incomeReady === "1";
    if (baselining && ready) return;
    const settings = getSettings();
    const parsed = incomeLines(settings);
    if (parsed.error) return;
    const token = getToken(address);
    if (!token || token.profit_wei == null) return;
    const best = highestLine(token.profit_wei, parsed.lines);
    const mark = best ? best.wei : 0n;
    const previous = savedMark(token);
    if (!ready) {
      if (previous !== mark) setIncomeMark(token.address, mark);
      return;
    }
    const saved = previous == null ? 0n : previous;
    if (mark <= saved) {
      if (previous == null) setIncomeMark(token.address, mark);
      return;
    }
    if (!String(settings.incomeBotToken || "").trim()) return;
    if (!claimIncomeLine(token.address, previous, mark)) return;
    if (!best) return;
    notifyIncome(token, best.label).catch((error) => {
      console.error("income alert", token.symbol || token.address, error.message);
    });
  } catch (error) {
    console.error("income", error.message);
  }
}
