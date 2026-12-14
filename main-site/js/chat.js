// The chat panel for party games. Everything here is the screen: the rules
// (cleaning, rate limit, relay) live in js/chat-core.js and party-host.js.
// Messages are drawn with textContent only. Nothing is stored; the list is
// gone when the party ends.

import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, setChatEnabled } from "./chat-core.js";
import { hydrateIcons } from "./ui.js";

const $ = (id) => document.getElementById(id);

let onSend = () => {};
let live = false; // a party is connected
let open = false;
let inParty = true; // the party view is the one on screen
let unread = 0;
let self = null;
let players = [];
const muted = new Set(); // pids, this session only
let lastPlayers = "";

const enabled = () => chatEnabled();

function stick() {
  const log = $("chatLog");
  return log.scrollHeight - log.scrollTop - log.clientHeight < 24;
}

function line(className, build) {
  const log = $("chatLog");
  const follow = stick();
  const li = document.createElement("li");
  li.className = className;
  build(li);
  log.appendChild(li);
  while (log.children.length > CHAT_KEEP) log.firstElementChild.remove();
  if (follow) log.scrollTop = log.scrollHeight;
  return li;
}

function drawBadge() {
  const badge = $("chatBadge");
  badge.textContent = unread > 99 ? "99+" : String(unread);
  badge.classList.toggle("hidden", unread === 0);
  $("chatBtn").setAttribute("aria-label", unread ? `Chat, ${unread} unread` : "Chat");
}

function drawVisibility() {
  const on = live && enabled() && inParty;
  $("chatBtn").classList.toggle("hidden", !on);
  if (!on) setOpen(false);
}

function setOpen(next) {
  open = next && live && enabled() && inParty;
  $("chatPanel").classList.toggle("hidden", !open);
  $("chatBtn").setAttribute("aria-expanded", String(open));
  if (open) {
    unread = 0;
    drawBadge();
    $("chatLog").scrollTop = $("chatLog").scrollHeight;
    if (matchMedia("(pointer: fine)").matches) $("chatInput").focus();
  }
}

function drawPlayers() {
  const others = players.filter((p) => p.pid !== self && !p.left);
  const key = JSON.stringify([others.map((p) => [p.pid, p.name]), [...muted]]);
  if (key === lastPlayers) return;
  lastPlayers = key;
  const list = $("chatPlayers");
  list.replaceChildren(
    ...others.map((p) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "player-name";
      name.textContent = p.name;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-quiet pill";
      btn.dataset.mute = p.pid;
      btn.textContent = muted.has(p.pid) ? "Unmute" : "Mute";
      btn.setAttribute("aria-label", `${muted.has(p.pid) ? "Unmute" : "Mute"} ${p.name}`);
      li.append(name, btn);
      return li;
    })
  );
  $("chatMuteBox").classList.toggle("hidden", others.length === 0);
}

function drawToggle() {
  const on = enabled();
  const el = $("chatSetting");
  el.setAttribute("aria-checked", String(on));
  el.querySelector(".switch-state").textContent = on ? "On" : "Off";
}

function submit(raw) {
  if (!live || !enabled()) return;
  const text = cleanChat(raw);
  if (!text) return;
  onSend(text);
}

/* ---- what the page calls ---- */

// A party is connected (or not): shows the button, or clears everything.
export function chatLive(on, you = null) {
  if (on === live) {
    self = you ?? self;
    drawVisibility();
    return;
  }
  live = on;
  self = you;
  if (!on) {
    $("chatLog").replaceChildren();
    muted.clear();
    players = [];
    lastPlayers = "";
    $("chatPlayers").replaceChildren();
    $("chatInput").value = "";
    unread = 0;
    drawBadge();
  }
  drawVisibility();
}

export function chatPlayers(list, you) {
  self = you;
  players = list;
  drawPlayers();
}

// { from, name, text }. Dropped when chat is off here or the sender is muted.
export function chatIncoming(msg) {
  if (!live || !enabled()) return;
  if (typeof msg?.text !== "string" || typeof msg?.name !== "string") return;
  if (msg.from !== self && muted.has(msg.from)) return;
  const own = msg.from === self;
  line(own ? "chat-line own" : "chat-line", (li) => {
    const who = document.createElement("span");
    who.className = "chat-name";
    who.textContent = own ? "You" : msg.name;
    const text = document.createElement("span");
    text.className = "chat-text";
    text.textContent = `: ${msg.text}`;
    li.append(who, text);
  });
  if (!open && !own) {
    unread += 1;
    drawBadge();
  }
}

export function chatSystem(text) {
  if (!live || !enabled()) return;
  line("chat-line system", (li) => {
    li.textContent = text;
  });
}

export function chatSlow() {
  chatSystem("Slow down a little.");
}

export function initChat({ send }) {
  onSend = send;
  const quick = $("chatQuick");
  quick.replaceChildren(
    ...QUICK_CHAT.map((q) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.textContent = q;
      b.dataset.quick = q;
      return b;
    })
  );
  $("chatInput").maxLength = CHAT_MAX;
  hydrateIcons($("chatBtn"));
  hydrateIcons($("chatPanel"));

  $("chatBtn").addEventListener("click", () => setOpen(!open));
  $("chatCloseBtn").addEventListener("click", () => {
    setOpen(false);
    $("chatBtn").focus();
  });
  $("chatOffBtn").addEventListener("click", () => {
    setChatEnabled(false);
    drawToggle();
    drawVisibility();
  });
  $("chatSetting").addEventListener("click", () => {
    setChatEnabled(!enabled());
    drawToggle();
    drawVisibility();
  });
  $("settingsBtn").addEventListener("click", drawToggle);
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const field = $("chatInput");
    submit(field.value);
    field.value = "";
    drawCount();
  });
  const drawCount = () => {
    const left = CHAT_MAX - [...$("chatInput").value].length;
    const c = $("chatCount");
    c.textContent = left <= 30 ? String(left) : "";
  };
  $("chatInput").addEventListener("input", drawCount);
  // Typing here is not a game shortcut.
  $("chatPanel").addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      setOpen(false);
      $("chatBtn").focus();
    }
  });
  quick.addEventListener("click", (e) => {
    const b = e.target.closest("[data-quick]");
    if (b) submit(b.dataset.quick);
  });
  $("chatPlayers").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mute]");
    if (!b) return;
    const pid = b.dataset.mute;
    if (muted.has(pid)) muted.delete(pid);
    else muted.add(pid);
    lastPlayers = "";
    drawPlayers();
  });
  document.addEventListener("mrt:view", (e) => {
    inParty = e.detail === "party";
    drawVisibility();
  });
  drawToggle();
  drawVisibility();
  drawBadge();
}
