#!/usr/bin/env node
// Ranked online matches, with no browser and no database:
//
//   node scripts/test-ranked.mjs
//
// 1. api/_lib/race.js: seats, windows, the station order.
// 2. api/race/open.js and api/round/new.js against an in-memory stand in for
//    Supabase's REST calls: every player gets their own round on the same
//    station, a reload gets the same round back, eight seats, ten minutes to
//    join, solo rounds untouched, and a solved round goes through
//    api/leaderboard/submit.js.
// 3. The host's side of a ranked game (PartyHost) and js/ranked.js.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_KEY = "test-key";

/* ---- an in-memory Supabase ---- */

const tables = { mrtguessr_stations: [], mrtguessr_races: [], mrtguessr_rounds: [], mrtguessr_leaderboard: [] };
let clock = Date.now();
const realNow = Date.now;
Date.now = () => clock;

for (let i = 1; i <= 12; i++) {
  tables.mrtguessr_stations.push({
    id: i, name_en: `Testville ${"ABCDEFGHIJKL"[i - 1]}`, name_zh: "测", name_ta: "ப", codes: [`NS${i}`], lines: ["NS"], lat: 1.3, lon: 103.8,
  });
}

const UNIQUE_ROUND = ["race_id", "client_key", "race_index"];
function matches(row, query) {
  for (const [k, v] of query) {
    if (["select", "order", "limit"].includes(k)) continue;
    const m = /^eq\.(.*)$/.exec(v);
    if (!m) throw new Error(`fake db: filter ${k}=${v}`);
    if (String(row[k]) !== m[1]) return false;
  }
  return true;
}
function sorted(rows, order) {
  if (!order) return rows;
  const keys = order.split(",").map((o) => o.split("."));
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const x = a[k], y = b[k];
      if (x === y) continue;
      return (x < y ? -1 : 1) * (dir === "desc" ? -1 : 1);
    }
    return 0;
  });
}
const defaults = {
  mrtguessr_races: () => ({ id: randomUUID(), created_at: new Date(clock).toISOString() }),
  mrtguessr_rounds: () => ({
    id: randomUUID(), created_at: new Date(clock).toISOString(), solved: false, gave_up: false, submitted: false,
    version: 0, race_id: null, race_index: null, race_seat: false, finished_at: null, letters_bought: 0, revealed_positions: [],
  }),
};

globalThis.fetch = async (url, init = {}) => {
  // Let microtasks of concurrent requests interleave.
  await new Promise((r) => setImmediate(r));
  const u = new URL(url);
  const path = u.pathname.replace("/rest/v1/", "");
  const body = init.body ? JSON.parse(init.body) : undefined;
  const reply = (status, data) => new Response(data === undefined ? null : JSON.stringify(data), { status });

  if (path.startsWith("rpc/")) {
    const name = path.slice(4);
    if (name === "mrtguessr_prune") return reply(200, null);
    if (name === "mrtguessr_submit") {
      const round = tables.mrtguessr_rounds.find((r) => r.id === body.p_round_id);
      if (!round) return reply(200, [{ status: "not_found" }]);
      if (!round.solved) return reply(200, [{ status: "unfinished" }]);
      if (round.submitted) return reply(200, [{ status: "already_submitted" }]);
      round.submitted = true;
      tables.mrtguessr_leaderboard.push({ name: body.p_name, score: round.score, round_id: round.id });
      const mine = tables.mrtguessr_leaderboard.filter((l) => l.name === body.p_name);
      return reply(200, [{ status: "ok", best_score: Math.max(...mine.map((l) => l.score)), rank: 1, total: mine.reduce((n, l) => n + l.score, 0), rounds: mine.length, total_rank: 1 }]);
    }
    return reply(404, { message: name });
  }

  const table = path;
  const rows = tables[table];
  if (!rows) return reply(404, { message: table });
  const query = [...u.searchParams.entries()];
  const hit = (r) => matches(r, query);
  const limit = Number(u.searchParams.get("limit")) || Infinity;

  switch (init.method ?? "GET") {
    case "GET":
      return reply(200, sorted(rows.filter(hit), u.searchParams.get("order")).slice(0, limit).map((r) => ({ ...r })));
    case "POST": {
      const row = { ...(defaults[table]?.() ?? {}), ...body };
      if (table === "mrtguessr_rounds" && row.race_id) {
        const dup = rows.some((r) => UNIQUE_ROUND.every((k) => r[k] === row[k]));
        if (dup) return reply(409, { message: "duplicate key value violates unique constraint" });
      }
      rows.push(row);
      return reply(201, [{ ...row }]);
    }
    case "PATCH": {
      const hits = rows.filter(hit);
      hits.forEach((r) => Object.assign(r, body));
      return reply(200, hits.map((r) => ({ ...r })));
    }
    case "DELETE": {
      for (const r of rows.filter(hit)) rows.splice(rows.indexOf(r), 1);
      return reply(204);
    }
    default:
      return reply(405, {});
  }
};

