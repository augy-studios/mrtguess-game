// The host's seat decision: a stranger never takes a held seat.
import assert from "node:assert/strict";
import { seatDecision } from "../main-site/js/p2p.js";

const d = (maxGuests, heldPids, pid) => seatDecision({ maxGuests, heldPids, pid });

assert.equal(d(1, [], "AAAAAAAA"), "seat");
assert.equal(d(1, ["AAAAAAAA"], "AAAAAAAA"), "seat"); // same pid: reconnect
assert.equal(d(1, ["AAAAAAAA"], "BBBBBBBB"), "full"); // third device
assert.equal(d(1, ["AAAAAAAA"], undefined), "full"); // old build, no pid
assert.equal(d(1, [null], undefined), "full");
assert.equal(d(3, ["A", "B", "C"], "B"), "seat"); // reclaims its own seat
assert.equal(d(3, ["A", "B", "C"], "D"), "full");
assert.equal(d(3, ["A", "B"], "D"), "seat");
console.log("seat ok");
