// Party games: up to eight people on one network, one station at a time,
// everybody on their own device.
//
// One device hosts: party-host.js runs the game there. The rest join with
// its code over a direct link (p2p.js, from docs/STUN-p2p-spec.md). Both kinds
// of device draw the same snapshot with the code below; the host draws its
// own, and guests draw what the host sends them twenty times a second.
// Nothing a guest does shows as done until a snapshot says so.
//
// A guest whose direct link cannot open tries once more through a Cloudflare
// TURN relay (docs/CFTURN-p2p-spec.md). If the relay is unavailable, it reads
// exactly as the STUN-only build did.

import {
  Guest, normaliseCode, isValidCode, isRelayed, CODE_LENGTH,
  getRelayIceServers, RELAY_TIMEOUT_MS, generateCode,
} from "./p2p.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { api, clientKey } from "./api.js";
import { RankedPlay, describeError, isFinalError, partyRound, reportOf } from "./ranked.js";
import { HOST_PID, LENGTHS, MAX_PLAYERS, PARTY_STATIONS_DEFAULT, PARTY_TURNS, PartyHost, cleanSeatName, forgetRoom, savedRoom } from "./party-host.js";
import { DEFAULT_DIFFICULTY, PARTY_TURN_DEFAULT, DIFFICULTIES, HINT_LABELS, TURN_LIMITS, describeTurn, difficultyOf, lengthMultiplier } from "./rules.js";
import { loadStations } from "./stations.js";
import { qrToSvg } from "./qr.js";
import { altNames, breakdown, clock, codeChips, hintRows, laterHintRows, maskMarkup, stationCount } from "./round-view.js";
import { clearStation, showStation } from "./map.js";
import { applyMapStyle, getSettings, saveSettings } from "./settings.js";
import { openReplay, partyReplayLink, shareLink } from "./replay.js";
import { currentView, escapeHtml, hydrateIcons, showView } from "./ui.js";
import { MATCH_TTL_MS, ONLINE_KEY, matchRecord, readMatch } from "./match-resume.js";
import { getPlayerId } from "./player-id.js";
import { chatIncoming, chatLive, chatPlayers, chatSlow, chatSystem, initChat } from "./chat.js";

const PANELS = ["partyStart", "partySearch", "partyMatched", "partyNotice", "partyLobby", "partyReady", "partyPlay", "partyResult", "partyFinal"];
const NAME_KEY = "mrtguessr.party.name";
const PID_KEY = "mrtguessr.party.pid";
const SIZE_KEY = "mrtguessr.match.size";
const LAST_CODE_KEY = "mrtguessr.party.lastCode";
// In session storage: this tab was in a game as a guest, so a reload rejoins.
const GUEST_KEY = "mrtguessr.party.guest";
// In session storage: the code that last needed the relay, so a reconnect to
// it skips the direct attempt that failed before.
const RELAY_KEY = "mrtguessr.party.relayCode";
// Online matches. A host starts the game when the match is full, or after
// this long with two or more players; a guest keeps trying a host that has
// not registered yet for this long, once every RETRY_UNAVAILABLE_MS.
const MATCH_WAIT_MS = 30_000;
const MATCH_JOIN_MS = 20_000;
const RETRY_UNAVAILABLE_MS = 2000;
const MATCH_HOLD_MS = 2000;
const MATCH_MAX = MAX_PLAYERS;
// A direct attempt still connecting after this long warms the relay
// credentials, in case it fails.
const PREFETCH_AFTER_MS = 5000;
// After a dropped link: try again with these waits (the last repeats), for
// this long in all.
const RETRY_DELAYS = [1500, 3000, 5000];
const RECONNECT_MS = 120_000;
// Nothing from the host for this long reads as a stale link.
const STALE_MS = 2000;
// ...and this long reads as a host that is gone.
const HOST_GONE_MS = 6000;

const $ = (id) => document.getElementById(id);

const store = (kind) => ({
  get(key) {
    try {
      return window[kind].getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      if (value == null) window[kind].removeItem(key);
      else window[kind].setItem(key, value);
    } catch {
      // Blocked storage: nothing remembered, nothing broken.
    }
  },
});
const local = store("localStorage");
const session = store("sessionStorage");

let role = null; // null, "host" or "guest"
let room = null; // PartyHost, hosting
let guest = null; // Guest, joining
let code = ""; // the code a guest is on
let mode = "direct"; // this attempt: "direct" (STUN only) or "relay"
let viaRelay = false; // the open link goes through the relay
let attemptSeq = 0;
let prefetch = null;
let prefetchTimer = null;
let snap = null;
let lastHeard = 0;
let retries = 0;
let reconnectUntil = 0; // Date.now() deadline while rejoining a lost host
let retryTimer = null;
let customLength = false;
let search = null; // MatchSearch, while looking for a match
let searchTimer = null;
// The online match this tab is in: { role, size, code, until, seen, hostFailed, holdUntil, holdTimer, autoTimer, startedAt }
let matchCtx = null;
let matchSize = 4;
let shownMask = "";
// A ranked online match: this device's server rounds, the host's latest
// snapshot as sent, how the last action went, and what was last reported.
let rp = null;
let rawSnap = null;
let rankedFeedback = null;
let rankedBusy = false;
let reportedKey = "";
let reportedAt = 0;
let rankedSubmitted = new Set(); // round ids already on the leaderboard
let rankedAutoDone = null;
let starting = false;
let wakeLock = null;
const drawn = {};
let armed = { hint: null, giveUp: null, leave: null };

/* ---- small things ---- */

function once(key, value, draw) {
  if (drawn[key] === value) return;
  drawn[key] = value;
  draw();
}

function resetDrawn() {
  for (const key of Object.keys(drawn)) delete drawn[key];
  shownMask = "";
}

const SESSION_PANELS = new Set(["partyLobby", "partyReady", "partyPlay", "partyResult", "partyFinal"]);
// Who was in the party at the last snapshot, for "Bob joined" lines.
let chatSeen = null;

function showPanel(id) {
  if (!SESSION_PANELS.has(id) && id !== "partyNotice") endChat();
  for (const p of PANELS) {
    const el = $(p);
    const on = p === id;
    if (el.classList.contains("hidden") === on) el.classList.toggle("hidden", !on);
  }
}

// A match that is still being played stays fresh for a reload.
let touchedAt = 0;
function touchMatch() {
  if (!matchCtx || !role || Date.now() - touchedAt < 30_000) return;
  touchedAt = Date.now();
  const m = readMatch(session.get(ONLINE_KEY))?.fresh;
  if (m) session.set(ONLINE_KEY, JSON.stringify({ ...m, t: touchedAt }));
}

// The tab was reloaded in an online match. The host reopens the same code as
// an ordinary party; a guest rejoins it. No new search.
function resumeMatch(m) {
  matchCtx = {
    role: m.role,
    size: m.size,
    code: m.code,
    until: Date.now() + MATCH_JOIN_MS,
    seen: true,
    resumed: true,
    hostFailed: false,
    holdUntil: 0,
    holdTimer: null,
    autoTimer: null,
    startedAt: Date.now(),
  };
  touchedAt = 0;
  showView("party");
  $("partyBar").classList.add("hidden");
  keepAwake(true);
  if (m.role === "guest") {
    code = m.code;
    role = "guest";
    retries = 0;
    resetDrawn();
    session.set(GUEST_KEY, m.code);
    notice("Rejoining your online match.", { icon: "users" });
    connect();
  }
}

function endChat() {
  chatSeen = null;
  chatLive(false);
  closeRanked();
}

/* ---- ranked online matches ---- */

