# main-site

What Vercel deploys, served at <https://mrtguessr.uwuapps.org>. No build
step: these files are served as they are, and `api/` holds the serverless
functions.

| Path | What it is |
|---|---|
| `index.html` | The game page. Its `<head>` is the template every other page copies. |
| `404.html`, `404.css` | Not-found page. |
| `sw.js` | Service worker: offline shell, and the update bar's waiting worker. |
| `manifest.json` | PWA manifest. |
| `api/` | The game API, the only place game rules exist. See `api/README.md`. |
| `css/` | Theme system and app styles. |
| `js/` | ES modules. `app.js` is the entry point. |
| `data/` | Vendored sgraildata snapshot. |
| `vendor/` | Vendored Leaflet, for the map hint. |
| `images/` | Manifest screenshots. |

**The game screen:** the page opens on a round, the masked name and a text
box, with nothing to read first. Letters the server's clock reveals appear in
place, with a bar counting down to the next. Hints are bought in order from
one button; give up takes two taps. A solved round can be added to the
leaderboard under a name, which is remembered in this browser. A round left
open survives a reload, keyed by a random `client_key` in local storage. The
trophy button opens both leaderboards.

**Settings:** the gear button holds the Telegram bot's `/settings`, kept in
this browser's local storage and separate from the bot's:

| Setting | Default | What it does |
|---|---|---|
| Leaderboard name | not set | Checked by `/api/leaderboard/name`; also saved by every successful submit. |
| Add solved rounds automatically | off | Submits every solve under the saved name. Needs a name; clearing it turns this off. |
| Ask before buying a hint | off | The hint button takes a second tap, naming the cost. |
| Map hint colours | match page | Light or dark map whatever the page's mode. |
| Difficulty | normal | Easy, normal or hard, from the next round. Scales the points; see `api/README.md`. |
| Time limit | none | None, 2 minutes, 1 minute or 30 seconds. A limit scales the points and adds a speed bonus; running out ends the round with no points. |

The bot's "remove old round cards" is left out: there are no old cards here.
The bots always play normal with no time limit.

**Party games:** the people button in the header. One device hosts and shows
a code, a QR code and a link (`/join?id=CODE`); up to seven more join with
any of them, for eight players including the host. Before the game the host
picks the stations per game (5, 10, 20, or any number up to all 184), the
difficulty and the time per station (30 seconds, 1 or 2 minutes), and the
guests see the choices as they change. Every player gets the same station at
the same time, with the same letters showing in the same order, and buys
their own hints. A station ends when everybody still connected has solved it
or given up, or at the time limit. Points per station use the same
multipliers as solo; the game score at the end is the total times a length
multiplier (× 1 for 5 stations, × 1.25 for 10, × 1.5 for 20, a quarter more
per doubling, a little under 1 below 5).

The host's device runs the game (`js/party-host.js`) with the rules in
`js/rules.js`, and the devices talk directly over WebRTC, set up through
PeerJS's public broker, as `docs/STUN-p2p-spec.md` describes. A guest tries
STUN only first; if that cannot open in 15 seconds, it fetches short-lived
Cloudflare TURN credentials from `/api/turn` and tries once more through the
relay (`docs/CFTURN-p2p-spec.md`), showing "via relay" in the bar when it
gets one. The host stays STUN only. If the relay is off or unreachable, it
behaves as before: the devices have to be on the same network, or one on a
hotspot from the other. The host has the
answers in memory, so party scores never go on the leaderboard. A guest that
reloads or drops rejoins its seat by itself; a host that reloads carries on
with the same game and code, from session storage.

**Replays:** Share replay on a solo result, and Share replay or Watch replay
at the end of a party game. Online the link is short, `/r/<id>`, stored by
`/api/replay/create`; a party game that cannot reach the API gets a long link
with the whole game in it (`/?replay=...`, deflated JSON), the way chess-game
shares replays. A replay plays each station back with every player's letters,
hints and guesses, at 1x to 8x, and works every score out again from the
events. Solo replays are checked by the server; party ones say they are not.

## Online matches

**Find a match** on the party screen pairs a player with strangers who are
also searching, then plays an ordinary party game over the same peer-to-peer
pairing (STUN, then the Cloudflare relay). The player picks the match size, 2
to 8, and is matched only with players who picked the same size. The queue is
shared by every uwugames app, and this app is `mrtguess` in it. A search polls
`POST /api/match` about every two seconds.

- **Skill first, then anyone.** Skill is this browser's percentile (0 to 1) on
  the best-score leaderboard, worked out on the server from rounds started and
  submitted under its own `client_key` (`api/_lib/skill.js`, backed by
  `mrtguessr_match_skill`). The browser never sends it. A browser with no
  submitted round is unrated and counts as 0.5. Matching starts within 0.1 of
  a player's skill and widens until, after 30 seconds, anyone matches.
- **The longest-waiting player hosts**, with their own code; their options
  apply and are shown to the others on "Match found". The host starts the
  game when the match is full, or after 30 seconds with two or more players.
