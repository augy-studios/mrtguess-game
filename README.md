# MRT Station Guesser

Guess the Singapore MRT or LRT station from its masked name. A letter shows
every 15 seconds, Skribbl style, and every letter and hint costs points.

Live at <https://mrtguessr.uwuapps.org>. Three clients over one API: a PWA, a
Telegram bot and a Discord bot. The PWA also plays party games, up to eight
people on one wifi with no server in between, and shares replays of solo
rounds and party games as links.

## What runs where

| Part | Runs on |
|---|---|
| `main-site/`, the PWA and the game API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `mrtguessr_*` tables | The shared uwuapps Supabase project |
| `telegram-bot/` | The Debian 13 VPS, one process |
| `discord-bot/` | The Debian 13 VPS, one process |

**On the VPS: the two bots, one process each, and nothing else.** No cron, no
database, no web server. Each bot draws its map hint with Pillow in its own
process. The bots never hold a Supabase key; they call the API.

## Layout

```
README.md
migrations/      SQL to run in the Supabase SQL editor
scripts/         seed script and pre-deploy checks
docs/            the specs
main-site/       the site Vercel deploys, including api/
telegram-bot/    Telethon bot
discord-bot/     discord.py bot
```

The specs this is built to are in `docs/`: `01-station-guess.md`, the
`uwuapps-*.md` theme specs, `update-bar-spec.md`,
`telethon-richmessage-retrofit.md`, `STUN-p2p-spec.md` and its relay
retrofit, `CFTURN-p2p-spec.md`.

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
- Kicks also use a hidden random per-browser id so a reload doesn't get round
  them; the id isn't the leaderboard key and never leaves the game connection.
- Tests: `node scripts/test-chat.mjs`.

## First setup

1. Run every file in `migrations/`, in order, in the Supabase SQL editor.
   `002` loads the stations; `python scripts/seed_supabase.py` does the same
   if you would rather not paste it.
2. On the Vercel project, add `BOT_API_TOKEN`: a long random string, for
   example from `openssl rand -hex 32`. `SUPABASE_URL` and
   `SUPABASE_SERVICE_KEY` are already there.
3. For the party relay, `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` are already
   set. Add the Vercel Firewall rate limit on `/api/turn` described under
   *Relay (TURN)* in `main-site/README.md`.
4. Deploy `main-site`.
5. Set up the Telegram bot: `telegram-bot/setup.md`.
6. Set up the Discord bot: `discord-bot/setup.md`.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks:

```
node scripts/check-sw.mjs
node scripts/check-precache.mjs
node scripts/check-theme.mjs
```

## Build status

Following the build order in `docs/01-station-guess.md`:

- [x] 0. Theme and the head template (`main-site/index.html`)
- [x] 1. Schema (`migrations/`) and seed (`scripts/seed_supabase.py`)
- [x] 2. The API
- [x] 3. Telegram bot
- [x] Check the mechanic is fun on Telegram before going further
- [x] 4. PWA game screen
- [x] 5. Discord bot

All five hint tiers are in the API already, since the letter reveal is the
core mechanic and the step 3 check needs it.