function closeRanked() {
  rp?.close();
  rp = null;
  rawSnap = null;
  rankedFeedback = null;
  reportedKey = "";
  rankedSubmitted = new Set();
  rankedAutoDone = null;
}

function openRanked(raceId) {
  closeRanked();
  const p = new RankedPlay(raceId);
  rp = p;
  p.addEventListener("change", () => rp === p && rawSnap && draw(rawSnap));
  p.addEventListener("error", ({ detail }) => {
    if (rp !== p) return;
    if (!isFinalError(detail.err)) setTimeout(() => rp === p && p.retry(detail.index), 3000);
    if (rawSnap) draw(rawSnap);
  });
}

// The host's snapshot with this device's own round in it, when the match is
// ranked: the host never sees a station, so the round, the answer and what
// the buttons do all come from the server.
function withRanked(s) {
  if (!s.ranked || !s.race_id) {
    if (rp) closeRanked();
    return s;
  }
  if (!rp || rp.raceId !== s.race_id) openRanked(s.race_id);
  rawSnap = s;
  const index = s.index;
  if (s.phase === "turn") rp.ensure(index);
  if (s.phase === "result") rp.reveal(index);
  const view = rp.view(index);
  const out = { ...s, round: null, answer: null, wait: null };
  if (s.phase === "turn" || s.phase === "result") {
    out.round = partyRound(view, index);
    if (out.round && rankedFeedback?.index === index) out.round.feedback = rankedFeedback;
    if (!view) {
      const err = rp.failed.get(index);
      out.wait = err ? describeError(err) : "Getting your station.";
    }
    if (view?.answer && s.phase === "result") out.answer = view.answer;
  }
  if (s.phase === "turn" && view) sendReport(view, index);
  return out;
}

function sendReport(view, index) {
  const r = reportOf(view, index);
  const key = JSON.stringify(r);
  // Again every few seconds, in case the host reloaded or the link dropped.
  if (key === reportedKey && Date.now() - reportedAt < 3000) return;
  reportedKey = key;
  reportedAt = Date.now();
  if (role === "host") room?.act(HOST_PID, { action: "report", ...r });
  else guest?.send({ type: "input", action: "report", ...r });
}

async function rankedInput(action, extra) {
  const index = snap?.index;
  if (!rp || rankedBusy || index == null || !rp.view(index)) return;
  const kind = action === "giveup" ? "giveup" : action;
  rankedBusy = true;
  const say = (text, tone) => {
    rankedFeedback = { index, id: (rankedFeedback?.id ?? 0) + 1, text, tone };
  };
  try {
    const out = await rp.act(index, kind, extra.text);
    if (kind === "guess") {
      if (out?.solved) say(`Solved for ${out.score} points.`, "ok");
      else say(`Not ${extra.text}. 20 points off.`, "miss");
    } else if (kind === "hint") {
      say(`${HINT_LABELS[out?.bought_tier] ?? "A"} hint, ${out?.penalty ?? 0} points off.`, "");
    } else say("You gave up on this one.", "");
  } catch (err) {
    say(err?.message || "That did not go through.", "error");
    rp.refresh(index);
  } finally {
    rankedBusy = false;
    if (rawSnap) draw(rawSnap);
  }
}

// Starting a game: an online match first opens a ranked match on the server.
// If that fails (migration not applied, offline) the game is played
// Unranked, judged by the host as a party game is.
async function startGame() {
  const r = room;
  if (!r || starting || !r.canStart()) return;
  if (!r.online) {
    r.start();
    return;
  }
  starting = true;
  let raceId = null;
  try {
    const st = r.room.settings;
    raceId = (await api.openRace({ stations: st.stations, difficulty: st.difficulty, turn_seconds: st.turn })).race_id;
  } catch {
    raceId = null;
  }
  starting = false;
  if (room === r) r.start({ raceId });
}

// Adds every solved station of the match to the leaderboard, in order.
async function submitRanked(name, auto = false) {
  const msg = $("pfSubmitMsg");
  const btn = $("pfSubmitBtn");
  if (!rp) return;
  const todo = [...rp.views.values()].filter((v) => v.solved && !rankedSubmitted.has(v.round_id));
  if (!todo.length) {
    msg.textContent = "Nothing left to add.";
    return;
  }
  btn.disabled = true;
  msg.textContent = auto ? `Adding as ${name}.` : "Adding.";
  let added = 0;
  let skipped = 0;
  let last = null;
  let failure = "";
  for (const v of todo.sort((a, b) => a.race_index - b.race_index)) {
    try {
      last = await api.submit(v.round_id, name);
      rankedSubmitted.add(v.round_id);
      added += 1;
    } catch (err) {
      if (["already_submitted", "expired", "too_fast", "overlap"].includes(err.code)) {
        rankedSubmitted.add(v.round_id);
        skipped += 1;
      } else {
        failure = err.code === "offline" ? "No connection. Try again once you are back online." : err.message || "That did not go through.";
        break;
      }
    }
  }
  if (last) {
    saveSettings({ name: last.name });
    msg.textContent =
      `Added ${added} ${added === 1 ? "station" : "stations"} as ${last.name}. Best score ${last.best_score}, ranked ${last.rank}. ` +
      `Total ${last.total}, ranked ${last.total_rank}.` +
      (skipped ? ` ${skipped} could not be added.` : "");
  } else msg.textContent = failure || (skipped ? "None of them could be added." : "");
  if (failure && last) msg.textContent += ` ${failure}`;
  if (!failure) btn.disabled = [...rp.views.values()].every((v) => !v.solved || rankedSubmitted.has(v.round_id));
}

function sendChat(text) {
  if (role === "host") room?.chat(HOST_PID, text);
  else if (role === "guest") guest?.send({ type: "chat", text });
}

// Keeps the chat panel in step with the snapshot: who can be muted, and who
// came and went.
function syncChat(s) {
  chatLive(true, s.you);
  chatPlayers(s.players, s.you);
  const here = new Map(s.players.filter((p) => p.here && !p.left).map((p) => [p.pid, p.name]));
  if (chatSeen) {
    for (const [pid, name] of here) if (!chatSeen.has(pid) && pid !== s.you) chatSystem(`${name} joined`);
    for (const [pid, name] of chatSeen) if (!here.has(pid) && pid !== s.you) chatSystem(`${name} left`);
  }
  chatSeen = here;
}

function removePlayer(pid, name) {
  if (role !== "host" || !room) return;
  if (!window.confirm(`Remove ${name}?`)) return;
  room.kick(pid);
  chatSystem(`${name} was removed`);
}

function playerId() {
  let pid = local.get(PID_KEY);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(pid ?? "")) {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    pid = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    local.set(PID_KEY, pid);
  }
  return pid;
}

function savedName() {
  return cleanSeatName(local.get(NAME_KEY) ?? "") || getSettings().name || "";
}

// The name in the start panel, saved for next time, or null with a nudge.
function takeName() {
  const name = cleanSeatName($("partyName").value);
  if (!name) {
    startMsg("Enter your name first.");
    $("partyName").focus();
    return null;
  }
  local.set(NAME_KEY, name);
  return name;
}

function startMsg(text) {
  $("partyStartMsg").textContent = text;
}

async function keepAwake(on) {
  if (!on) {
    const lock = wakeLock;
    wakeLock = null;
    lock?.release?.().catch(() => {});
    return;
  }
  if (wakeLock || !("wakeLock" in navigator) || document.hidden) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => (wakeLock = null));
  } catch {
    // Refused, or not on this browser. The screen may sleep; that is all.
  }
}

function joinUrl(c) {
  return `${location.origin}/join?id=${c}`;
}

/* ---- in and out of party mode ---- */

function enterParty() {
  showView("party");
  if (!role) toStart();
}

