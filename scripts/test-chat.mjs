#!/usr/bin/env node
// Chat: the word filter, the rate limit, and the host's relay and kick rules,
// with no DOM and no network. Run: node scripts/test-chat.mjs

import assert from "node:assert/strict";
import { cleanChat, makeRateLimit, CHAT_MAX } from "../main-site/js/chat-core.js";
import { PartyHost, HOST_PID } from "../main-site/js/party-host.js";
import { getPlayerId, validPlayerId } from "../main-site/js/player-id.js";

// The hidden player id, with stubbed storage.
const mem = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};
globalThis.window = { sessionStorage: mem(), localStorage: mem() };
globalThis.localStorage = window.localStorage;
const idA = getPlayerId();
assert.equal(getPlayerId(), idA);
assert.equal(localStorage.getItem("uwugames.playerId"), idA);
assert.equal(validPlayerId(idA), idA);
for (const bad of [42, null, undefined, {}, "short", "x".repeat(65), "has space 12345678", "bad_chars!!!!!!"]) assert.equal(validPlayerId(bad), null);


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


// The hidden id: a kick bans it too, so a new peer id and a new seat id do not
// help. It is never put in a snapshot or a chat line.
const HID = "11111111-2222-3333-4444-555555555555";
const host2 = new PartyHost({ stations: { rows: [], byName: new Map() }, name: "Hosty", code: "ABCDEF", online: true });
clearInterval(host2.timer);
host2.net = net;
host2.onJoin("peerC", { pid: "pidCCCCCCCC", hid: HID, name: "Cat" });
assert.ok(host2.seat("pidCCCCCCCC"));
assert.equal(JSON.stringify(host2.snapshotFor("pidCCCCCCCC")).includes(HID), false);
host2.kick("pidCCCCCCCC");
assert.deepEqual(JSON.parse(window.sessionStorage.getItem("mrtguessr.party.bannedPids")), [HID]);
sent.length = 0;
host2.onJoin("peerC2", { pid: "pidDDDDDDDD", hid: HID, name: "Cat again" });
assert.deepEqual(sent[0], { dismissed: "peerC2", m: { type: "kicked" } });
assert.equal(host2.seat("pidDDDDDDDD"), undefined);
// A junk id is ignored, not trusted: a different guest still gets in.
host2.onJoin("peerE", { pid: "pidEEEEEEEE", hid: "bad id!", name: "Eve" });
assert.ok(host2.seat("pidEEEEEEEE"));

// A host reload that re-hosts the same code keeps the bans.
const saved = JSON.parse(JSON.stringify({ code: "ABCDEF", room: host2.room }));
const host3 = new PartyHost({ stations: { rows: [], byName: new Map() }, name: "Hosty", saved });
clearInterval(host3.timer);
host3.net = net;
sent.length = 0;
host3.onJoin("peerC3", { pid: "pidFFFFFFFF", hid: HID, name: "Cat" });
assert.deepEqual(sent[0], { dismissed: "peerC3", m: { type: "kicked" } });
const host4 = new PartyHost({ stations: { rows: [], byName: new Map() }, name: "Hosty", code: "ABCDEF", online: true, resumed: true });
clearInterval(host4.timer);
assert.ok(host4.bannedIds.has(HID));
// A brand-new game starts clean.
const host5 = new PartyHost({ stations: { rows: [], byName: new Map() }, name: "Hosty" });
clearInterval(host5.timer);
assert.equal(host5.bannedIds.size, 0);
assert.equal(window.sessionStorage.getItem("mrtguessr.party.bannedPids"), null);

// The hidden id is only in the hello: never in the connect metadata.
import { readFileSync } from "node:fs";
import { mock } from "node:test";
import { Host, Guest, PROTOCOL_VERSION } from "../main-site/js/p2p.js";
const partySrc = readFileSync(new URL("../main-site/js/party.js", import.meta.url), "utf8");
const connectCall = partySrc.match(/g\.connect\(code, \{[^}]*\}/)[0];
assert.equal(/hid|getPlayerId/.test(connectCall), false);
assert.match(partySrc, /hid: getPlayerId\(\)/); // passed to the hello instead
assert.equal(readFileSync(new URL("../main-site/js/p2p.js", import.meta.url), "utf8").match(/peer\.connect\([^)]*\)/)[0].includes("hid"), false);

