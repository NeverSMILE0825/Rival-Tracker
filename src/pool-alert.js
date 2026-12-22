import { claimEvent, getToken, listCompetitors, listFundingsForDeployer, releaseLaunchEvent } from "./db.js";
import { notifyLaunch } from "./telegram.js";
import { detectNow } from "./clock.js";

export function alertPooledLaunch(address, pooledAt, market) {
  const token = getToken(String(address || "").toLowerCase());
  const added = Number(pooledAt) || 0;
  const detectedAt = detectNow();
  const created = Number(token?.created_at) || 0;
  const addedAt = Number(token?.liquidity_added_at) || added;
  if (!token || !added || detectedAt - added > 15 * 60) return false;
  if (created && detectedAt - created > 15 * 60 && !(addedAt && detectedAt - addedAt <= 15 * 60)) return false;
  const deployer = String(token.deployer || "").toLowerCase();
  const rivals = new Map(
    listCompetitors()
      .filter((rival) => rival.enabled)
      .map((rival) => [rival.id, rival]),
  );
  const funding = listFundingsForDeployer(deployer).find((row) => rivals.has(row.competitor_id));
  const direct = [...rivals.values()].find((rival) => String(rival.address || "").toLowerCase() === deployer);
  const rival = funding ? rivals.get(funding.competitor_id) : direct;
  if (!rival) return false;
  if (!claimEvent({
    kind: "launch",
    competitorId: rival.id,
    address: token.address,
    message: `${token.symbol} launched · ${rival.label}`,
  })) return false;
  void notifyLaunch({
    fast: true,
    symbol: token.symbol,
    name: token.name,
    address: token.address,
    deployer: token.deployer,
    rival: rival.label,
    launchedAt: Number(token.created_at) || added,
    pooledAt: added,
    detectedAt,
    market,
  }).then((sent) => {
    if (sent === "fail") releaseLaunchEvent(token.address);
  });
  console.error("pooled launch", token.symbol, token.address);
  return true;
}