function toStart(message = "") {
  clearMatch();
  role = null;
  snap = null;
  resetDrawn();
  $("partyBar").classList.add("hidden");
  $("partyName").value = $("partyName").value || savedName();
  const last = normaliseCode(local.get(LAST_CODE_KEY));
  if (!$("joinCode").value && isValidCode(last)) $("joinCode").value = last;
  startMsg(message);
  showPanel("partyStart");
  keepAwake(false);
}

function backToSolo() {
  if (role) return;
  stopSearch();
  if (location.pathname === "/join") history.replaceState(null, "", "/");
  showView("solo");
}

/* ---- online matches ---- */

// The name last used on the leaderboard, else none (the server shows "Player").
function leaderboardName() {
  return cleanSeatName(getSettings().name ?? "");
}

function matchSeatName() {
  return leaderboardName() || "Player";
}

function matchStatus(text) {
  $("matchStatus").textContent = text;
}

// What this player would host with, as short display strings.
function hostOptions() {
  return {
    stations: stationCount(PARTY_STATIONS_DEFAULT),
    difficulty: difficultyOf(DEFAULT_DIFFICULTY).label,
    turn: `${describeTurn(PARTY_TURN_DEFAULT)} each`,
  };
}

function stopSearch() {
  clearInterval(searchTimer);
  searchTimer = null;
  const s = search;
  search = null;
  s?.cancel();
}

function clearMatch() {
  stopSearch();
  session.set(ONLINE_KEY, null);
  if (!matchCtx) return;
  clearTimeout(matchCtx.holdTimer);
  clearInterval(matchCtx.autoTimer);
  matchCtx = null;
}

function startSearch(size = matchSize) {
  clearMatch();
  startMsg("");
  matchSize = size;
  local.set(SIZE_KEY, String(size));
  const s = new MatchSearch({
    clientKey: clientKey(),
    size,
    code: generateCode(),
    name: leaderboardName(),
    settings: hostOptions(),
  });
  search = s;
  const began = performance.now();
  $("searchClock").textContent = formatWait(0);
  $("searchNote").textContent = "Looking for other players.";
  showPanel("partySearch");
  searchTimer = setInterval(() => {
    if (search === s) $("searchClock").textContent = formatWait(performance.now() - began);
  }, 500);
  s.addEventListener("status", ({ detail }) => {
    if (search !== s) return;
    $("searchClock").textContent = formatWait(detail.waitedMs);
    $("searchNote").textContent =
      detail.searching > 0
        ? `${detail.searching} other${detail.searching === 1 ? " is" : "s are"} searching.`
        : "Looking for other players.";
  });
  s.addEventListener("matched", ({ detail }) => {
    if (search !== s) return;
    stopSearch();
    onMatched(detail);
  });
  s.addEventListener("error", ({ detail }) => {
    if (search !== s) return;
    stopSearch();
    toStart(detail.message);
  });
  s.start();
}

function onMatched(m) {
  matchCtx = {
    role: m.role,
    size: m.size,
    code: m.code,
    until: Date.now() + MATCH_JOIN_MS,
    seen: false,
    hostFailed: false,
    holdUntil: Date.now() + MATCH_HOLD_MS,
    holdTimer: null,
    autoTimer: null,
  };
  session.set(ONLINE_KEY, JSON.stringify(matchRecord({ ...m, players: m.players.slice(0, 8) })));
  $("matchOptions").textContent =
    Object.values(m.settings).length > 0 ? `Host's game: ${Object.values(m.settings).join(", ")}` : "";
  const players = m.players.length ? m.players : [{ name: "", host: true }];
  $("matchPlayers").innerHTML = [...players]
    .sort((a, b) => Number(b.host) - Number(a.host))
    .map(
      (p) =>
        `<li><span class="player-name">${escapeHtml(p.name || "Player")}</span>${p.host ? '<span class="tag">Host</span>' : ""}</li>`
    )
    .join("");
  matchStatus(m.role === "host" ? "Opening the room." : "Connecting to the host.");
  showPanel("partyMatched");
  $("partyBar").classList.add("hidden");
  keepAwake(true);
  if (m.role === "host") hostMatch(m);
  else joinMatch(m);
}

function joinMatch(m) {
  code = m.code;
  role = "guest";
  retries = 0;
  reconnectUntil = 0;
  resetDrawn();
  session.set(GUEST_KEY, m.code);
  connect();
}

async function hostMatch(m) {
  const ctx = matchCtx;
  try {
    const stations = await loadStations();
    if (matchCtx !== ctx) return;
    const r = new PartyHost({ stations, name: matchSeatName(), code: m.code, online: true });
    beginHosting(r);
    ctx.startedAt = Date.now();
    ctx.autoTimer = setInterval(() => {
      if (matchCtx !== ctx || room !== r) return clearInterval(ctx.autoTimer);
      const here = r.present().size;
      const waited = Date.now() - ctx.startedAt;
      if (r.room.phase !== "lobby") {
        clearInterval(ctx.autoTimer);
        ctx.autoTimer = null;
      } else if (here >= m.size || (waited >= MATCH_WAIT_MS && here >= 2)) {
        clearInterval(ctx.autoTimer);
        ctx.autoTimer = null;
        startGame();
      } else if (waited >= MATCH_WAIT_MS) {
        clearInterval(ctx.autoTimer);
        ctx.autoTimer = null;
        ctx.hostFailed = true;
        session.set(ONLINE_KEY, null);
        room?.close();
        room = null;
        role = null;
        snap = null;
        resetDrawn();
        keepAwake(false);
        notice("Nobody joined the match in time.", { retry: true, icon: "offline" });
      } else if (snap?.phase === "lobby") {
        $("startNote").textContent = autoNote();
      }
    }, 500);
  } catch {
    if (matchCtx !== ctx) return;
    ctx.hostFailed = true;
    notice("Could not load the station list. Try again.", { retry: true, icon: "offline" });
  }
}

function autoNote() {
  const left = Math.max(0, Math.ceil((MATCH_WAIT_MS - (Date.now() - (matchCtx?.startedAt ?? Date.now()))) / 1000));
  return `Starts when ${matchCtx?.size ?? 2} players are here, or in ${left} s with two or more.`;
}

function searchAgain() {
  const size = matchCtx?.size ?? matchSize;
  if (role === "guest") {
    clearTimeout(retryTimer);
    attemptSeq += 1;
    guest?.close();
    guest = null;
    session.set(GUEST_KEY, null);
    session.set(RELAY_KEY, null);
  }
  role = null;
  snap = null;
  resetDrawn();
  startSearch(size);
}

function fillMatchSizes() {
  const sizes = Array.from({ length: MATCH_MAX - 1 }, (_, i) => i + 2);
  const saved = Number(local.get(SIZE_KEY));
  if (sizes.includes(saved)) matchSize = saved;
  matchSize = Math.min(matchSize, MATCH_MAX);
  $("matchBlock").classList.toggle("size-fixed", MATCH_MAX <= 2);
  $("matchSize").classList.toggle("hidden", MATCH_MAX <= 2);
  $("matchSizeLabel").classList.toggle("hidden", MATCH_MAX <= 2);
  $("matchSize").className = `mode-toggle ${sizes.length === 7 ? "sevenths " : ""}${MATCH_MAX <= 2 ? "hidden" : ""}`.trim();
  $("matchSize").innerHTML = sizes
    .map((n) => `<button class="mode-btn" type="button" data-size="${n}" aria-pressed="${n === matchSize}">${n}</button>`)
    .join("");
  press("#matchSize [data-size]", (el) => Number(el.dataset.size) === matchSize);
}

/* ---- hosting ---- */

