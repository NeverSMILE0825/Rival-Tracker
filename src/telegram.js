import {
  buyerTokenPosition,
  getSettings,
  getToken,
  launchAlertMessages,
  mainTokenPair,
  tokenLaunchpad,
  listBuyerChats,
  listCompetitors,
  listFundingsForDeployer,
  listActivityChats,
  listIncomeChats,
  listReportChats,
  listSolChats,
  listTelegramChats,
  listTrendChats,
  markAlertBanner,
  onTokenBanner,
  removeActivityChat,
  removeBuyerChat,
  removeIncomeChat,
  removeReportChat,
  removeSolChat,
  removeTelegramChat,
  removeTrendChat,
  saveActivityChat,
  saveAlertMessage,
  saveBuyerChat,
  saveIncomeChat,
  saveReportChat,
  saveSettings,
  saveSolChat,
  saveTelegramChat,
  saveTrendChat,
} from "./db.js";
import { lookupLaunchMarket, lookupTradeCap } from "./market.js";
import { renderAlertCard } from "./card.js";
import { detectNow } from "./clock.js";
import { formatEth, formatKst, formatSwapAmount, nowSec, sleep } from "./util.js";

const CLOCK_SKEW_SEC = 120;

function within(work, ms) {
  return Promise.race([work, sleep(ms).then(() => null)]);
}

export async function notifyLaunch(launch) {
  try {
    const settings = getSettings();
    if (settings.telegramAlerts !== "1") return "skip";
    const pooledAt = Number(launch.pooledAt) || 0;
    if (!pooledAt) return "skip";
    const since = Number(settings.telegramSince) || 0;
    const stored = getToken(launch.address);
    const launchedAt = Number(stored?.created_at) || Number(launch.launchedAt) || pooledAt;
    if (settings.fastMode === "1" && !launch.fast) return "skip";
    if (!since || pooledAt + CLOCK_SKEW_SEC < since) return "skip";
    const detectedAt = Number(launch.detectedAt) || detectNow();
    if (detectedAt - pooledAt > 15 * 60) return "skip";
    const storedAddedAt = Number(stored?.liquidity_added_at) || 0;
    if (launchedAt && detectedAt - launchedAt > 15 * 60 && !(storedAddedAt && detectedAt - storedAddedAt <= 15 * 60)) return "skip";
    const hasPool = Number(stored?.liquidity_added) === 1 || Boolean(stored?.pair_address) || Boolean(launch.market?.pairAddress) || Number(launch.market?.liquidityUsd) > 0;
    if (!hasPool) return "skip";
    const found = launch.market || (await within(lookupLaunchMarket(launch.address).catch(() => null), 700));
    const market = await withLiveCap(launch.address, found);
    const links = tokenLinks(launch.address, launch.deployer, market);
    const when = launchedAt || market?.pairCreatedAt || 0;
    const addedAt = await addedAtFor(launch.address);
    const text = caption({
      emoji: "🚀",
      title: "NEW LAUNCH",
      symbol: launch.symbol,
      name: launch.name,
      market,
      age: ageLabel(when),
      eventAt: when,
      addedAt,
      detectedAt,
      rank: market?.rank,
      rival: launch.rival || "unknown",
      address: launch.address,
      links,
    });
    const photoBuffer = await within(
      cardImage({
        symbol: launch.symbol,
        name: launch.name,
        bannerUrl: market?.imageUrl || "",
        logoUrl: market?.logoUrl || logoUrl(launch.address),
        marketCap: market?.marketCap,
        liquidityUsd: market?.liquidityUsd,
        volume24h: market?.volume24h,
        priceChange24h: market?.priceChange24h,
        ageLabel: ageLabel(when),
        createdLabel: eventStamp(when),
        rank: market?.rank,
      }).catch(() => null),
      2200,
    );
    await sendTelegram(text, {
      photo: market?.imageUrl || market?.logoUrl || logoUrl(launch.address),
      photoBuffer,
      buttons: linkButtons(links),
      tokenAddress: launch.address,
      alertKind: "launch",
    });
    return "sent";
  } catch (error) {
    console.error("telegram", error.message);
    return "fail";
  }
}

export async function notifyPaid(payment) {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return false;
  if (!String(settings.activityBotToken || "").trim()) return false;
  const fundings = listFundingsForDeployer(payment.deployer);
  const rival = fundings[0]?.label || rivalLabel(payment.deployer);
  let pairAddress = payment.pair_address || "";
  let dextoolsUrl = payment.dextools_url || "";
  let dexscreenerUrl = payment.dexscreener_url || "";
  let looked = null;
  if (!pairAddress) {
    looked = await within(lookupLaunchMarket(payment.token_address).catch(() => null), 700);
    pairAddress = looked?.pairAddress || "";
    dextoolsUrl = looked?.dextoolsUrl || dextoolsUrl;
    dexscreenerUrl = looked?.dexscreenerUrl || dexscreenerUrl;
  }
  const links = tokenLinks(payment.token_address, payment.deployer, {
    pairAddress,
    dextoolsUrl,
    dexscreenerUrl,
    website: looked?.website || "",
    twitter: looked?.twitter || "",
  });
  const kind = paidKind(payment);
  const live = await withLiveCap(payment.token_address, looked || payment);
  const when = Number(payment.paid_at) || Number(payment.pair_created_at) || Number(payment.created_at) || 0;
  const detectedAt = Number(payment.detected_at) || detectNow();
  const addedAt = await addedAtFor(payment.token_address);
  const text = caption({
    emoji: kind.emoji,
    title: kind.title,
    detail: payment.detail,
    symbol: payment.symbol,
    name: payment.name,
    market: {
      ...payment,
      ...live,
      marketCap: live.marketCap ?? payment.market_cap,
      liquidityUsd: live.liquidityUsd ?? payment.liquidity_usd,
      volume24h: live.volume24h ?? payment.volume_24h,
      priceChange24h: live.priceChange24h ?? payment.price_change_24h,
    },
    age: ageLabel(when),
    eventAt: when,
    addedAt,
    detectedAt,
    rank: payment.rank,
    rival,
    address: payment.token_address,
    links,
  });
  const photoBuffer = await within(
    cardImage({
      symbol: payment.symbol,
      name: payment.name,
      bannerUrl: looked?.imageUrl || payment.banner_url || "",
      logoUrl: looked?.logoUrl || logoUrl(payment.token_address),
      marketCap: live.marketCap ?? payment.market_cap,
      liquidityUsd: looked?.liquidityUsd ?? payment.liquidity_usd,
      volume24h: looked?.volume24h ?? payment.volume_24h,
      priceChange24h: looked?.priceChange24h ?? payment.price_change_24h,
      ageLabel: ageLabel(when),
      createdLabel: eventStamp(when),
      rank: payment.rank,
    }).catch(() => null),
    2200,
  );
  const photo = looked?.imageUrl || payment.banner_url || looked?.logoUrl || logoUrl(payment.token_address);
  await sendTelegram(text, {
    photo,
    photoBuffer,
    buttons: linkButtons(links),
    bot: "activity",
  });
  return true;
}

