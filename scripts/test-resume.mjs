#!/usr/bin/env node
// Online matches after a reload: the stored match record, and a host that
// reopens on the same code. Run: node scripts/test-resume.mjs

import assert from "node:assert/strict";
import { MATCH_TTL_MS, matchRecord, readMatch } from "../main-site/js/match-resume.js";
import { PartyHost } from "../main-site/js/party-host.js";

const now = 1_000_000_000_000;
const rec = matchRecord({ role: "guest", code: "ABC234", size: 4, players: [{ name: "A", host: true }], settings: { turn: "1 min each" } }, now);

assert.deepEqual(readMatch(JSON.stringify(rec), now + 1000), { fresh: rec });
assert.ok(readMatch(JSON.stringify(rec), now + MATCH_TTL_MS + 1).stale, "older than 15 minutes is stale");
assert.ok(readMatch(JSON.stringify(rec), now + MATCH_TTL_MS - 1).fresh);
assert.equal(readMatch(null), null);
assert.equal(readMatch("not json"), null);
assert.equal(readMatch(JSON.stringify({ ...rec, role: "admin" }), now), null);
assert.equal(readMatch(JSON.stringify({ ...rec, code: "a b" }), now), null);
assert.ok(readMatch(JSON.stringify({ ...rec, t: now + 3_600_000 }), now).stale, "a time in the future is not trusted");

// A reopened online host keeps its code, its settings and its online flag.
const stations = { rows: [], byName: new Map() };
const first = new PartyHost({ stations, name: "Hosty", code: "ABC234", online: true });
clearInterval(first.timer);
first.setSettings({ difficulty: "hard", turn: 30 });
const saved = JSON.parse(JSON.stringify({ code: first.code, room: first.room }));
const again = new PartyHost({ stations, name: "Hosty", saved });
clearInterval(again.timer);
assert.equal(again.code, "ABC234");
assert.equal(again.online, true);
assert.equal(again.room.settings.difficulty, "hard");
assert.equal(again.room.settings.turn, 30);
assert.equal(again.snapshotFor("host").online, true);

console.log("resume ok");