async function host() {
  const name = takeName();
  if (!name) return;
  clearMatch();
  startMsg("");
  $("hostBtn").disabled = true;
  try {
    const stations = await loadStations();
    beginHosting(new PartyHost({ stations, name }));
  } catch {
    startMsg("Could not load the station list. Reload and try again.");
  } finally {
    $("hostBtn").disabled = false;
  }
}

function beginHosting(r) {
  role = "host";
  room = r;
  resetDrawn();
  room.addEventListener("state", (e) => room === r && draw(e.detail));
  room.addEventListener("status", () => room === r && drawBar());
  room.addEventListener("replay-wanted", () => room === r && makeReplayLink());
  room.addEventListener("chat", (e) => room === r && chatIncoming(e.detail));
  room.addEventListener("chat-slow", () => room === r && chatSlow());
  room.open();
  keepAwake(true);
}

function endHosting() {
  clearMatch();
  room?.close();
  room = null;
  toStart();
}

/* ---- joining ---- */

// `forceRelay` skips the direct attempt: for testing the relay, from a join
// link with `&relay=1`.
function join(input, { forceRelay = false } = {}) {
  const c = normaliseCode(input);
  if (!isValidCode(c)) {
    startMsg(`A code is ${CODE_LENGTH} characters.`);
    return;
  }
  if (!takeName()) return;
  clearMatch();
  startMsg("");
  code = c;
  role = "guest";
  retries = 0;
  resetDrawn();
  local.set(LAST_CODE_KEY, c);
  session.set(GUEST_KEY, c);
  connect({ forceRelay });
  keepAwake(true);
}

// A fresh link to `code`: direct first, unless this code needed the relay
// last time in this tab.
function connect({ forceRelay = false } = {}) {
  const relayFirst = forceRelay || session.get(RELAY_KEY) === code;
  return attempt(relayFirst ? "relay" : "direct", { relayFirst });
}

// One attempt in the given mode. A direct attempt that reports `unreachable`
// is followed by exactly one relay attempt; a relay attempt's `unreachable`
// is final.
async function attempt(nextMode, { relayFirst = false } = {}) {
  const seq = ++attemptSeq;
  mode = nextMode;
  viaRelay = false;
  clearTimeout(retryTimer);
  clearTimeout(prefetchTimer);
  guest?.close();
  guest = null;

  let iceServers; // undefined means STUN only
  if (mode === "relay") {
    if (!snap) notice("Trying another route to the host.", { icon: "users" });
    iceServers = await (prefetch || getRelayIceServers());
    prefetch = null;
    if (seq !== attemptSeq || role !== "guest") return; // superseded meanwhile
    if (!iceServers) {
      // Relay unavailable. Remembered from last time: the direct path may do,
      // so try it as the STUN-only build would. Otherwise this is final.
      if (relayFirst) {
        session.set(RELAY_KEY, null);
        return attempt("direct");
      }
      unreachable();
      return;
    }
  }

  const g = new Guest();
  guest = g;
  g.addEventListener("status", ({ detail }) => guest === g && onGuestStatus(detail));
  g.addEventListener("message", ({ detail }) => guest === g && onGuestMessage(detail.message));
  if (!snap && mode === "direct") notice("Connecting to the host.", { icon: "users" });
  try {
    await g.connect(code, { pid: playerId(), name: matchCtx ? matchSeatName() : savedName() || "Player" }, {
      hid: getPlayerId(),
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
  } catch {
    if (guest === g) notice("Could not load pairing. Check your connection.", { retry: true, icon: "offline" });
  }
}

function unreachable() {
  // Rejoining a lost host: the path is fine, the host may still be loading.
  if (reconnecting()) {
    notice("Host disconnected. Reconnecting.", { icon: "users" });
    scheduleRetry();
    return;
  }
  if (matchCtx?.resumed) clearMatch();
  // Never opened, directly or through the relay: a network that will not
  // carry it, not the host leaving.
  snap = null;
  notice(
    "Could not reach the host. Try joining the same wifi, or turn on a hotspot on one device " +
      "and join it from the other. Check the code is still the one on screen.",
    { retry: true, icon: "offline" }
  );
}

function onGuestStatus({ status, message, type }) {
  switch (status) {
    case "connecting":
      if (mode === "direct") {
        // Warm the relay credentials while a slow direct attempt still runs.
        clearTimeout(prefetchTimer);
        const g = guest;
        prefetchTimer = setTimeout(() => {
          if (mode === "direct" && guest === g && g?.status === "connecting") prefetch = getRelayIceServers();
        }, PREFETCH_AFTER_MS);
      }
      if (!snap) {
        if (mode === "relay") notice("Trying another route to the host.", { icon: "users" });
        else if (reconnecting()) notice("Host disconnected. Reconnecting.", { icon: "users" });
        else notice("Connecting to the host.", { icon: "users" });
      }
      break;
    case "connected": {
      clearTimeout(prefetchTimer);
      session.set(RELAY_KEY, mode === "relay" ? code : null);
      lastHeard = performance.now();
      if (!snap) notice("Connected. Waiting for the host.", { icon: "users" });
      // The relay attempt keeps the STUN servers, so a direct pair can still
      // win; the badge says what was picked.
      const g = guest;
      if (mode === "relay") {
        isRelayed(g?.link)
          .then((relayed) => {
            if (guest !== g) return;
            viaRelay = relayed;
            drawBar();
          })
          .catch(() => {});
      }
      break;
    }
    case "dropped":
      viaRelay = false;
      lostHost();
      break;
    case "unreachable":
      // The direct path failed: one retry through the relay, never more.
      // The notice stays on "connecting", with no flash of this one between.
      if (mode === "direct") {
        attempt("relay");
        return;
      }
      unreachable();
      break;
    case "error":
      // An online match: the host may not have registered with the broker
      // yet. Keep trying for a while before giving up.
      if (matchCtx?.role === "guest" && !snap && type === "peer-unavailable" && Date.now() < matchCtx.until) {
        matchStatus("Waiting for the host to be ready.");
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => role === "guest" && connect(), RETRY_UNAVAILABLE_MS);
        return;
      }
      // While reconnecting, "nobody on that code" is the host that has not
      // registered again yet. Keep trying.
      if (reconnecting() && (type === "peer-unavailable" || !type)) {
        notice("Host disconnected. Reconnecting.", { icon: "users" });
        scheduleRetry();
        return;
      }
      reconnectUntil = 0;
      snap = null;
      if (matchCtx?.resumed) clearMatch();
      notice(message || "The connection failed.", { retry: true, icon: "offline" });
      break;
    default:
      break;
  }
}

const reconnecting = () => reconnectUntil > 0 && Date.now() < reconnectUntil;

// The host is gone or reloading: hang up the dead link and keep rejoining the
// same code for a while.
function lostHost() {
  snap = null;
  const g = guest;
  guest = null;
  g?.close();
  if (!reconnectUntil) reconnectUntil = Date.now() + RECONNECT_MS;
  if (reconnecting()) {
    notice("Host disconnected. Reconnecting.", { icon: "users" });
    scheduleRetry();
  } else {
    reconnectUntil = 0;
    notice("Lost the connection to the host.", { retry: true, icon: "offline" });
  }
}

function scheduleRetry() {
  const wait = RETRY_DELAYS[Math.min(retries, RETRY_DELAYS.length - 1)];
  retries += 1;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => role === "guest" && connect(), wait);
}

const ENDINGS = {
  full: `This game is full: it has ${MAX_PLAYERS} players already.`,
  kicked: "The host removed you from the game.",
  closed: "The host left the game.",
  outdated: "This device has an older version of the game. Reload the page to update it.",
};