function solLinks(mint) {
  const address = String(mint || "").trim();
  return {
    dexscreener: `https://dexscreener.com/solana/${address}`,
    dextools: `https://www.dextools.io/app/en/solana/token/${address}`,
    gmgn: `https://gmgn.ai/sol/token/${address}`,
    solscan: `https://solscan.io/token/${address}`,
  };
}

function exactSol(lamports) {
  let value = 0n;
  try {
    value = BigInt(lamports || "0");
  } catch {
    return "";
  }
  if (value < 0n) return "";
  const whole = value / 1000000000n;
  const frac = (value % 1000000000n).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

function solPnl(launchLamports, rugLamports) {
  if (!launchLamports || !rugLamports) return "";
  let launch = 0n;
  let rug = 0n;
  try {
    launch = BigInt(launchLamports);
    rug = BigInt(rugLamports);
  } catch {
    return "";
  }
  const delta = rug - launch;
  const text = exactSol(delta < 0n ? -delta : delta);
  if (!text) return "";
  if (delta > 0n) return `+${text}`;
  if (delta < 0n) return `-${text}`;
  return "0";
}

export async function notifySolLaunch(token) {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return false;
  if (!String(settings.solBotToken || "").trim()) return false;
  if (!destinationChats(settings, TELEGRAM_BOTS.solana).length) return false;
  const since = Number(settings.solSince) || 0;
  const launchedAt = Number(token.created_at) || 0;
  if (!since || launchedAt + CLOCK_SKEW_SEC < since) return false;
  const detectedAt = Number(token.detected_at) || detectNow();
  if (launchedAt && detectedAt - launchedAt > 15 * 60) return false;
  const links = solLinks(token.address);
  if (token.website) links.website = token.website;
  if (token.twitter) links.twitter = token.twitter;
  const text = caption({
    emoji: "🚀",
    title: "NEW LAUNCH",
    note: "Solana",
    sol: token.launch_lamports ? `${exactSol(token.launch_lamports)} at launch` : "",
    symbol: token.symbol,
    name: token.name,
    market: {
      marketCap: token.market_cap,
      liquidityUsd: token.liquidity_usd,
      priceChange24h: token.price_change_24h,
    },
    age: ageLabel(launchedAt),
    eventAt: launchedAt,
    detectedAt,
    rival: token.rival,
    address: token.address,
    links,
  });
  await sendTelegram(text, {
    photo: token.image_url || "",
    buttons: linkButtons(links),
    bot: "solana",
  });
  return true;
}

export async function notifySolRug(token) {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return false;
  if (!String(settings.solBotToken || "").trim()) return false;
  if (!destinationChats(settings, TELEGRAM_BOTS.solana).length) return false;
  const since = Number(settings.solSince) || 0;
  const ruggedAt = Number(token.rug_at) || 0;
  if (!since || ruggedAt + CLOCK_SKEW_SEC < since) return false;
  const detectedAt = Number(token.detected_at) || detectNow();
  if (!ruggedAt || detectedAt - ruggedAt > 15 * 60) return false;
  const links = solLinks(token.address);
  if (token.website) links.website = token.website;
  if (token.twitter) links.twitter = token.twitter;
  const text = caption({
    emoji: "🔻",
    title: "RUGGED",
    note: "Solana",
    sol: token.rug_lamports ? `${exactSol(token.rug_lamports)} after rug` : "",
    pnl: solPnl(token.launch_lamports, token.rug_lamports),
    symbol: token.symbol,
    name: token.name,
    market: {
      marketCap: token.market_cap,
      liquidityUsd: token.liquidity_usd,
      priceChange24h: token.price_change_24h,
    },
    age: ageLabel(ruggedAt),
    eventAt: ruggedAt,
    detectedAt,
    rival: token.rival,
    address: token.address,
    links,
  });
  await sendTelegram(text, {
    photo: token.image_url || "",
    buttons: linkButtons(links),
    bot: "solana",
  });
  return true;
}

export async function notifySolStatus(token, band) {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return false;
  if (!String(settings.solBotToken || "").trim()) return false;
  if (!destinationChats(settings, TELEGRAM_BOTS.solana).length) return false;
  const since = Number(settings.solSince) || 0;
  const at = Number(band === "thin" ? token.thin_at : token.cap_rug_at) || 0;
  if (!since || !at || at + CLOCK_SKEW_SEC < since) return false;
  const detectedAt = Number(token.detected_at) || detectNow();
  if (detectedAt - at > 15 * 60) return false;
  const links = solLinks(token.address);
  if (token.website) links.website = token.website;
  if (token.twitter) links.twitter = token.twitter;
  const text = caption({
    emoji: band === "thin" ? "🟡" : "🔻",
    title: band === "thin" ? "THIN" : "RUGGED",
    detail: band === "thin" ? "Market cap under $20K" : "Market cap under $3K",
    note: "Solana",
    sol: band === "rugged" && token.rug_lamports ? `${exactSol(token.rug_lamports)} after rug` : "",
    pnl: band === "rugged" ? solPnl(token.launch_lamports, token.rug_lamports) : "",
    symbol: token.symbol,
    name: token.name,
    market: {
      marketCap: token.market_cap,
      liquidityUsd: token.liquidity_usd,
      priceChange24h: token.price_change_24h,
    },
    age: ageLabel(at),
    eventAt: at,
    detectedAt,
    rival: token.rival,
    address: token.address,
    links,
  });
  await sendTelegram(text, {
    photo: token.image_url || "",
    buttons: linkButtons(links),
    bot: "solana",
  });
  return true;
}

export async function notifySolPaid(payment) {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return false;
  if (!String(settings.solBotToken || "").trim()) return false;
  if (!destinationChats(settings, TELEGRAM_BOTS.solana).length) return false;
  const since = Number(settings.solSince) || 0;
  const when = Number(payment.paid_at) || Number(payment.created_at) || 0;
  if (!since || when + CLOCK_SKEW_SEC < since) return false;
  const links = solLinks(payment.token_address);
  if (payment.website) links.website = payment.website;
  if (payment.twitter) links.twitter = payment.twitter;
  const kind = paidKind(payment);
  const detectedAt = detectNow();
  const text = caption({
    emoji: kind.emoji,
    title: kind.title,
    detail: payment.detail,
    note: "Solana",
    symbol: payment.symbol,
    name: payment.name,
    market: {
      marketCap: payment.market_cap,
      liquidityUsd: payment.liquidity_usd,
      volume24h: payment.volume_24h,
      priceChange24h: payment.price_change_24h,
    },
    age: ageLabel(when),
    eventAt: when,
    detectedAt,
    rival: payment.rival,
    address: payment.token_address,
    links,
  });
  await sendTelegram(text, {
    photo: payment.image_url || "",
    buttons: linkButtons(links),
    bot: "solana",
  });
  return true;
}

export async function notifyGmgn(activity) {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return false;
  if (!String(settings.activityBotToken || "").trim()) return false;
  const address = String(activity.token_address || "").toLowerCase();
  const launched = Number(activity.created_at) || Number(activity.pair_created_at) || 0;
  const detectedAt = Number(activity.detected_at) || detectNow();
  const anchor = Number(activity.anchor_at) || 0;
  const eventAt = anchor && detectedAt - anchor <= 90 ? anchor : detectedAt;
  const addedAt = await addedAtFor(address);
  const market = await withLiveCap(address, activity);
  const fundings = listFundingsForDeployer(activity.deployer);
  const links = tokenLinks(address, activity.deployer, {
    pairAddress: activity.pair_address,
    dextoolsUrl: activity.dextools_url,
    dexscreenerUrl: activity.dexscreener_url,
  });
  links.gmgn = /^0x[a-f0-9]{40}$/.test(address) ? `https://gmgn.ai/eth/token/${address}` : "";
  const text = caption({
    emoji: activity.safety === "unsafe" ? "🔴" : activity.safety === "safe" ? "🟢" : "🟡",
    title: "GMGN",
    detail: gmgnDetail(activity),
    note: String(activity.reason || "").trim().slice(0, 180),
    symbol: activity.symbol,
    name: activity.name,
    market,
    age: ageLabel(launched),
    eventAt,
    addedAt,
    detectedAt,
    rival: fundings[0]?.label || rivalLabel(activity.deployer),
    address,
    links,
  });
  const photoBuffer = await within(
    cardImage({
      symbol: activity.symbol,
      name: activity.name,
      bannerUrl: activity.banner_url || "",
      logoUrl: activity.logo_url || logoUrl(address),
      marketCap: market.marketCap ?? activity.market_cap,
      liquidityUsd: activity.liquidity_usd,
      volume24h: activity.volume_24h,
      priceChange24h: activity.price_change_24h,
      ageLabel: ageLabel(launched),
      createdLabel: eventStamp(eventAt),
    }).catch(() => null),
    2200,
  );
  await sendTelegram(text, {
    photo: activity.banner_url || activity.logo_url || logoUrl(address),
    photoBuffer,
    buttons: linkButtons(links),
    bot: "activity",
  });
  return true;
}

export async function notifyIncome(token, line) {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return false;
  if (!String(settings.incomeBotToken || "").trim()) return false;
  const address = String(token.address || "").toLowerCase();
  const created = incomeCreatedAt(token);
  const incomeAt = nowSec();
  const addedAt = await addedAtFor(address);
  const liveCap = await withLiveCap(address, token);
  const links = tokenLinks(address, token.deployer, {
    pairAddress: token.pair_address,
    dextoolsUrl: token.dextools_url,
    dexscreenerUrl: token.dexscreener_url,
  });
  links.gmgn = /^0x[a-f0-9]{40}$/.test(address) ? `https://gmgn.ai/eth/token/${address}` : "";
  const status = incomeStatus(token.status);
  const venue = incomeVenue(token);
  const buys = Number(token.profit_buys) || 0;
  const sells = Number(token.profit_sells) || 0;
  const move = signedChange(token.price_change_24h);
  const gap = created ? afterCreation(incomeAt - created) : "";
  const where = [status, venue].filter(Boolean).map((part) => esc(part)).join(" · ");
  const text = [
    `💰 <b>INCOME</b> · over ${esc(line)} ETH`,
    `$${bold(token.symbol || "TOKEN")}${token.name ? ` — ${esc(token.name)}` : ""}`,
    where ? `${statusEmoji(token.status)} ${where}` : "",
    `📈 +${esc(formatEth(token.profit_wei))} ETH · 🛒 ${buys} ${buys === 1 ? "buy" : "buys"} + ${sells} ${sells === 1 ? "sell" : "sells"}`,
    `💰 MC ${exactMoney(liveCap.marketCap ?? token.market_cap)} · 💧 Liq ${money(token.liquidity_usd)}${move ? ` · 📈 24h ${move}` : ""}`,
    created ? `🕐 Created ${eventStamp(created)}` : "",
    addedAt ? `💧 Added ${eventStamp(addedAt)}` : "",
    `💵 Income ${eventStamp(incomeAt)}${gap ? ` · ${gap}` : ""}`,
    `👤 ${esc(incomeRival(token.deployer))}`,
    `📋 <code>${esc(address)}</code>`,
    linkLine(links) ? `🔗 ${linkLine(links)}` : "",
  ].filter(Boolean).join("\n");
  const photoBuffer = await within(
    cardImage({
      symbol: token.symbol,
      name: token.name,
      bannerUrl: token.banner_url || "",
      logoUrl: token.logo_url || logoUrl(address),
      marketCap: liveCap.marketCap ?? token.market_cap,
      liquidityUsd: token.liquidity_usd,
      volume24h: token.volume_24h,
      priceChange24h: token.price_change_24h,
      ageLabel: ageLabel(created),
      createdLabel: eventStamp(created || incomeAt),
    }).catch(() => null),
    2200,
  );
  await sendTelegram(text, {
    photo: token.banner_url || token.logo_url || logoUrl(address),
    photoBuffer,
    buttons: linkButtons(links),
    bot: "income",
  });
  return true;
}

function incomeCreatedAt(token) {
  const created = Number(token.created_at) || 0;
  const pair = Number(token.pair_created_at) || 0;
  const block = Number(token.created_block) || 0;
  if (created > 0 && block > 0) return created;
  if (created > 0 && (!pair || created <= pair)) return created;
  return pair || created || 0;
}

function incomeStatus(status) {
  const text = String(status || "").trim();
  if (!text) return "";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function statusEmoji(status) {
  const key = String(status || "").toLowerCase();
  if (key === "live") return "🟢";
  if (key === "thin") return "🟡";
  if (key === "rugged") return "🔴";
  if (key === "unlisted") return "⚪";
  return "🔸";
}

function incomeVenue(token) {
  const pad = String(token.gmgn_launchpad || "").trim();
  if (pad) return pad;
  const dex = String(token.dex || "").toLowerCase();
  const known = { v2: "Uniswap V2", v3: "Uniswap V3", v4: "Uniswap V4", uniswap: "Uniswap" };
  if (known[dex]) return known[dex];
  return dex ? dex.charAt(0).toUpperCase() + dex.slice(1) : "";
}

function incomeRival(deployer) {
  const labels = [...new Set(listFundingsForDeployer(deployer).map((row) => row.label).filter(Boolean))];
  if (labels.length) return labels.join(", ");
  return rivalLabel(deployer);
}

function gmgnDetail(activity) {
  const names = { new: "New", bonding: "Almost bonded", migrated: "Migrated" };
  const stage = names[activity.stage] || "";
  const percent = Math.round((Number(activity.progress) || 0) * 100);
  const stageText = stage && activity.stage !== "migrated" && percent > 0 && percent < 100 ? `${stage} ${percent}%` : stage;
  const safety = { safe: "Safe", unknown: "Unknown", unsafe: "Unsafe" }[activity.safety] || "";
  return [stageText, activity.launchpad, safety].filter(Boolean).join(" · ");
}

const TELEGRAM_BOTS = {
  launch: {
    tokenKey: "telegramBotToken",
    chatKey: "telegramChatId",
    list: listTelegramChats,
    remove: removeTelegramChat,
    label: "launch bot",
  },
  activity: {
    tokenKey: "activityBotToken",
    chatKey: "activityChatId",
    list: listActivityChats,
    remove: removeActivityChat,
    label: "activity bot",
  },
  trend: {
    tokenKey: "trendBotToken",
    chatKey: "trendChatId",
    list: listTrendChats,
    remove: removeTrendChat,
    label: "trend bot",
  },
  income: {
    tokenKey: "incomeBotToken",
    chatKey: "incomeChatId",
    list: listIncomeChats,
    remove: removeIncomeChat,
    label: "income bot",
  },
  report: {
    tokenKey: "reportBotToken",
    chatKey: "reportChatId",
    list: listReportChats,
    remove: removeReportChat,
    label: "report bot",
  },
  solana: {
    tokenKey: "solBotToken",
    chatKey: "solChatId",
    list: listSolChats,
    remove: removeSolChat,
    label: "SOL Rival Tracker",
  },
};

export async function sendTelegram(text, override = {}) {
  const settings = getSettings();
  const bot = TELEGRAM_BOTS[override.bot] || TELEGRAM_BOTS.launch;
  const token = String(override.token || settings[bot.tokenKey] || "").trim();
  const explicit = String(override.chatId || "").trim();
  const chatIds = explicit ? [explicit] : destinationChats(settings, bot);
  if (!token || !chatIds.length) throw new Error(`Add a ${bot.label} token and a chat id first.`);
  const buttons = override.buttons === undefined ? sampleButtons() : override.buttons;
  const captionText = override.report ? textWithinLimit(text, 4000) : captionWithinLimit(text);
  let sent = 0;
  let lastError = null;
  const saved = [];
  for (const chatId of chatIds) {
    try {
      const result = await deliverTelegram(token, chatId, captionText, { ...override, buttons });
      sent += 1;
      if (result?.message_id) saved.push({ chatId, messageId: result.message_id });
    } catch (error) {
      lastError = error;
      if (/blocked|deactivated|chat not found/i.test(error.message)) bot.remove(chatId);
      console.error("telegram", error.message);
    }
  }
  if (!sent) throw lastError || new Error("Could not reach Telegram.");
  if (override.tokenAddress) {
    for (const row of saved) {
      saveAlertMessage({
        tokenAddress: override.tokenAddress,
        chatId: row.chatId,
        messageId: row.messageId,
        kind: override.alertKind || "launch",
        caption: captionText,
      });
    }
  }
  return saved;
}

function destinationChats(settings, bot) {
  const ids = new Set();
  const saved = settings[bot.chatKey];
  if (saved) ids.add(String(saved));
  for (const chat of bot.list()) ids.add(String(chat.chat_id));
  return [...ids];
}

function replyId(override, chatId) {
  const id = override.replyTo?.get?.(String(chatId));
  return Number(id) > 0 ? Number(id) : 0;
}

function markup(buttons) {
  return buttons?.inline_keyboard?.length ? buttons : undefined;
}

async function deliverTelegram(token, chatId, captionText, override) {
  const buttons = markup(override.buttons);
  const reply = replyId(override, chatId);
  if (override.photoBuffer) {
    try {
      return await postTelegramPhoto(token, chatId, override.photoBuffer, captionText, buttons, reply);
    } catch (error) {
      console.error("telegram card", error.message);
    }
  }
  const photo = String(override.photo || "").trim();
  if (photo) {
    try {
      return await postTelegram(token, "sendPhoto", {
        chat_id: chatId,
        photo,
        caption: captionText,
        parse_mode: "HTML",
        reply_markup: buttons,
        reply_to_message_id: reply || undefined,
      });
    } catch (error) {
      console.error("telegram photo", error.message);
    }
  }
  return postTelegram(token, "sendMessage", {
    chat_id: chatId,
    text: captionText,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: buttons,
    reply_to_message_id: reply || undefined,
  });
}

function replyMap(address) {
  const map = new Map();
  for (const row of launchAlertMessages(address)) map.set(String(row.chat_id), Number(row.message_id));
  return map;
}

let inboxStarted = false;

export function notifyBuyerTrades(trades) {
  const job = sendBuyerTrades(trades);
  job.catch((error) => console.error("buyer telegram", error.message));
}

async function sendBuyerTrades(trades) {
  const settings = getSettings();
  if (settings.buyerAlerts !== "1") return;
  const token = String(settings.buyerBotToken || "").trim();
  const chatIds = buyerDestinationChats(settings);
  if (!token || !chatIds.length || !trades?.length) return;
  const zone = 9;
  const caps = new Map();
  for (const trade of trades) {
    const address = String(trade.tokenAddress || "").toLowerCase();
    if (address && !caps.has(address)) caps.set(address, lookupTradeCap(address));
  }
  const resolved = new Map();
  await Promise.all([...caps.entries()].map(async ([address, pending]) => {
    resolved.set(address, await pending);
  }));
  for (const trade of trades) {
    const liveCap = resolved.get(String(trade.tokenAddress || "").toLowerCase());
    if (liveCap > 0) trade.marketCap = liveCap;
    const stored = isAddress(trade.tokenAddress) ? getToken(String(trade.tokenAddress).toLowerCase()) : null;
    if (stored) {
      trade.gmgnSafety = stored.gmgn_safety || "";
      trade.gmgnReason = stored.gmgn_reason || "";
    }
    trade.launchpad = tokenLaunchpad(trade.tokenAddress);
    if (!Number(trade.tokenAddedAt)) trade.tokenAddedAt = await addedAtFor(trade.tokenAddress);
    if (trade.buyerId && trade.tokenAddress) {
      trade.position = buyerTokenPosition(trade.buyerId, trade.tokenAddress, trade.txHash);
      trade.pairAddress = mainTokenPair(trade.tokenAddress);
    }
    const { text, buttons } = buyerMessage(trade, zone);
    await deliverBuyerMessage(token, chatIds, text, buttons);
  }
}

export async function sendBuyerTest(override = {}) {
  const settings = getSettings();
  const token = String(override.token || settings.buyerBotToken || "").trim();
  const chatIds = buyerDestinationChats(settings, override.chatId);
  if (!token || !chatIds.length) throw new Error("Add a Buyer Tracker token and a chat id first.");
  const zone = 9;
  const when = nowSec() - 8;
  const { text, buttons } = buyerMessage(
    {
      side: "buy",
      tokenSymbol: "SYMBOL",
      tokenName: "Token name",
      buyerLabel: "Wallet label",
      marketCap: 120000,
      amountWei: "4358370533764617",
      amountUsd: 7.45,
      timestamp: when,
      tokenCreatedAt: when - 54 * 60,
      position: { buys: 12, sells: 5, netWei: "277100000000000000" },
      gmgnSafety: "unknown",
      gmgnReason: "Source is not verified",
      launchpad: "Uniswap V4",
      sample: true,
    },
    zone,
  );
  const { sent, lastError } = await deliverBuyerMessage(token, chatIds, text, buttons);
  if (!sent) throw lastError || new Error("Could not reach Telegram.");
}

function afterCreation(delta) {
  const seconds = Math.floor(Number(delta) || 0);
  if (seconds < -30) return "before creation";
  const value = Math.max(0, seconds);
  if (value < 60) return `${value}s after creation`;
  const minutes = Math.floor(value / 60);
  const remain = value % 60;
  if (minutes < 60) return remain ? `${minutes}m ${remain}s after creation` : `${minutes}m after creation`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 48) return mins ? `${hours}h ${mins}m after creation` : `${hours}h after creation`;
  const days = Math.floor(hours / 24);
  const hrs = hours % 24;
  return hrs ? `${days}d ${hrs}h after creation` : `${days}d after creation`;
}

function signedEth(wei) {
  let value = 0n;
  try {
    value = BigInt(wei || 0);
  } catch {
    return "0";
  }
  const sign = value < 0n ? "-" : "";
  return `${sign}${formatEth(value < 0n ? -value : value)}`;
}

function positionLine(position) {
  if (!position) return "";
  const buys = Number(position.buys) || 0;
  const sells = Number(position.sells) || 0;
  if (!buys && !sells) return "";
  const buyLabel = `${buys} ${buys === 1 ? "buy" : "buys"}`;
  const sellLabel = `${sells} ${sells === 1 ? "sell" : "sells"}`;
  const mark = (() => {
    try {
      const value = BigInt(position.netWei || 0);
      if (value > 0n) return "📈";
      if (value < 0n) return "📉";
    } catch {
      /* flat */
    }
    return "➖";
  })();
  return `${mark} ${esc(signedEth(position.netWei))} ETH (${esc(buyLabel)} + ${esc(sellLabel)})`;
}

function buyerMessage(trade, zone) {
  const side = trade.side === "sell" ? "SELL" : "BUY";
  const symbol = trade.tokenSymbol || "TOKEN";
  const name = String(trade.tokenName || "").trim();
  const who = trade.buyerLabel || trade.buyerAddress || "Buyer";
  const when = Number(trade.timestamp) || 0;
  const created = Number(trade.tokenCreatedAt) || 0;
  const zoneLabel = `UTC${zone >= 0 ? "+" : ""}${zone}`;
  const lag = lagLabel(when, nowSec());
  const tx = String(trade.txHash || "").toLowerCase();
  const token = String(trade.tokenAddress || "").toLowerCase();
  const txUrl = /^0x[a-f0-9]{64}$/.test(tx) ? `https://etherscan.io/tx/${tx}` : "";
  const chartUrl = isAddress(token) ? `https://dexscreener.com/ethereum/${token}` : "";
  const gmgnUrl = isAddress(token) ? `https://gmgn.ai/eth/token/${token}` : "";
  const pair = String(trade.pairAddress || "").toLowerCase();
  const dextoolsUrl = isPoolId(pair) && pair !== token ? `https://www.dextools.io/app/ether/pair-explorer/${pair}` : "";
  const lines = [
    trade.sample ? "ℹ️ <b>SAMPLE ALERT</b>" : "",
    `${side === "BUY" ? "🟢" : "🔴"} <b>${side}</b> · $${bold(symbol)}${name ? ` — ${esc(name)}` : ""}`,
    buyerGmgnLine(trade),
    `🚀 ${esc(trade.launchpad || "Unknown")}`,
    isAddress(token) ? `📋 CA <code>${esc(token)}</code>` : "",
    buyerChartLine(dextoolsUrl, gmgnUrl),
    `💰 MCap ${exactMoney(trade.marketCap)} · 📦 ${esc(trade.amountLabel || formatSwapAmount(trade.amountWei, trade.amountUsd))}`,
    positionLine(trade.position),
    when ? `🕐 ${esc(formatKst(when, zone))} ${zoneLabel}` : "",
    created ? `🆕 Created ${esc(formatKst(created, zone))} ${zoneLabel}` : "",
    Number(trade.tokenAddedAt) ? `💧 Added ${esc(formatKst(trade.tokenAddedAt, zone))} ${zoneLabel}` : "",
    created && when ? `⏱ ${side === "SELL" ? "Sell" : "Buy"} ${afterCreation(when - created)}` : "",
    lag ? `⚡️ Detected in ${esc(lag)}` : "",
    `👤 ${esc(who)}`,
    trade.buyerAddress ? `<code>${esc(trade.buyerAddress)}</code>` : "",
  ].filter(Boolean);
  const tradeRow = [
    txUrl ? { text: "🔗 Transaction", url: txUrl } : null,
    chartUrl ? { text: "📈 DexScreener", url: chartUrl } : null,
    trade.sample ? { text: "🔗 Transaction", url: "https://etherscan.io" } : null,
  ].filter(Boolean);
  const chartRow = [
    dextoolsUrl ? { text: "🧰 Dextools", url: dextoolsUrl } : null,
    gmgnUrl ? { text: "🟢 GMGN", url: gmgnUrl } : null,
  ].filter(Boolean);
  return {
    text: lines.join("\n"),
    buttons: { inline_keyboard: [tradeRow, chartRow].filter((row) => row.length) },
  };
}

function buyerGmgnLine(trade) {
  const safety = String(trade.gmgnSafety || "").toLowerCase();
  const marks = { safe: "🟢 Safe", unknown: "🟡 Unknown", unsafe: "🔴 Unsafe" };
  const label = marks[safety] || "⚪ Not checked";
  const reason = String(trade.gmgnReason || "").trim().replace(/\s+/g, " ");
  const detail = safety === "unsafe" || safety === "unknown" ? reason.slice(0, 140) : "";
  return `🛡 GMGN ${label}${detail ? ` · ${esc(detail)}` : ""}`;
}

function buyerChartLine(dextoolsUrl, gmgnUrl) {
  const parts = [
    dextoolsUrl ? `<a href="${esc(dextoolsUrl)}">Dextools</a>` : "",
    gmgnUrl ? `<a href="${esc(gmgnUrl)}">GMGN</a>` : "",
  ].filter(Boolean);
  return parts.length ? `🔗 ${parts.join(" · ")}` : "";
}

async function deliverBuyerMessage(token, chatIds, text, buttons) {
  let sent = 0;
  let lastError = null;
  for (const chatId of chatIds) {
    try {
      await postTelegram(token, "sendMessage", {
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: buttons,
      });
      sent += 1;
    } catch (error) {
      lastError = error;
      if (/blocked|deactivated|chat not found/i.test(error.message)) removeBuyerChat(chatId);
      console.error("buyer telegram", error.message);
    }
  }
  return { sent, lastError };
}

function buyerDestinationChats(settings, extra = "") {
  const ids = new Set();
  if (settings.buyerChatId) ids.add(String(settings.buyerChatId));
  if (extra) ids.add(String(extra));
  for (const chat of listBuyerChats()) ids.add(String(chat.chat_id));
  return [...ids];
}

export function startTelegramInbox() {
  if (inboxStarted) return;
  inboxStarted = true;
  console.log("Telegram is watching for teammates who press Start");
  const loop = async () => {
    while (true) {
      try {
        await readTelegramStarts();
      } catch (error) {
        console.error("telegram inbox", error.message);
        await sleep(5000);
      }
    }
  };
  loop();
}

let buyerInboxStarted = false;

export function startBuyerInbox() {
  if (buyerInboxStarted) return;
  buyerInboxStarted = true;
  console.log("Buyer Tracker is watching for teammates who press Start");
  const loop = async () => {
    while (true) {
      try {
        await readBuyerStarts();
      } catch (error) {
        console.error("buyer inbox", error.message);
        await sleep(5000);
      }
    }
  };
  loop();
}

async function readTelegramStarts() {
  await readBotStarts({
    tokenKey: "telegramBotToken",
    offsetKey: "telegramUpdateOffset",
    save: saveTelegramChat,
    welcome: "You're on the Rival Tracker list. New token launches will show up in this chat.",
    log: "Telegram subscriber added",
  });
}

let activityInboxStarted = false;
let trendInboxStarted = false;
let incomeInboxStarted = false;
let reportInboxStarted = false;

export function startActivityInbox() {
  if (activityInboxStarted) return;
  activityInboxStarted = true;
  console.log("Activity bot is watching for teammates who press Start");
  const loop = async () => {
    while (true) {
      try {
        await readBotStarts({
          tokenKey: "activityBotToken",
          offsetKey: "activityUpdateOffset",
          save: saveActivityChat,
          welcome: "You're on the activity list. Dextools, Dexscreener, and GMGN updates will show up in this chat.",
          log: "Activity subscriber added",
        });
      } catch (error) {
        console.error("activity inbox", error.message);
        await sleep(5000);
      }
    }
  };
  loop();
}

export function startIncomeInbox() {
  if (incomeInboxStarted) return;
  incomeInboxStarted = true;
  console.log("Income bot is watching for teammates who press Start");
  const loop = async () => {
    while (true) {
      try {
        await readBotStarts({
          tokenKey: "incomeBotToken",
          offsetKey: "incomeUpdateOffset",
          save: saveIncomeChat,
          welcome: "You're on the income list. A token shows up here when its profit crosses one of the income lines.",
          log: "Income subscriber added",
        });
      } catch (error) {
        console.error("income inbox", error.message);
        await sleep(5000);
      }
    }
  };
  loop();
}

export function startReportInbox() {
  if (reportInboxStarted) return;
  reportInboxStarted = true;
  console.log("Report bot is watching for teammates who press Start");
  const loop = async () => {
    while (true) {
      try {
        await readBotStarts({
          tokenKey: "reportBotToken",
          offsetKey: "reportUpdateOffset",
          save: saveReportChat,
          welcome: "You're on the report list. Hour, day, week, and month writeups will show up in this chat. The day report arrives at the end of the day, UTC+9.",
          log: "Report subscriber added",
        });
      } catch (error) {
        console.error("report inbox", error.message);
        await sleep(5000);
      }
    }
  };
  loop();
}

export function startTrendInbox() {
  if (trendInboxStarted) return;
  trendInboxStarted = true;
  console.log("Trend bot is watching for teammates who press Start");
  const loop = async () => {
    while (true) {
      try {
        await readBotStarts({
          tokenKey: "trendBotToken",
          offsetKey: "trendUpdateOffset",
          save: saveTrendChat,
          welcome: "You're on the trend list. Rising names and market-wide runs will show up in this chat.",
          log: "Trend subscriber added",
        });
      } catch (error) {
        console.error("trend inbox", error.message);
        await sleep(5000);
      }
    }
  };
  loop();
}

let solanaInboxStarted = false;

export function startSolanaInbox() {
  if (solanaInboxStarted) return;
  solanaInboxStarted = true;
  console.log("SOL Rival Tracker is watching for Start");
  const loop = async () => {
    while (true) {
      try {
        await readBotStarts({
          tokenKey: "solBotToken",
          offsetKey: "solUpdateOffset",
          save: saveSolChat,
          welcome: "You're on SOL Rival Tracker. New Solana launches, Dexscreener, Dextools, GMGN, rugs, and the real PnL after a rug will show up in this chat.",
          log: "SOL Rival Tracker subscriber added",
        });
      } catch (error) {
        console.error("solana inbox", error.message);
        await sleep(5000);
      }
    }
  };
  loop();
}

async function readBotStarts({ tokenKey, offsetKey, save, welcome, log }) {
  const settings = getSettings();
  const token = String(settings[tokenKey] || "").trim();
  if (!token) {
    await sleep(5000);
    return;
  }
  const offset = Number(settings[offsetKey]) || 0;
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        offset: offset || undefined,
        timeout: 20,
        allowed_updates: ["message"],
      }),
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    await sleep(3000);
    return;
  }
  const data = await response.json().catch(() => ({}));
  if (!data.ok) {
    console.error(log, data.description || response.status);
    await sleep(5000);
    return;
  }
  let next = offset;
  for (const update of data.result || []) {
    next = update.update_id + 1;
    const message = update.message;
    const text = String(message?.text || "");
    if (!message?.chat?.id || !text.startsWith("/start")) continue;
    const name = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ");
    save({
      chatId: message.chat.id,
      name,
      username: message.from?.username || "",
    });
    console.log(log);
    await postTelegram(token, "sendMessage", {
      chat_id: message.chat.id,
      text: welcome,
    }).catch((error) => console.error(log, error.message));
  }
  if (next !== offset) saveSettings({ [offsetKey]: String(next) });
}

