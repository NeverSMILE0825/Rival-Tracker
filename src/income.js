import { getSettings, getToken, saveSettings, setIncomeLevel } from "./db.js";
import { notifyIncome } from "./telegram.js";

const LEVELS = [5n * 10n ** 17n, 10n ** 18n, 3n * 10n ** 18n, 5n * 10n ** 18n, 10n * 10n ** 18n];
const LABELS = ["0.5", "1", "3", "5", "10"];

let baselining = false;

export function beginIncomeBaseline() {
  baselining = true;
}

export function finishIncomeBaseline() {
  baselining = false;
  if (getSettings().incomeReady !== "1") saveSettings({ incomeReady: "1" });
}

function reached(weiText) {
  let value = 0n;
  try {
    value = BigInt(weiText || "0");
  } catch {
    return 0;
  }
  let index = 0;
  for (let i = 0; i < LEVELS.length; i += 1) {
    if (value > LEVELS[i]) index = i + 1;
  }
  return index;
}

export function noteIncome(address) {
  try {
    const ready = getSettings().incomeReady === "1";
    if (baselining && ready) return;
    const token = getToken(address);
    if (!token || token.profit_wei == null) return;
    const level = reached(token.profit_wei);
    const previous = token.income_level == null || token.income_level === "" ? null : Number(token.income_level);
    if (!ready) {
      if (previous !== level) setIncomeLevel(token.address, level);
      return;
    }
    const saved = previous == null ? 0 : previous;
    if (level <= saved) {
      if (previous == null) setIncomeLevel(token.address, level);
      return;
    }
    if (!String(getSettings().incomeBotToken || "").trim()) return;
    setIncomeLevel(token.address, level);
    notifyIncome(token, LABELS[level - 1]).catch((error) => {
      console.error("income alert", token.symbol || token.address, error.message);
    });
  } catch (error) {
    console.error("income", error.message);
  }
}