function onGuestMessage(message) {
  lastHeard = performance.now();
  if (message.type === "host-reload") {
    lostHost();
    return;
  }
  if (message.type === "state") {
    if (typeof message.phase === "string" && Array.isArray(message.players)) {
      retries = 0;
      reconnectUntil = 0;
      draw(message);
    }
    return;
  }
  if (message.type === "chat") {
    if (typeof message.from === "string") chatIncoming(message);
    return;
  }
  if (message.type === "chatSlow") {
    chatSlow();
    return;
  }
  if (ENDINGS[message.type]) endGuest(ENDINGS[message.type]);
}

// The game is over for this device, not just the link.
function endGuest(text) {
  clearMatch();
  clearTimeout(retryTimer);
  clearTimeout(prefetchTimer);
  attemptSeq += 1;
  guest?.close();
  guest = null;
  session.set(GUEST_KEY, null);
  session.set(RELAY_KEY, null);
  local.set(LAST_CODE_KEY, null);
  role = null;
  snap = null;
  resetDrawn();
  $("partyBar").classList.add("hidden");
  endChat();
  notice(text, { icon: "users" });
  keepAwake(false);
}

function leave() {
  clearMatch();
  clearTimeout(retryTimer);
  clearTimeout(prefetchTimer);
  attemptSeq += 1;
  guest?.leave();
  guest = null;
  session.set(GUEST_KEY, null);
  session.set(RELAY_KEY, null);
  local.set(LAST_CODE_KEY, null);
  $("joinCode").value = "";
  toStart();
}

function notice(text, { retry = false, icon = "users" } = {}) {
  // Progress while an online match is being set up stays on "Match found".
  if (matchCtx && !matchCtx.seen && !retry && !matchCtx.hostFailed) {
    matchStatus(text);
    return;
  }
  if (!role) endChat();
  const again = retry && matchCtx && (matchCtx.hostFailed || (matchCtx.role === "guest" && !matchCtx.seen));
  $("partyRetryLabel").textContent = again ? "Search again" : "Reconnect";
  $("partyNoticeIcon").setAttribute("data-icon", icon);
  hydrateIcons($("partyNotice"));
  $("partyNoticeText").textContent = text;
  $("partyRetryBtn").classList.toggle("hidden", !retry);
  $("partyBar").classList.add("hidden");
  showPanel("partyNotice");
}

/* ---- sending a move ---- */

function input(action, extra = {}) {
  if (snap?.ranked) {
    rankedInput(action, extra);
    return;
  }
  if (role === "host") room?.act(HOST_PID, { action, ...extra });
  else guest?.send({ type: "input", action, ...extra });
}

/* ---- drawing a snapshot ---- */

function draw(raw) {
  const s = withRanked(raw);
  snap = s;
  // "Match found" stays up a moment before the lobby.
  if (matchCtx && !matchCtx.seen) {
    const wait = matchCtx.holdUntil - Date.now();
    if (wait > 0) {
      if (!matchCtx.holdTimer) {
        matchCtx.holdTimer = setTimeout(() => {
          if (matchCtx) matchCtx.holdTimer = null;
          if (snap && role) draw(snap);
        }, wait);
      }
      return;
    }
    matchCtx.seen = true;
  }
  drawBar();
  syncChat(s);
  touchMatch();
  switch (s.phase) {
    case "lobby":
      drawLobby(s);
      showPanel("partyLobby");
      break;
    case "ready":
      drawReady(s);
      showPanel("partyReady");
      break;
    case "turn":
      drawPlay(s);
      showPanel("partyPlay");
      break;
    case "result":
      drawResult(s);
      showPanel("partyResult");
      break;
    case "final":
      drawFinal(s);
      showPanel("partyFinal");
      break;
    default:
      break;
  }
}

function drawBar() {
  if (!snap || !role) return;
  const bar = $("partyBar");
  bar.classList.remove("hidden");
  const here = snap.players.filter((p) => p.here && !p.left).length;
  let tone = "ok";
  let text;
  if (role === "host") {
    const st = room?.netStatus ?? { status: "idle" };
    if (st.status === "error") {
      tone = "error";
      text = st.message || "Pairing stopped.";
    } else if (st.status === "connecting") {
      tone = "warn";
      text = "Starting the room.";
    } else {
      text = `Room ${room?.code ?? ""}, ${here} of ${MAX_PLAYERS} players`;
    }
  } else {
    const stale = performance.now() - lastHeard > STALE_MS;
    tone = stale ? "warn" : "ok";
    text = stale
      ? "The connection to the host looks slow."
      : `Room ${code}, ${here} of ${MAX_PLAYERS} players${viaRelay ? ", via relay" : ""}`;
  }
  $("partyDot").className = `status-dot ${tone}`;
  $("partyBarText").textContent = text;
  $("partyBarLabel").textContent = armed.leave ? "Tap again" : role === "host" ? "End party" : "Leave";
}

// "Ranked" or "Unranked" on an online match, so nobody wonders whether the
// station counts; manual parties are never ranked and say nothing.
const rankLabel = (s) => (s.online ? (s.ranked ? ", Ranked" : ", Unranked") : "");

function settingsLine(st) {
  return [
    stationCount(st.stations),
    difficultyOf(st.difficulty).label,
    `${describeTurn(st.turn)} each`,
  ].join(", ");
}

function drawLobby(s) {
  const isHost = s.is_host;
  $("hostInvite").classList.toggle("hidden", !isHost);
  $("hostSettings").classList.toggle("hidden", !isHost);
  $("guestSettings").classList.toggle("hidden", isHost);

  if (isHost) {
    once("invite", s.code ?? "", () => {
      const c = s.code ?? "";
      $("partyCode").textContent = c || "------";
      $("partyLink").textContent = c ? joinUrl(c) : "";
      $("qrHolder").innerHTML = c ? qrToSvg(joinUrl(c), { label: "QR code to join this game" }) : "";
    });
    const st = room?.netStatus?.status;
    $("lobbyStatus").textContent =
      st === "error"
        ? room.netStatus.message
        : st === "connecting"
          ? "Opening the room."
          : "Scan the code, open the link, or type the code under Play with friends.";
  }

  const st = s.settings;
  once("settings", JSON.stringify([st, s.max_stations, customLength, isHost]), () => {
    if (isHost) {
      const preset = LENGTHS.includes(st.stations) && !customLength;
      press("#lengthPicker [data-length]", (el) => (preset ? Number(el.dataset.length) === st.stations : el.dataset.length === "custom"));
      $("customLength").classList.toggle("hidden", preset);
      $("lengthMax").textContent = String(s.max_stations);
      $("customLengthInput").max = String(s.max_stations);
      if (document.activeElement !== $("customLengthInput")) $("customLengthInput").value = String(st.stations);
      press("#partyDifficulty [data-difficulty]", (el) => el.dataset.difficulty === st.difficulty);
      press("#partyTurn [data-turn]", (el) => Number(el.dataset.turn) === st.turn);
    } else {
      $("guestSettingsText").textContent = settingsLine(st);
    }
    $("scoringNote").textContent =
      `Points this game: × ${difficultyOf(st.difficulty).multiplier} for ${difficultyOf(st.difficulty).label.toLowerCase()}, ` +
      `× ${TURN_LIMITS[st.turn]} for ${describeTurn(st.turn)}, up to × 1.5 for speed, ` +
      `and the game score × ${lengthMultiplier(st.stations)} for ${stationCount(st.stations)}.`;
  });

  const players = s.players.filter((p) => !p.left);
  once("lobbyPlayers", JSON.stringify([players, isHost, s.you]), () => {
    $("playersLabel").textContent = `Players, ${players.length} of ${MAX_PLAYERS}`;
    $("lobbyPlayers").innerHTML = players
      .map((p) => {
        const tags = [p.host ? "Host" : "", p.pid === s.you ? "You" : "", p.here ? "" : "Away"].filter(Boolean);
        const kick =
          isHost && !p.host
            ? `<button type="button" class="icon-btn small" data-kick="${escapeHtml(p.pid)}" data-name="${escapeHtml(p.name)}" aria-label="Remove ${escapeHtml(p.name)}"><span data-icon="close"></span></button>`
            : "";
        return `<li class="${p.here ? "" : "away"}"><span class="player-name">${escapeHtml(p.name)}</span>${tags
          .map((t) => `<span class="tag">${t}</span>`)
          .join("")}${kick}</li>`;
      })
      .join("");
    hydrateIcons($("lobbyPlayers"));
  });

  const ready = players.filter((p) => p.here).length >= 2;
  $("startBtn").classList.toggle("hidden", !isHost);
  $("startBtn").disabled = !ready;
  $("newCodeBtn").classList.toggle("hidden", !isHost);
  $("onlineTag").classList.toggle("hidden", !s.online);
  $("newCodeBtn").classList.toggle("hidden", !isHost || Boolean(s.online));
  $("startNote").textContent = isHost
    ? matchCtx?.autoTimer
      ? autoNote()
      : matchCtx?.resumed && matchCtx.role === "host"
        ? `Reopened your online match: players can rejoin with code ${s.code ?? ""}.`
        : room?.resumedRoom && s.phase === "lobby"
        ? `Reopened your game. Players can rejoin with code ${s.code ?? ""}.`
        : ready
        ? ""
        : "Waiting for at least one more player."
    : "Waiting for the host to start.";
}