- **Ranked.** Each player plays every station as a server-tracked round of
  their own (`POST /api/round/new` with `race_id` and `race_index`, under their
  own `client_key`), on the same station for everybody, chosen by a seed that
  stays on the server (`api/_lib/race.js`, `mrtguessr_races`). The host only
  keeps the clock and the standings and never sees an answer; devices report
  how each station went, which is display only. At the end each player adds
  their solved stations to the leaderboard through the usual submit (or
  automatically, if Settings has that on). Eight players at most, ten minutes
  from the host's start to take a seat. If the match cannot be opened, the game
  is played **Unranked** as a party game and says so on screen. Manual
  host/join parties are not ranked.
- **Reload:** the tab remembers its match in session storage for 15 minutes
  (`js/match-resume.js`). After a reload the host reopens the same code as an
  ordinary party, settings and room kept, and starts it by hand; guests rejoin
  the same code, retrying while the host comes back. Nothing searches again.
- **Names** are the one last used on the leaderboard, else "Player".
- **Migrations:** `008_uwugames_matchmaking.sql` (the shared queue, the same
  file in every uwugames repo) and `009_mrtguessr_match_skill.sql`. Without
  `009`, matches still work, with everyone unrated.
- **Rate limit (manual, Vercel Firewall):** `/api/match`, keyed by IP, 120
  requests per 60 seconds, action Deny.

**Offline:** the page, its scripts, the station and line data, Leaflet and the
Jua font are precached, so the site loads with no connection. Rounds need the
network: nothing under `/api/` is ever cached. A party game needs it only to
pair, and PeerJS is loaded from cdnjs when somebody hosts or joins, never
cached by the service worker. `/join` and `/r/<id>` are rewrites to the game
page, in `vercel.json` and in the worker.

**Privacy:** in a party game each device learns the others' public IP
addresses, as any peer-to-peer connection does, and PeerJS's broker sees peer
ids and IP addresses, never the game. When the relay is used, Cloudflare
carries the encrypted traffic and sees both devices' IP addresses and how much
passes, never the content; a relayed guest's host sees a Cloudflare address
instead of the guest's own. The privacy policy should say so.

**Relay (TURN):** `api/turn.js` answers only pages on this same site (custom
domain, `.vercel.app`, previews, `vercel dev`), by POST, and never caches.
Cloudflare bills data it sends past 1,000 GB a month at $0.05 per GB; about
80 MB per relayed guest-hour. Watch usage under Realtime in the Cloudflare
dashboard.

- **Rate limit, the cost guard.** Vercel project, Firewall, Configure, New
  rule: if Request Path equals `/api/turn`, then Rate Limit keyed by IP,
  30 requests per 60 seconds, action Deny (429).
- **Emergency stop.** Fastest: delete or regenerate the TURN key under
  Realtime, TURN Server in Cloudflare; the endpoint fails at once and games
  fall back to STUN only. Re-enable with a new key in `CF_TURN_KEY_ID` and
  `CF_TURN_API_TOKEN`, then redeploy. Slower: set `TURN_DISABLED=1` and
  redeploy; remove it and redeploy to turn the relay back on. Credentials
  already handed out last until their 4 hour TTL unless the key is deleted.
- **Testing.** A join link with `&relay=1` (`/join?id=CODE&relay=1`) skips
  the direct attempt. `chrome://webrtc-internals` or `about:webrtc` shows
  which pair was picked.

**Updates:** a new service worker installs and waits. The update bar at the
top of the page offers Reload or Not now, and nothing reloads until the reader
asks. See `docs/update-bar-spec.md`.

Bump `VERSION` in `sw.js` on every change to anything in this directory.

## Live chat

Party games, including online matches, have a chat button with a panel. Chat is
peer to peer only: a guest sends its message to the host, the host cleans it
and relays it to everybody over the game's existing connection. It never goes
to a server and is gone when the game ends.

- Free text up to 140 characters, run through the GFTV word filter
  (`js/chat-core.js`, the same file in every uwugames repo), plus one-tap quick
  reactions. Links are masked.
- The host limits each player to 3 messages in 5 seconds and tells a player
  who goes over to slow down. Names come from the host's player list.
- **Mute** a player in the panel (this device, this session). **Chat off** is a
  switch in Settings, or "Turn chat off" in the panel; off hides the button,
  sends nothing and drops incoming messages (the host still relays for others).
- The host can **remove** a player (confirm first), in the lobby or in the
  game. The player's id is refused for the rest of the party and its saved
  rejoin is cleared.
- Tests: `node scripts/test-chat.mjs`.

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | Used for |
|---|---|
| `SUPABASE_URL` | The shared uwuapps project. Already set. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. Already set. |
| `BOT_API_TOKEN` | The bots' bearer token. New for this app. |
| `CF_TURN_KEY_ID` | Cloudflare TURN key ID, for `/api/turn`. Already set. Without it the relay is off and games stay STUN only. |
| `CF_TURN_API_TOKEN` | That key's API token. Server side only. Already set. |
| `TURN_ALLOWED_ORIGINS` | Optional. Extra origins allowed to use `/api/turn`, comma separated, exact, no trailing slash. Only for another project sharing this endpoint. |
| `TURN_DISABLED` | Optional off switch for the relay. Any value; takes effect on the next deploy. |

`LTA_ACCOUNT_KEY` exists on the project and is not used here.
