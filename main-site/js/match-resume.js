// What a tab remembers of its online match, so a reload can pick it up again.
// Kept in session storage by party.js: per tab, gone when the tab closes, and
// ignored when older than MATCH_TTL_MS. Pure, so scripts/test-resume.mjs can
// run it.

export const ONLINE_KEY = "mrtguessr.onlineMatch";
export const MATCH_TTL_MS = 15 * 60 * 1000;

const CODE = /^[A-Z0-9]{4,12}$/;

export function matchRecord({ role, code, size, players = [], settings = {} }, now = Date.now()) {
  return { role, code, size, players, settings, t: now };
}

// The stored text as { fresh } or { stale }, or null when there is nothing
// usable. Stale ones are still returned, so the caller can clear what they
// left behind.
export function readMatch(raw, now = Date.now()) {
  let m;
  try {
    m = JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
  if (!m || typeof m !== "object") return null;
  if ((m.role !== "host" && m.role !== "guest") || typeof m.code !== "string" || !CODE.test(m.code)) return null;
  const size = Number.isInteger(m.size) ? m.size : 2;
  const record = {
    role: m.role,
    code: m.code,
    size,
    players: Array.isArray(m.players) ? m.players : [],
    settings: m.settings && typeof m.settings === "object" ? m.settings : {},
    t: Number(m.t) || 0,
  };
  return now - record.t > MATCH_TTL_MS || record.t > now + 60_000 ? { stale: record } : { fresh: record };
}