async function readBuyerStarts() {
  const settings = getSettings();
  const token = String(settings.buyerBotToken || "").trim();
  if (!token) {
    await sleep(5000);
    return;
  }
  const offset = Number(settings.buyerUpdateOffset) || 0;
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        offset: offset || undefined,
        timeout: 20,
        allowed_updates: ["message", "my_chat_member"],
      }),
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    await sleep(3000);
    return;
  }
  const data = await response.json().catch(() => ({}));
  if (!data.ok) {
    console.error("buyer inbox", data.description || response.status);
    await sleep(5000);
    return;
  }
  let next = offset;
  for (const update of data.result || []) {
    next = update.update_id + 1;
    const started = buyerStartFromUpdate(update);
    if (!started) continue;
    const already = listBuyerChats().some((chat) => String(chat.chat_id) === String(started.chatId));
    saveBuyerChat(started);
    console.log("Buyer Tracker subscriber added");
    if (already) continue;
    await postTelegram(token, "sendMessage", {
      chat_id: started.chatId,
      text: [
        "👋 <b>Buyer Tracker</b>",
        "",
        "You're subscribed. Every buy and sell from the watched wallets will arrive in this chat.",
        "",
        "🟢 Buy  ·  🔴 Sell",
        "💰 Market cap  ·  📦 Amount  ·  🕐 UTC+9",
      ].join("\n"),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }).catch((error) => console.error("buyer welcome", error.message));
  }
  if (next !== offset) saveSettings({ buyerUpdateOffset: String(next) });
}

