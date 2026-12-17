// The saved room: pack, parse and the 15 minute limit.
import assert from "node:assert/strict";
import { packRoom, parseRoom, ROOM_TTL_MS } from "../main-site/js/party-host.js";

const room = { seats: [{ pid: "host" }], phase: "lobby" };
const t = 1_700_000_000_000;
const raw = packRoom("ABC123", room, t);
assert.equal(parseRoom(raw, t + 1000).code, "ABC123");
assert.equal(parseRoom(raw, t + ROOM_TTL_MS + 1), null);
assert.equal(parseRoom(raw, t - 120_000), null);
assert.equal(parseRoom(JSON.stringify({ code: "A", room }), t), null);
assert.equal(parseRoom("nope", t), null);
assert.equal(parseRoom(null, t), null);
console.log("room ok");