function press(selector, isOn) {
  document.querySelectorAll(selector).forEach((el) => {
    const on = isOn(el);
    el.classList.toggle("active", on);
    el.setAttribute("aria-pressed", String(on));
  });
}

function drawReady(s) {
  $("readyTitle").textContent = `Station ${s.index + 1} of ${s.count}`;
  $("readyCount").textContent = String(Math.max(1, Math.ceil((s.left_ms ?? 0) / 1000)));
  $("readyNote").textContent = settingsLine({ ...s.settings, stations: s.count }) + (s.online ? `. ${s.ranked ? "Ranked" : "Unranked"}.` : "");
}

function drawPlay(s) {
  const r = s.round;
  $("pStation").textContent = `Station ${s.index + 1} of ${s.count}${rankLabel(s)}`;
  $("pClock").textContent = clock(s.left_ms ?? 0);
  $("pTimeBar").firstElementChild.style.transform = `scaleX(${s.phase_ms ? (s.left_ms ?? 0) / s.phase_ms : 0})`;
  $("pTimeBar").classList.toggle("low", (s.left_ms ?? 0) < 10_000);

  if (!r) {
    $("pScore").textContent = "0";
    $("pFeedback").textContent = s.wait ?? "You join from the next station.";
    $("pGuessForm").classList.add("hidden");
    $("pActions").classList.add("hidden");
    drawStandingsList(s);
    return;
  }

  // A new station: a clean slate.
  if (drawn.round !== r.id) {
    drawn.round = r.id;
    shownMask = "";
    $("pGuessInput").value = "";
    $("pFeedback").textContent = "";
    $("pFeedback").className = "feedback";
    disarm("hint");
    disarm("giveUp");
    if (matchMedia("(pointer: fine)").matches) $("pGuessInput").focus();
  }

  $("pScore").textContent = String(r.score);
  once("mask", `${r.id}|${r.mask}`, () => {
    const { html, label } = maskMarkup(r.mask, shownMask);
    $("pMask").innerHTML = html;
    $("pMask").setAttribute("aria-label", label);
    shownMask = r.mask;
  });

  const every = difficultyOf(s.settings.difficulty).revealEveryMs;
  const finished = r.solved || r.gave_up;
  const revealing = !finished && r.next_reveal_in != null;
  $("pRevealBar").classList.toggle("hidden", !revealing);
  if (revealing) $("pRevealBar").firstElementChild.style.transform = `scaleX(${1 - Math.min(r.next_reveal_in, every) / every})`;
  $("pRevealNote").textContent = r.solved
    ? "Solved. Waiting for the others."
    : r.gave_up
      ? "Waiting for the others."
      : revealing
        ? `Another letter shows every ${every / 1000} seconds, for 60 points.`
        : "No more letters will show on their own.";

  once("hints", `${r.id}|${JSON.stringify(r.hints)}`, () => {
    $("pHints").innerHTML = hintRows(r.hints);
    $("pLaterHints").innerHTML = laterHintRows(r.hints);
    const box = $("pMapHint");
    const pos = r.hints.position;
    if (pos && Number.isFinite(pos.lat) && Number.isFinite(pos.lon)) {
      box.classList.remove("hidden");
      showStation($("pMap"), pos)
        .then(() => box.scrollIntoView({ block: "nearest", behavior: "smooth" }))
        .catch(() => ($("pMap").innerHTML = `<p class="map-failed">The map did not load.</p>`));
    } else {
      box.classList.add("hidden");
      clearStation($("pMap"));
    }
  });

  const fb = r.feedback;
  if (fb && drawn.feedback !== `${r.id}:${fb.id}`) {
    drawn.feedback = `${r.id}:${fb.id}`;
    $("pFeedback").textContent = String(fb.text ?? "");
    $("pFeedback").className = `feedback${fb.tone ? ` ${fb.tone}` : ""}`;
    if (fb.tone === "miss") {
      const field = $("pGuessInput");
      field.value = "";
      field.classList.remove("shake");
      void field.offsetWidth;
      field.classList.add("shake");
    }
  }

  $("pGuessForm").classList.toggle("hidden", finished);
  $("pActions").classList.toggle("hidden", finished);
  const next = r.next_hint;
  $("pHintBtn").disabled = !next;
  $("pHintBtn").classList.toggle("armed", Boolean(armed.hint && next));
  $("pHintLabel").textContent = !next
    ? "No more hints"
    : armed.hint
      ? `Tap again to spend ${next.penalty} points`
      : `${HINT_LABELS[next.tier]} hint, -${next.penalty}`;
  $("pGiveUpLabel").textContent = armed.giveUp ? "Tap again to give up" : "Give up";
  $("pGiveUpBtn").classList.toggle("armed", Boolean(armed.giveUp));

  drawStandingsList(s);
}

const STATUS_TEXT = { playing: "Guessing", solved: "Solved", gave_up: "Gave up", out: "Out of time" };

function drawStandingsList(s) {
  const players = s.players.filter((p) => !p.left);
  once("pPlayers", JSON.stringify([players, s.you, s.is_host]), () => {
    $("pPlayers").innerHTML = players
      .map((p) => {
        const state = p.here ? (STATUS_TEXT[p.status] ?? "Next station") : "Away";
        const kick =
          s.is_host && !p.host
            ? `<button type="button" class="icon-btn small" data-kick="${escapeHtml(p.pid)}" data-name="${escapeHtml(p.name)}" aria-label="Remove ${escapeHtml(p.name)}"><span data-icon="close"></span></button>`
            : "";
        return `<li class="${p.here ? "" : "away"}"><span class="player-name">${escapeHtml(p.name)}${
          p.pid === s.you ? ' <span class="tag">You</span>' : ""
        }</span><span class="state ${escapeHtml(p.status ?? "")}">${state}</span><span class="total">${p.total}</span>${kick}</li>`;
      })
      .join("");
    hydrateIcons($("pPlayers"));
  });
}

function ranked(players) {
  return [...players].sort((a, b) => b.total - a.total || b.solved - a.solved);
}

function rankCell(list, i) {
  return i > 0 && list[i - 1].total === list[i].total ? "=" : String(i + 1);
}