const fakeLink = (peer, metadata) => {
  const h = {};
  return {
    peer, metadata, open: true, closed: false, sent: [],
    on(ev, fn) { h[ev] = fn; },
    emit(ev, x) { h[ev]?.(x); },
    send(m) { this.sent.push(m); },
    close() { this.closed = true; h.close?.(); },
  };
};
{
  // The guest puts it in the hello.
  const g = new Guest();
  g.hid = HID;
  g.link = fakeLink("host", {});
  g.onLinkOpen(g.link);
  assert.deepEqual(g.link.sent[0], { type: "hello", v: PROTOCOL_VERSION, hid: HID });

  mock.timers.enable({ apis: ["setTimeout"] });
  const hn = new Host({ maxGuests: 1 });
  const joined = [];
  hn.addEventListener("join", ({ detail }) => joined.push(detail));
  hn.vet = (peer, md) => !(md.hid === HID);
  const open = (link) => { hn.bindLink(link); link.emit("open"); return link; };

  // A seated guest is not displaced by a link that has not said hello.
  const old = open(fakeLink("p1", { pid: "pidAAAAAAAA" }));
  old.emit("data", { type: "hello", v: PROTOCOL_VERSION });
  assert.equal(hn.links.size, 1);
  const quiet = open(fakeLink("p2", { pid: "pidBBBBBBBB" }));
  assert.equal(hn.links.has("p2"), false);
  assert.equal(old.closed, false);
  // No hello within 10 s: dropped, the incumbent untouched.
  mock.timers.tick(9999);
  assert.equal(quiet.closed, false);
  mock.timers.tick(1);
  assert.equal(quiet.closed, true);
  assert.equal(old.closed, false);
  // A banned hidden id under a new peer id: kicked before any seat or displacement.
  const bad = open(fakeLink("p3", { pid: "pidCCCCCCCC" }));
  bad.emit("data", { type: "chat", text: "x" }); // ignored until hello
  bad.emit("data", { type: "hello", v: PROTOCOL_VERSION, hid: HID });
  assert.deepEqual(bad.sent, [{ type: "kicked" }]);
  assert.equal(bad.closed, true);
  assert.equal(hn.links.has("p3"), false);
  assert.equal(old.closed, false);
  assert.equal(joined.length, 1);
  // A different player is turned away and the incumbent keeps the seat.
  const stranger = open(fakeLink("p4", { pid: "pidDDDDDDDD" }));
  stranger.emit("data", { type: "hello", v: PROTOCOL_VERSION });
  assert.deepEqual(stranger.sent, [{ type: "full" }]);
  assert.equal(stranger.closed, true);
  assert.equal(old.closed, false);
  // The same player on a new link replaces the old one; the join carries the hello's id.
  const good = open(fakeLink("p6", { pid: "pidAAAAAAAA" }));
  good.emit("data", { type: "hello", v: PROTOCOL_VERSION, hid: "22222222-2222-3333-4444-555555555555" });
  assert.equal(old.closed, true);
  assert.equal(joined.at(-1).metadata.hid, "22222222-2222-3333-4444-555555555555");
  // Closing the host clears pending links.
  const waiting = open(fakeLink("p5", { pid: "pidEEEEEEEE" }));
  hn.close();
  assert.equal(waiting.closed, true);
  assert.equal(hn.pending.size, 0);
  mock.timers.reset();
}

// Junk in storage makes a new id.
const junkStore = mem();
junkStore.setItem("uwugames.playerId", "no");
const ids = await import("../main-site/js/player-id.js?fresh");
globalThis.localStorage = junkStore;
const fresh = ids.getPlayerId();
assert.notEqual(fresh, "no");
assert.ok(validPlayerId(fresh));
assert.equal(junkStore.getItem("uwugames.playerId"), fresh);

console.log("chat ok");
