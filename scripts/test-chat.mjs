#!/usr/bin/env node
// Chat: the word filter, the rate limit, and the host's relay and kick rules,
// with no DOM and no network. Run: node scripts/test-chat.mjs

import assert from "node:assert/strict";
import { cleanChat, makeRateLimit, CHAT_MAX } from "../main-site/js/chat-core.js";
import { PartyHost, HOST_PID } from "../main-site/js/party-host.js";

// The filter.
assert.equal(cleanChat("hello there"), "hello there");
assert.equal(cleanChat("  lots   of\nspace  "), "lots of space");
assert.equal(cleanChat("   "), null);
assert.equal(cleanChat("x".repeat(500)).length <= CHAT_MAX, true);
assert.equal(cleanChat("visit www.evil.com now"), "visit [link] now");

// The limit: 3 in 5 seconds per sender.
const lim = makeRateLimit();
assert.deepEqual([0, 1, 2, 3].map((i) => lim.allow("a", 1000 + i)), [true, true, true, false]);
assert.equal(lim.allow("b", 1004), true);
assert.equal(lim.allow("a", 7000), true);

// The host: a fake network records what is sent.
const sent = [];
const net = {
  send: (m, to) => sent.push({ m, to }),
  dismiss: (id, m) => sent.push({ dismissed: id, m }),
  dropId() {},
  close() {},
};
const host = new PartyHost({ stations: { rows: [], byName: new Map() }, name: "Hosty" });
clearInterval(host.timer);
host.net = net;
const join = (id, pid, name) => host.onJoin(id, { pid, name });
join("peerA", "pidAAAAAAAA", "Ann");
join("peerB", "pidBBBBBBBB", "Bob");
const events = [];
host.addEventListener("chat", (e) => events.push(e.detail));
host.addEventListener("chat-slow", () => events.push("slow"));

sent.length = 0;
host.onMessage("peerA", { type: "chat", text: "  hi   all ", name: "Mallory", from: "host" });
assert.equal(events.length, 1);
assert.deepEqual(events[0], { type: "chat", from: "pidAAAAAAAA", name: "Ann", text: "hi all" });
assert.deepEqual(sent.map((x) => x.to).sort(), ["peerA", "peerB"]);

// Junk is dropped, a link is dropped, a non-string is dropped.
sent.length = 0;
host.onMessage("peerA", { type: "chat", text: 42 });
host.onMessage("peerA", { type: "chat", text: "   " });
assert.equal(sent.length, 0);

// Unknown senders are ignored.
host.onMessage("peerZ", { type: "chat", text: "hi" });
assert.equal(sent.length, 0);

// Rate limit: the sender alone is told to slow down.
sent.length = 0;
for (let i = 0; i < 5; i++) host.onMessage("peerB", { type: "chat", text: `m${i}` });
assert.equal(sent.filter((x) => x.m.type === "chat").length, 3 * 2);
assert.deepEqual(sent.filter((x) => x.m.type === "chatSlow").map((x) => x.to), ["peerB", "peerB"]);

// The host's own messages use the same path, and tell only the host to slow.
events.length = 0;
sent.length = 0;
for (let i = 0; i < 4; i++) host.chat(HOST_PID, `h${i}`);
assert.equal(events.filter((e) => e !== "slow").length, 3);
assert.equal(events.at(-1), "slow");
assert.equal(sent.some((x) => x.m.type === "chatSlow"), false);

// Kick: told, seat freed, and the player id refused afterwards.
sent.length = 0;
host.kick("pidAAAAAAAA");
assert.deepEqual(sent[0], { dismissed: "peerA", m: { type: "kicked" } });
assert.equal(host.seat("pidAAAAAAAA"), undefined);
assert.equal(host.peers.has("peerA"), false);
sent.length = 0;
join("peerA2", "pidAAAAAAAA", "Ann");
assert.deepEqual(sent[0], { dismissed: "peerA2", m: { type: "kicked" } });
assert.equal(host.seat("pidAAAAAAAA"), undefined);
host.kick(HOST_PID); // the host cannot remove itself
assert.ok(host.seat(HOST_PID));
// The ban is in the saved room, so a reloaded host keeps it.
assert.ok(host.room.banned.includes("pidAAAAAAAA"));

console.log("chat ok");