// The endpoint wrapper logs refused or failed requests; the tests expect some.
// Swapped once, not per call: overlapping calls would leave it switched off.
const logError = console.error;
console.error = (...args) => {
  if (typeof args[0] === "string" && args[0].startsWith("FAIL ")) logError(...args);
};

const call = async (handler, body) => {
  let out = { status: 200, body: null };
  const res = {
    headersSent: false,
    setHeader() {},
    status(code) { out.status = code; return this; },
    json(data) { out.body = data; this.headersSent = true; },
  };
  await handler({ method: "POST", headers: {}, body }, res);
  return out;
};

const { RACE_MAX_PLAYERS, RACE_FRESH_MS, stationAt, planRound, holdsSeat, raceEnds } = await import("../main-site/api/_lib/race.js");
const open = (await import("../main-site/api/race/open.js")).default;
const newRound = (await import("../main-site/api/round/new.js")).default;
const guess = (await import("../main-site/api/round/guess.js")).default;
const submit = (await import("../main-site/api/leaderboard/submit.js")).default;
const { PartyHost, HOST_PID } = await import("../main-site/js/party-host.js");
const ranked = await import("../main-site/js/ranked.js");

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
};
const KEY = (c) => `${c}`.repeat(20);

/* ---- race.js ---- */

await test("stationAt: same for the same seed, different across seeds, a permutation", () => {
  const race = { seed: "aa" };
  const all = tables.mrtguessr_stations;
  const order = all.map((_, i) => stationAt(race, all, i).id);
  assert.equal(new Set(order).size, all.length);
  assert.deepEqual(order, all.map((_, i) => stationAt(race, all, i).id));
  assert.notDeepEqual(order, all.map((_, i) => stationAt({ seed: "bb" }, all, i).id));
  assert.equal(stationAt(race, all, 99), null);
});

await test("planRound: seats, window, index", () => {
  const race = { stations: 3, turn_seconds: 60, created_at: new Date(clock).toISOString() };
  const base = { mine: null, seated: false, seats: 0 };
  assert.deepEqual(planRound(race, 0, base, "k", clock, 12), { seat: true });
  assert.throws(() => planRound(null, 0, base, "k", clock, 12), { status: 404 });
  assert.throws(() => planRound(race, 3, base, "k", clock, 12), { code: "bad_race_index" });
  assert.throws(() => planRound(race, -1, base, "k", clock, 12), { code: "bad_race_index" });
  assert.throws(() => planRound(race, 1.5, base, "k", clock, 12), { code: "bad_race_index" });
  assert.throws(() => planRound(race, 0, { ...base, seats: RACE_MAX_PLAYERS }, "k", clock, 12), { status: 409, code: "race_full" });
  assert.deepEqual(planRound(race, 1, { ...base, seated: true, seats: RACE_MAX_PLAYERS }, "k", clock, 12), { seat: false });
  const late = clock + RACE_FRESH_MS + 1;
  assert.throws(() => planRound(race, 0, base, "k", late, 12), { status: 410, code: "race_over" });
  assert.deepEqual(planRound(race, 1, { ...base, seated: true }, "k", late, 12), { seat: false }, "a member carries on");
  assert.throws(() => planRound(race, 1, { ...base, seated: true }, "k", raceEnds(race) + 1, 12), { code: "race_over" });
  assert.equal(planRound(race, 0, { ...base, mine: { id: "x" } }, "k", late, 12).existing.id, "x");
  assert.ok(holdsSeat([{ id: "a" }], "a") && !holdsSeat(Array.from({ length: 9 }, (_, i) => ({ id: `${i}` })), "8"));
});