function buyerStartFromUpdate(update) {
  const message = update.message;
  const text = String(message?.text || "");
  if (message?.chat?.id && text.startsWith("/start")) {
    return buyerPerson(message.chat.id, message.from);
  }
  const member = update.my_chat_member;
  const status = member?.new_chat_member?.status;
  if (!member?.chat?.id) return null;
  if (status === "kicked" || status === "left") {
    removeBuyerChat(member.chat.id);
    return null;
  }
  if (status === "member" || status === "administrator") return buyerPerson(member.chat.id, member.from);
  return null;
}

function buyerPerson(chatId, from) {
  return {
    chatId,
    name: [from?.first_name, from?.last_name].filter(Boolean).join(" "),
    username: from?.username || "",
  };
}

async function cardImage(card) {
  try {
    return await Promise.race([renderAlertCard(card), sleep(8000).then(() => null)]);
  } catch (error) {
    console.error("alert card", error.message);
    return null;
  }
}

function textWithinLimit(text, limit) {
  const full = String(text || "");
  if (full.length <= limit) return full;
  return full.slice(0, limit);
}

function captionWithinLimit(text) {
  const full = String(text || "");
  if (full.length <= 1000) return full;
  const kept = full.split("\n").filter((line) => !line.includes("<a href="));
  return kept.join("\n").slice(0, 1000);
}