function drawResult(s) {
  const a = s.answer;
  once("result", JSON.stringify([s.index, a, s.round?.scoring, s.round?.score]), () => {
    $("prTitle").textContent = a?.name_en ?? "";
    $("prAlt").innerHTML = a ? altNames(a) : "";
    $("prCodes").innerHTML = a ? codeChips(a.codes ?? []) : "";
    const r = s.round;
    const how = r?.scoring ? breakdown(r.scoring, difficultyOf(s.settings.difficulty).label) : "";
    $("prMine").textContent = !r
      ? ""
      : r.solved
        ? `You solved it for ${r.score} points${how ? `: ${how}` : ""}.`
        : r.gave_up
          ? "You gave up on this one."
          : "You ran out of time on this one.";
  });
  const list = ranked(s.players.filter((p) => !p.left || p.total));
  once("resultTable", JSON.stringify([s.index, list, s.you]), () => {
    $("prTable").innerHTML =
      `<thead><tr><th>#</th><th>Player</th><th>This station</th><th>Total</th></tr></thead><tbody>` +
      list
        .map(
          (p, i) =>
            `<tr${p.pid === s.you ? ' class="me"' : ""}><td>${rankCell(list, i)}</td><td>${escapeHtml(p.name)}</td>` +
            `<td>${p.points == null ? "-" : p.points ? `+${p.points}` : "0"}</td><td>${p.total}</td></tr>`
        )
        .join("") +
      `</tbody>`;
  });
  const last = s.index + 1 >= s.count;
  const secs = Math.max(1, Math.ceil((s.left_ms ?? 0) / 1000));
  $("prNext").textContent = last ? `Final standings in ${secs} s.` : `Next station in ${secs} s.`;
  $("nextBtn").classList.toggle("hidden", !s.is_host);
  $("nextLabel").textContent = last ? "Final standings" : "Next station";
}

function drawFinal(s) {
  const list = ranked(s.players.filter((p) => !p.left || p.total));
  once("final", JSON.stringify([list, s.you, s.length_multiplier]), () => {
    const top = list[0];
    const winners = list.filter((p) => p.total === top?.total);
    $("pfTitle").textContent = !top
      ? "Game over"
      : winners.length > 1
        ? `${winners.map((p) => p.name).join(" and ")} tie on ${top.game}`
        : `${top.name} wins with ${top.game}`;
    $("pfTable").innerHTML =
      `<thead><tr><th>#</th><th>Player</th><th>Solved</th><th>Points</th><th>Game score</th></tr></thead><tbody>` +
      list
        .map(
          (p, i) =>
            `<tr${p.pid === s.you ? ' class="me"' : ""}><td>${rankCell(list, i)}</td><td>${escapeHtml(p.name)}</td>` +
            `<td>${p.solved}</td><td>${p.total}</td><td>${p.game}</td></tr>`
        )
        .join("") +
      `</tbody>`;
    $("pfNote").textContent =
      `Game score is points × ${s.length_multiplier} for ${stationCount(s.count)}. ` +
      (s.ranked
        ? "Standings are as each device reports them; the leaderboard counts only what the server checked."
        : s.online
          ? "Unranked: the ranked match could not be opened, so this game stays off the leaderboard."
          : "Party games stay off the leaderboard.");
  });
  // A ranked match: each solved station can go on the leaderboard.
  const solved = rp ? [...rp.views.values()].filter((v) => v.solved).length : 0;
  $("pfRanked").classList.toggle("hidden", !s.ranked);
  $("pfWatchBtn").classList.toggle("hidden", Boolean(s.ranked));
  $("pfShareBtn").classList.toggle("hidden", Boolean(s.ranked));
  if (s.ranked) {
    once("pfRanked", `${s.race_id}|${solved}`, () => {
      $("pfRankedText").textContent = solved
        ? `You solved ${solved} ${solved === 1 ? "station" : "stations"} in this ranked match. Add them to the leaderboard.`
        : "You solved no stations in this ranked match, so there is nothing to add.";
      $("pfSubmitForm").classList.toggle("hidden", solved === 0);
      $("pfName").value = getSettings().name ?? "";
    });
    const prefs = getSettings();
    if (solved && prefs.auto_submit && prefs.name && rankedAutoDone !== s.race_id) {
      rankedAutoDone = s.race_id;
      submitRanked(prefs.name, true);
    }
  }
  $("againBtn").classList.toggle("hidden", !s.is_host);
  $("pfWait").classList.toggle("hidden", s.is_host);
  if (s.replay_url && drawn.replayUrl !== s.replay_url) {
    drawn.replayUrl = s.replay_url;
    $("pfShareMsg").textContent = "";
  }
}

/* ---- buttons ---- */

function arm(which, ms, redraw) {
  clearTimeout(armed[which]);
  armed[which] = setTimeout(() => {
    armed[which] = null;
    redraw();
  }, ms);
  redraw();
}

function disarm(which) {
  clearTimeout(armed[which]);
  armed[which] = null;
}

const redrawPlay = () => snap?.phase === "turn" && drawPlay(snap);

function onHint() {
  if (!snap?.round?.next_hint) return;
  if (getSettings().confirm_hints && !armed.hint) {
    arm("hint", 4000, redrawPlay);
    return;
  }
  disarm("hint");
  input("hint");
}

function onGiveUp() {
  if (!armed.giveUp) {
    arm("giveUp", 3000, redrawPlay);
    return;
  }
  disarm("giveUp");
  input("giveup");
}

function onBarButton() {
  if (!armed.leave) {
    arm("leave", 3000, drawBar);
    return;
  }
  disarm("leave");
  if (role === "host") endHosting();
  else leave();
}

// The host makes the link; a guest asks the host to. Everybody then gets it
// in the next snapshot.
async function makeReplayLink() {
  if (!room || room.room.replay_url || makeReplayLink.busy) return;
  makeReplayLink.busy = true;
  $("pfShareMsg").textContent = "Making a link.";
  try {
    room.setReplayUrl(await partyReplayLink(room.replay()));
    $("pfShareMsg").textContent = "";
  } catch {
    $("pfShareMsg").textContent = "Could not make a link.";
  } finally {
    makeReplayLink.busy = false;
  }
}

async function onShareReplay() {
  if (snap?.replay_url) {
    const how = await shareLink(snap.replay_url);
    $("pfShareMsg").textContent = how === "copied" ? "Replay link copied." : how === "failed" ? snap.replay_url : "";
    return;
  }
  if (role === "host") {
    await makeReplayLink();
    if (room?.room.replay_url) onShareReplay();
  } else {
    input("replay");
    $("pfShareMsg").textContent = "Asking the host for the link. Tap again in a moment.";
  }
}

function onWatchReplay() {
  if (role === "host" && room) {
    openReplay({ replay: room.replay(), link: snap?.replay_url ?? null });
  } else if (snap?.replay_url) {
    const url = new URL(snap.replay_url);
    const id = url.pathname.match(/^\/r\/([A-Za-z0-9]{8})$/)?.[1];
    openReplay(id ? { id } : { packed: url.searchParams.get("replay") });
  } else {
    input("replay");
    $("pfShareMsg").textContent = "Asking the host for the replay. Tap again in a moment.";
  }
}