/* ---- the API ---- */

let raceId;
const stationNames = new Set(tables.mrtguessr_stations.map((s) => s.name_en));

await test("open: validates, never returns the seed", async () => {
  assert.equal((await call(open, { client_key: KEY("h"), stations: 0, turn_seconds: 60 })).status, 400);
  assert.equal((await call(open, { client_key: KEY("h"), stations: 3, turn_seconds: 45 })).status, 400);
  assert.equal((await call(open, { client_key: KEY("h"), stations: 99, turn_seconds: 60 })).status, 400);
  assert.equal((await call(open, { client_key: "short", stations: 3, turn_seconds: 60 })).status, 400);
  const r = await call(open, { client_key: KEY("h"), stations: 3, difficulty: "hard", turn_seconds: 60 });
  assert.equal(r.status, 200);
  assert.equal(r.body.difficulty, "hard");
  assert.ok(!("seed" in r.body));
  assert.ok(tables.mrtguessr_races[0].seed.length >= 16);
  raceId = r.body.race_id;
});

const round = (key, index, id = raceId) => call(newRound, { client_key: key, race_id: id, race_index: index });
const answerFor = (roundId) => {
  const row = tables.mrtguessr_rounds.find((r) => r.id === roundId);
  return tables.mrtguessr_stations.find((s) => s.id === row.station_id).name_en;
};

await test("round/new: each player gets their own round, same station at an index, none leaked", async () => {
  const a = await round(KEY("h"), 0);
  const b = await round(KEY("b"), 0);
  assert.equal(a.status, 200);
  assert.notEqual(a.body.round_id, b.body.round_id);
  assert.equal(answerFor(a.body.round_id), answerFor(b.body.round_id));
  assert.equal(a.body.race_id, raceId);
  assert.equal(a.body.difficulty, "hard");
  assert.equal(a.body.turn_seconds, 60);
  assert.ok(!JSON.stringify(a.body).includes("Testville"), "the answer stays on the server");
  const a1 = await round(KEY("h"), 1);
  assert.notEqual(answerFor(a1.body.round_id), answerFor(a.body.round_id));
  assert.equal(answerFor(a1.body.round_id), answerFor((await round(KEY("b"), 1)).body.round_id));
  assert.ok(stationNames.has(answerFor(a1.body.round_id)));
  const rows = tables.mrtguessr_rounds.filter((r) => r.client_key === KEY("h"));
  assert.ok(rows.every((r) => r.client_key === KEY("h")), "under its own client_key");
  assert.equal(rows[0].race_seat, true);
  assert.equal(rows[1].race_seat, false, "only the first round of a player holds a seat");
});

await test("round/new: asking again gives the same round, no duplicate", async () => {
  const before = tables.mrtguessr_rounds.length;
  const again = await round(KEY("b"), 0);
  assert.equal(again.body.round_id, tables.mrtguessr_rounds.find((r) => r.client_key === KEY("b") && r.race_index === 0).id);
  assert.equal(tables.mrtguessr_rounds.length, before);
  // Both at once.
  const [x, y] = await Promise.all([round(KEY("c"), 0), round(KEY("c"), 0)]);
  assert.equal(x.body.round_id, y.body.round_id);
  assert.equal(tables.mrtguessr_rounds.filter((r) => r.client_key === KEY("c")).length, 1);
});