function caption(info) {
  const symbol = info.symbol || "TOKEN";
  const name = String(info.name || "").trim();
  const cap = exactMoney(info.market?.marketCap ?? info.market?.market_cap);
  const liq = money(info.market?.liquidityUsd ?? info.market?.liquidity_usd);
  const move = signedChange(info.market?.priceChange24h ?? info.market?.price_change_24h);
  const rank = Number(info.rank) > 0 ? `🔥 #${Number(info.rank)}` : "";
  const clock = eventStamp(info.eventAt);
  const lag = lagLabel(info.eventAt, info.detectedAt);
  const links = linkLine(info.links);
  const lines = [
    `${info.emoji} <b>${esc(info.title)}</b>${info.detail ? ` · ${esc(info.detail)}` : ""}`,
    `$${bold(symbol)}${name ? ` — ${esc(name)}` : ""}`,
    info.note ? esc(info.note) : "",
    info.sol ? `◎ ${esc(info.sol)} SOL` : "",
    info.pnl ? `📈 PnL ${esc(info.pnl)} SOL` : "",
    `💰 MC ${cap} · 💧 Liq ${liq}${info.age ? ` · 🕐 ${esc(info.age)}` : ""}`,
    [move ? `📈 24h ${move}` : "", rank].filter(Boolean).join(" · "),
    clock ? `🕐 Event ${esc(clock)}` : "",
    info.addedAt ? `💧 Added ${esc(eventStamp(info.addedAt))}` : "",
    lag ? `⚡️ Detected in ${esc(lag)}` : "",
    info.rival ? `👤 ${esc(info.rival)}` : "",
    info.address ? `📋 <code>${esc(info.address)}</code>` : "",
    links ? `🔗 ${links}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

function eventStamp(unix) {
  if (!unix) return "";
  return `${formatKst(unix, 9)} UTC+9`;
}

async function addedAtFor(address) {
  const known = Number(getToken(address)?.liquidity_added_at) || 0;
  if (known) return known;
  try {
    const { stampCreationAdd } = await import("./profit.js");
    return (await within(stampCreationAdd(address), 1500)) || Number(getToken(address)?.liquidity_added_at) || 0;
  } catch {
    return Number(getToken(address)?.liquidity_added_at) || 0;
  }
}

function clockInUtc9(captionText, eventAt) {
  const text = String(captionText || "");
  const stamp = eventStamp(eventAt);
  if (!text || !stamp || !text.includes("UTC-5")) return text;
  return text.replace(/Event [^\n]*UTC-5/g, `Event ${stamp}`);
}

function lagLabel(eventUnix, detectedUnix) {
  const event = Number(eventUnix);
  const detected = Number(detectedUnix);
  if (!event || !detected) return "";
  const seconds = Math.max(0, Math.floor(detected - event));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remain = seconds % 60;
  if (minutes < 60) return remain ? `${minutes}m ${remain}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins ? `${hours}h ${mins}m` : `${hours}h`;
}

function rivalLabel(deployer) {
  const key = String(deployer || "").toLowerCase();
  const match = listCompetitors().find((competitor) => competitor.address === key);
  return match?.label || "unknown";
}

function paidKind(payment) {
  if (payment.source === "gmgn") return { emoji: "🟡", title: "GMGN" };
  if (payment.source === "dextools" && payment.kind === "nitro") return { emoji: "⚡", title: "NITRO" };
  if (payment.source === "dextools") return { emoji: "🟣", title: "DEXTOOLS" };
  if (payment.kind === "boost") return { emoji: "🟢", title: "BOOST" };
  return { emoji: "🟢", title: "DEX PAID" };
}

function logoUrl(address) {
  const token = String(address || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(token)) return "";
  return `https://dd.dexscreener.com/ds-data/tokens/ethereum/${token}.png?size=lg`;
}

function sampleButtons() {
  return linkButtons({
    dexscreener: "https://dexscreener.com/ethereum",
    dextools: "https://www.dextools.io/app/en/ether/pairs",
  });
}

function isAddress(value) {
  return /^0x[a-f0-9]{40}$/.test(String(value || ""));
}

function isPoolId(value) {
  const pair = String(value || "");
  return /^0x[a-fA-F0-9]{40}$/.test(pair) || /^0x[a-fA-F0-9]{64}$/.test(pair);
}

function tokenLinks(address, creator, market = {}) {
  market = market || {};
  const token = String(address || "").toLowerCase();
  const dev = String(creator || "").toLowerCase();
  const storedPair = String(market.dextoolsUrl || "").match(/pair-explorer\/(0x[a-fA-F0-9]{40}|0x[a-fA-F0-9]{64})(?:$|[/?#])/i);
  const candidate = isPoolId(market.pairAddress) ? String(market.pairAddress) : storedPair?.[1] || "";
  const pair = candidate.toLowerCase() === token ? "" : candidate;
  return {
    dexscreener: isAddress(token) ? `https://dexscreener.com/ethereum/${token}` : "",
    dextools: isPoolId(pair) ? `https://www.dextools.io/app/ether/pair-explorer/${pair}` : "",
    etherscan: isAddress(token) ? `https://etherscan.io/token/${token}` : "",
    creator: isAddress(dev) && dev !== token ? `https://etherscan.io/address/${dev}` : "",
    website: market.website || "",
    twitter: market.twitter || "",
  };
}

function linkButtons(links) {
  const items = [
    ["DexScreener", links.dexscreener],
    ["Dextools", links.dextools],
    ["GMGN", links.gmgn],
    ["Solscan", links.solscan],
    ["Etherscan", links.etherscan],
    ["Creator", links.creator],
    ["Website", links.website],
    ["X", links.twitter],
  ].filter(([, url]) => /^https?:\/\//i.test(String(url || "")));
  const rows = [];
  for (let index = 0; index < items.length; index += 2) {
    rows.push(items.slice(index, index + 2).map(([text, url]) => ({ text, url })));
  }
  return { inline_keyboard: rows };
}

function linkLine(links) {
  if (!links) return "";
  const parts = [
    ["DexScreener", links.dexscreener],
    ["Dextools", links.dextools],
    ["GMGN", links.gmgn],
    ["Solscan", links.solscan],
    ["Etherscan", links.etherscan],
    ["Website", links.website],
    ["X", links.twitter],
  ]
    .filter(([, url]) => /^https?:\/\//i.test(String(url || "")))
    .map(([label, url]) => `<a href="${esc(url)}">${label}</a>`);
  return parts.join(" · ");
}

function ageLabel(unix) {
  const at = Number(unix);
  if (!at) return "";
  const seconds = Math.max(0, Math.floor(detectNow()) - at);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 365) return `${Math.floor(days / 365)}y`;
  if (days >= 1) return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
  if (hours >= 1) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  if (minutes >= 1) return `${minutes}m`;
  return `${Math.max(1, seconds)}s`;
}

function bold(value) {
  return `<b>${esc(value)}</b>`;
}

async function withLiveCap(address, market) {
  const base = market && typeof market === "object" ? { ...market } : {};
  try {
    const cap = await within(lookupTradeCap(address), 2500);
    if (cap > 0) {
      base.marketCap = cap;
      base.market_cap = cap;
    }
  } catch {
    /* keep the cap already on the alert */
  }
  return base;
}

function exactMoney(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 1e12) return "—";
  if (number >= 1e9) return `$${(number / 1e9).toFixed(2)}B`;
  if (number >= 1e6) return `$${(number / 1e6).toFixed(2)}M`;
  if (number >= 1e3) return `$${(number / 1e3).toFixed(2)}K`;
  if (number >= 0.01) return `$${number.toFixed(2)}`;
  return `$${number.toPrecision(2)}`;
}

function money(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return "—";
  if (number >= 1e9) return `$${trimNumber(number / 1e9)}B`;
  if (number >= 1e6) return `$${trimNumber(number / 1e6)}M`;
  if (number >= 1e3) return `$${trimNumber(number / 1e3)}K`;
  if (number >= 1) return `$${number.toFixed(2)}`;
  return `$${number.toPrecision(2)}`;
}

function trimNumber(value) {
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function signedChange(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  const sign = number > 0 ? "+" : "";
  const text = Math.abs(number) >= 1000 ? `${sign}${(number / 1000).toFixed(1)}k%` : `${sign}${number.toFixed(2)}%`;
  return esc(text);
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"]/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  })[char]);
}

async function postTelegramPhoto(token, chatId, png, captionText, buttons, reply = 0) {
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("caption", captionText);
  form.append("parse_mode", "HTML");
  if (buttons) form.append("reply_markup", JSON.stringify(buttons));
  if (reply) form.append("reply_to_message_id", String(reply));
  form.append("photo", new Blob([png], { type: "image/jpeg" }), "alert.jpg");
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error("Could not reach Telegram.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.description || `Telegram rejected the photo (${response.status})`);
  }
  return data.result || null;
}

async function postTelegram(token, method, body) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error("Could not reach Telegram.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.description || `Telegram rejected the message (${response.status})`);
  }
  return data.result || null;
}

const bannerQueue = [];
let bannerStarted = false;

function realBanner(url) {
  return /header\.png|\/banners\//i.test(String(url || ""));
}

export function startBannerWatch() {
  if (bannerStarted) return;
  bannerStarted = true;
  const loop = async () => {
    while (true) {
      const address = bannerQueue.shift();
      if (!address) {
        await sleep(1000);
        continue;
      }
      try {
        await refreshAlertBanner(address);
      } catch (error) {
        console.error("alert banner", error.message);
      }
    }
  };
  loop();
}

async function refreshAlertBanner(address) {
  if (getSettings().telegramAlerts !== "1") return;
  const token = getToken(address);
  const banner = token?.banner_url || "";
  if (!realBanner(banner)) return;
  const messages = launchAlertMessages(address).filter((row) => row.banner_url !== banner);
  if (!messages.length) return;
  const launchedAt = Number(token.created_at) || 0;
  const market = await withLiveCap(address, token);
  const rival = listFundingsForDeployer(token.deployer)[0]?.label || "";
  const links = tokenLinks(token.address, token.deployer, token);
  const photoBuffer = await cardImage({
    symbol: token.symbol,
    name: token.name,
    bannerUrl: banner,
    logoUrl: token.logo_url || logoUrl(token.address),
    marketCap: market.marketCap ?? token.market_cap,
    liquidityUsd: token.liquidity_usd,
    volume24h: token.volume_24h,
    priceChange24h: token.price_change_24h,
    ageLabel: ageLabel(launchedAt),
    createdLabel: eventStamp(launchedAt),
  });
  if (!photoBuffer) return;
  const settings = getSettings();
  const bot = String(settings.telegramBotToken || "").trim();
  if (!bot) return;
  for (const row of messages) {
    const text = clockInUtc9(row.caption, launchedAt) || caption({
      emoji: "🚀",
      title: "NEW LAUNCH",
      symbol: token.symbol,
      name: token.name,
      market,
      age: ageLabel(launchedAt),
      eventAt: launchedAt,
      addedAt: Number(token.liquidity_added_at) || 0,
      detectedAt: Number(row.created_at) || launchedAt,
      rival,
      address: token.address,
      links,
    });
    try {
      await editTelegramPhoto(bot, row.chat_id, row.message_id, photoBuffer, captionWithinLimit(text), linkButtons(links));
      markAlertBanner(row.id, banner);
    } catch (error) {
      console.error("alert banner", error.message);
      markAlertBanner(row.id, banner);
    }
  }
}

async function editTelegramPhoto(token, chatId, messageId, png, captionText, buttons) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("message_id", String(messageId));
  form.append("media", JSON.stringify({
    type: "photo",
    media: "attach://photo",
    caption: captionText,
    parse_mode: "HTML",
  }));
  if (buttons?.inline_keyboard?.length) form.append("reply_markup", JSON.stringify(buttons));
  form.append("photo", new Blob([png], { type: "image/jpeg" }), "alert.jpg");
  const response = await fetch(`https://api.telegram.org/bot${token}/editMessageMedia`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.description || `Telegram rejected the photo update (${response.status})`);
  }
}

export async function notifyPenalty(row) {
  const settings = getSettings();
  if (settings.telegramAlerts !== "1") return false;
  const chain = row.chain === "solana" ? "solana" : "ethereum";
  const symbol = esc(row.symbol || "Token");
  const name = row.name ? ` · ${esc(row.name)}` : "";
  const title = row.status === "on-hold" ? "ON HOLD" : "PENALTY";
  const order = row.order_type === "communityTakeover" ? "Community takeover" : "Token info update";
  const paid = row.paid_at ? `${formatKst(row.paid_at)} UTC+9` : "unknown";
  const seen = row.detected_at ? `${formatKst(row.detected_at)} UTC+9` : "";
  const url = `https://dexscreener.com/${chain}/${row.address}`;
  const lines = [
    `⛔ <b>${title}</b> · ${symbol}${name}`,
    esc(order),
    `Paid ${esc(paid)}`,
    seen ? `Seen ${esc(seen)}` : "",
    row.reason ? esc(row.reason) : "",
    `<code>${esc(row.address)}</code>`,
  ].filter(Boolean);
  await sendTelegram(lines.join("\n"), {
    bot: chain === "solana" ? "solana" : "activity",
    buttons: { inline_keyboard: [[{ text: "Dexscreener", url }]] },
  });
  return true;
}

onTokenBanner((address) => {
  const key = String(address || "").toLowerCase();
  if (key && !bannerQueue.includes(key)) bannerQueue.push(key);
});