function wire() {
  $("partyBtn").addEventListener("click", () => {
    if (currentView() !== "party") enterParty();
    else backToSolo();
  });
  $("partyBackBtn").addEventListener("click", backToSolo);
  $("hostBtn").addEventListener("click", host);
  $("findBtn").addEventListener("click", () => startSearch());
  $("matchSize").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-size]");
    if (!btn) return;
    matchSize = Number(btn.dataset.size);
    press("#matchSize [data-size]", (el) => el === btn);
  });
  $("searchCancelBtn").addEventListener("click", () => {
    stopSearch();
    toStart();
  });
  $("matchLeaveBtn").addEventListener("click", () => {
    if (role === "host") endHosting();
    else if (role === "guest") leave();
    else {
      clearMatch();
      toStart();
    }
  });
  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("joinCode").value);
  });
  $("joinCode").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (e.target.value !== c) e.target.value = c;
  });
  $("partyRetryBtn").addEventListener("click", () => {
    if (matchCtx && $("partyRetryLabel").textContent === "Search again") return searchAgain();
    if (!code) return toStart();
    role = "guest";
    retries = 0;
    connect();
  });
  $("partyNoticeBack").addEventListener("click", () => {
    if (role === "guest") leave();
    else toStart();
  });
  $("partyBarBtn").addEventListener("click", onBarButton);

  // Lobby, host only.
  $("partyCode").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(room?.code ?? "");
      $("lobbyStatus").textContent = "Code copied.";
    } catch {
      // No clipboard: the code is on screen to read out.
    }
  });
  $("copyLinkBtn").addEventListener("click", async () => {
    if (!room?.code) return;
    const how = await shareLink(joinUrl(room.code), "Join my MRT Station Guesser game");
    if (how === "copied") $("lobbyStatus").textContent = "Link copied.";
  });
  $("newCodeBtn").addEventListener("click", () => room?.newCode());
  $("lengthPicker").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-length]");
    if (!btn || !room) return;
    if (btn.dataset.length === "custom") {
      customLength = true;
      drawn.settings = null;
      if (snap) drawLobby(snap);
      $("customLengthInput").focus();
      return;
    }
    customLength = false;
    room.setSettings({ stations: Number(btn.dataset.length) });
  });
  $("customLengthInput").addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isInteger(n) && n >= 1) room?.setSettings({ stations: n });
  });
  $("customLengthInput").addEventListener("change", () => {
    drawn.settings = null;
  });
  $("partyDifficulty").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-difficulty]");
    if (btn) room?.setSettings({ difficulty: btn.dataset.difficulty });
  });
  $("partyTurn").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-turn]");
    if (btn) room?.setSettings({ turn: Number(btn.dataset.turn) });
  });
  $("lobbyPlayers").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-kick]");
    if (btn) removePlayer(btn.dataset.kick, btn.dataset.name);
  });
  $("pPlayers").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-kick]");
    if (btn) removePlayer(btn.dataset.kick, btn.dataset.name);
  });
  initChat({ send: sendChat });
  $("startBtn").addEventListener("click", startGame);
  $("pfSubmitForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("pfName").value.trim();
    if (!name) {
      $("pfSubmitMsg").textContent = "Enter a name.";
      return;
    }
    submitRanked(name);
  });

  // A station.
  $("pGuessForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("pGuessInput").value.trim();
    if (!text) return $("pGuessInput").focus();
    input("guess", { text });
  });
  $("pHintBtn").addEventListener("click", onHint);
  $("pGiveUpBtn").addEventListener("click", onGiveUp);
  $("nextBtn").addEventListener("click", () => room?.skip());
  $("againBtn").addEventListener("click", () => room?.playAgain());
  $("pfShareBtn").addEventListener("click", onShareReplay);
  $("pfWatchBtn").addEventListener("click", onWatchReplay);

  // A guest pings when it has nothing else to say, so the host can tell a
  // quiet player from a vanished one; and the bar says when the host has gone
  // quiet.
  setInterval(() => {
    if (role !== "guest") return;
    if (guest?.status === "connected") guest.send({ type: "ping" });
    if (snap) drawBar();
    // Nothing from the host for a while: it is gone, whatever the link says.
    if (guest?.status === "connected" && performance.now() - lastHeard > HOST_GONE_MS) lostHost();
  }, 1000);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (role) keepAwake(true);
    // Back from the background with a link that died meanwhile.
    if (role === "guest" && (guest?.status === "dropped" || (reconnecting() && !guest))) {
      retries = 0;
      connect();
    }
  });

  // A reload or close of the hosting tab: tell the guests to come back.
  window.addEventListener("pagehide", () => {
    if (role === "host") room?.announceReload();
  });

  // Closing the hosting tab ends the game for everybody in it.
  window.addEventListener("beforeunload", (e) => {
    if (role !== "host" || !snap || snap.players.filter((p) => p.here).length < 2) return;
    e.preventDefault();
    e.returnValue = "";
  });

  document.addEventListener("mrt:view", (e) => {
    if (e.detail !== "party") stopSearch();
    $("partyBtn").setAttribute("aria-pressed", String(e.detail === "party"));
  });
}

function fillChoices() {
  $("partyDifficulty").innerHTML = Object.entries(DIFFICULTIES)
    .map(([id, d]) => `<button class="mode-btn" type="button" data-difficulty="${id}" aria-pressed="false">${d.label}</button>`)
    .join("");
  $("partyTurn").innerHTML = PARTY_TURNS.map(
    (t) => `<button class="mode-btn" type="button" data-turn="${t}" aria-pressed="false">${describeTurn(t)}</button>`
  ).join("");
}

// Returns true when the page should open on a party game rather than a solo
// round: a join link, or a game this tab was already in.
export function initParty() {
  fillChoices();
  fillMatchSizes();
  wire();
  applyMapStyle();
  $("partyName").value = savedName();

  // An online match this tab was in, if it is recent enough.
  const found = readMatch(session.get(ONLINE_KEY));
  const om = found?.fresh ?? null;
  if (found?.stale) {
    session.set(ONLINE_KEY, null);
    // What the old match left for a reload to pick up.
    if (normaliseCode(session.get(GUEST_KEY)) === found.stale.code) session.set(GUEST_KEY, null);
    if (savedRoom()?.room?.online) forgetRoom();
  }
  let saved = savedRoom();
  // An online room with no fresh match record is an old one.
  if (saved?.room?.online && !om) {
    forgetRoom();
    saved = null;
  }

  if (saved || om?.role === "host") {
    // This tab was hosting: carry on, on the same code.
    const online = saved ? Boolean(saved.room.online) : true;
    showView("party");
    notice(online ? "Reopening your online match." : "Reopening your room.", { icon: "users" });
    loadStations()
      .then((stations) => {
        beginHosting(
          saved
            ? new PartyHost({ stations, name: savedName(), saved })
            : new PartyHost({ stations, name: matchSeatName(), code: om.code, online: true, resumed: true })
        );
        if (online && om) resumeMatch({ ...om, role: "host" });
      })
      .catch(() => toStart("Could not reopen the room. Host a new one."));
    return true;
  }

  if (om?.role === "guest" && normaliseCode(session.get(GUEST_KEY)) === om.code && !new URLSearchParams(location.search).get("id")) {
    // Back into the online match this tab was playing.
    resumeMatch(om);
    return true;
  }

  const params = location.pathname === "/join" ? new URLSearchParams(location.search) : null;
  const fromLink = params ? normaliseCode(params.get("id")) : "";
  const forceRelay = params?.get("relay") === "1";
  const rejoin = normaliseCode(session.get(GUEST_KEY));
  if (fromLink || isValidCode(rejoin)) {
    const c = fromLink || rejoin;
    // The address goes back to the page's own; a reload rejoins from
    // session storage instead.
    if (location.pathname === "/join") history.replaceState(null, "", "/");
    showView("party");
    toStart();
    $("joinCode").value = c;
    if (isValidCode(c) && savedName()) join(c, { forceRelay });
    else {
      startMsg(isValidCode(c) ? "Enter your name, then Join." : "");
      $("partyName").focus();
    }
    return true;
  }
  return false;
}