await test("round/new: bad input", async () => {
  assert.equal((await round(KEY("h"), 3)).body.error, "bad_race_index");
  assert.equal((await round(KEY("h"), "0")).body.error, "bad_race_index");
  assert.equal((await round(KEY("h"), 0, "nope")).body.error, "bad_race_id");
  assert.equal((await round(KEY("h"), 0, randomUUID())).body.error, "no_race");
});

await test("round/new: eight seats, and a seat lost in a tie is given back", async () => {
  const opened = await call(open, { client_key: KEY("h"), stations: 2, turn_seconds: 30 });
  const id = opened.body.race_id;
  const keys = "abcdefghij".split("").map(KEY);
  const results = await Promise.all(keys.map((k) => round(k, 0, id)));
  const ok = results.filter((r) => r.status === 200);
  const full = results.filter((r) => r.status === 409);
  assert.equal(ok.length, RACE_MAX_PLAYERS);
  assert.equal(full.length, 2);
  assert.ok(full.every((r) => r.body.error === "race_full"));
  assert.equal(tables.mrtguessr_rounds.filter((r) => r.race_id === id && r.race_seat).length, RACE_MAX_PLAYERS, "the loser's round is gone");
  // A seated player still gets the next station; a stranger still cannot join.
  const seated = keys[results.findIndex((r) => r.status === 200)];
  assert.equal((await round(seated, 1, id)).status, 200);
  assert.equal((await round(KEY("z"), 0, id)).body.error, "race_full");
});

await test("round/new: ten minutes to join, members carry on", async () => {
  const id = (await call(open, { client_key: KEY("h"), stations: 3, turn_seconds: 120 })).body.race_id;
  assert.equal((await round(KEY("m"), 0, id)).status, 200);
  clock += RACE_FRESH_MS + 1000;
  assert.equal((await round(KEY("n"), 0, id)).body.error, "race_over");
  assert.equal((await round(KEY("m"), 1, id)).status, 200);
  clock = realNow();
});

await test("solo rounds are unchanged", async () => {
  const r = await call(newRound, { client_key: KEY("s") });
  assert.equal(r.status, 200);
  const row = tables.mrtguessr_rounds.find((x) => x.id === r.body.round_id);
  assert.equal(row.race_id, null);
  assert.equal(r.body.race_id, undefined);
});

await test("a ranked round is solved and submitted like a solo one", async () => {
  const r = await round(KEY("h"), 0);
  const solved = await call(guess, { client_key: KEY("h"), round_id: r.body.round_id, guess: answerFor(r.body.round_id) });
  assert.equal(solved.body.correct, true);
  assert.ok(solved.body.score > 0);
  const sub = await call(submit, { round_id: r.body.round_id, name: "Tester" });
  assert.equal(sub.status, 200);
  assert.equal(tables.mrtguessr_leaderboard.at(-1).round_id, r.body.round_id);
  assert.equal((await call(submit, { round_id: r.body.round_id, name: "Tester" })).status, 409);
  // The same round back after a reload keeps its result.
  const again = await round(KEY("h"), 0);
  assert.equal(again.body.solved, true);
  // Someone else's round is not theirs to play.
  const other = await call(guess, { client_key: KEY("b"), round_id: r.body.round_id, guess: "x" });
  assert.equal(other.status, 404);
});

/* ---- the host ---- */

const stations = { rows: tables.mrtguessr_stations, byName: new Map(tables.mrtguessr_stations.map((s) => [s.name_en.toLowerCase(), s])) };

