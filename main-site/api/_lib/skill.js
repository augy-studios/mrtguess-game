// A browser's skill for online matches: its percentile (0 to 1, 1 is best)
// on the best-score leaderboard, from rounds this client_key played and
// submitted. Worked out in SQL (migrations/009_mrtguessr_match_skill.sql),
// from server data only; nothing the browser sends counts.
//
// null when the browser has no submitted round, or when the function is not
// applied yet. The queue treats null as an average player.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("mrtguessr_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? null : Math.min(1, Math.max(0, n));
  } catch {
    return null;
  }
}