await test("PartyHost: a ranked game only keeps the clock and the reports", () => {
  const host = new PartyHost({ stations, name: "H", code: "ABC234", online: true });
  clearInterval(host.timer);
  host.net = { send() {}, dismiss() {}, dropId() {}, close() {} };
  host.onJoin("peerA", { pid: "pidAAAAAAAA", name: "Ann" });
  host.setSettings({ stations: 2, turn: 30 });
  host.start({ raceId: "race-1" });
  const r = host.room;
  assert.equal(r.ranked, true);
  assert.equal(r.order.length, 2);
  assert.ok(!r.order.some((n) => stations.byName.has(n.toLowerCase())), "no station names on the host");
  host.beginTurn(Date.now());
  assert.equal(r.turn.station, null);
  assert.equal(host.snapshotFor("host").ranked, true);
  assert.equal(host.snapshotFor("host").race_id, "race-1");
  assert.equal(host.snapshotFor("host").round, null);

  // Guesses are not judged here.
  host.act("pidAAAAAAAA", { action: "guess", text: "Testville A" });
  assert.equal(r.phase, "turn");
  // Reports: clamped, per station, only your own.
  host.act("pidAAAAAAAA", { action: "report", index: 1, done: true, how: "solved", points: 500 });
  assert.equal(r.turn.reports.pidAAAAAAAA.done, false, "a report for another station is ignored");
  host.act("pidAAAAAAAA", { action: "report", index: 0, done: true, how: "solved", points: 999999 });
  assert.equal(r.turn.reports.pidAAAAAAAA.points, 4000);
  host.act("pidAAAAAAAA", { action: "report", index: 0, done: true, how: "gave_up", points: 700 });
  assert.equal(r.turn.reports.pidAAAAAAAA.points, 0, "only a solved station scores");
  assert.equal(r.phase, "turn", "the host has not reported yet");
  host.act("pidAAAAAAAA", { action: "report", index: 0, done: true, how: "solved", points: 800 });
  host.act(HOST_PID, { action: "report", index: 0, done: true, how: "gave_up", points: 0 });
  assert.equal(r.phase, "result", "everybody here is done");
  assert.equal(host.seat("pidAAAAAAAA").total, 800);
  assert.equal(host.seat("pidAAAAAAAA").solved, 1);
  const players = host.snapshotFor("host").players;
  assert.equal(players.find((p) => p.pid === "pidAAAAAAAA").points, 800);
  r.phase = "final";
  host.playAgain();
  assert.equal(r.ranked, false);
  assert.equal(r.race_id, null);
});

await test("PartyHost: without a race id the game is the unranked one", () => {
  const host = new PartyHost({ stations, name: "H", code: "ABC234", online: true });
  clearInterval(host.timer);
  host.net = { send() {}, dismiss() {}, dropId() {}, close() {} };
  host.onJoin("peerA", { pid: "pidAAAAAAAA", name: "Ann" });
  host.start();
  assert.equal(host.room.ranked, false);
  assert.ok(stations.byName.has(host.room.order[0].toLowerCase()));
  assert.equal(host.snapshotFor("host").ranked, false);
});

await test("ranked.js: the party's round and what is reported", () => {
  const view = { round_id: "r", mask: "T___", length: 4, hints: { colors: [] }, score: 900, solved: true, gave_up: false, expired: false, next_hint: null, answer: { name_en: "Test" } };
  const p = ranked.partyRound(view, 3);
  assert.equal(p.id, 3);
  assert.equal(p.solved, true);
  assert.equal(p.next_reveal_in, null);
  assert.deepEqual(ranked.reportOf(view, 3), { index: 3, done: true, how: "solved", points: 900 });
  assert.deepEqual(ranked.reportOf({ ...view, solved: false, expired: true }, 3), { index: 3, done: true, how: "out", points: 0 });
  assert.deepEqual(ranked.reportOf({ ...view, solved: false }, 3), { index: 3, done: false, how: null, points: 0 });
  assert.equal(ranked.partyRound(null, 0), null);
  assert.ok(ranked.isFinalError({ code: "race_full" }) && !ranked.isFinalError({ code: "offline" }));
});

Date.now = realNow;
const total = (await import("node:fs")).readFileSync(new URL(import.meta.url), "utf8").match(/^await test\(/gm).length;
if (passed !== total) {
  console.error(`FAIL: ${passed} of ${total} tests passed`);
  process.exit(1);
}
console.log(`ranked ok: ${passed} tests`);
