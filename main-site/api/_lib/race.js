// Ranked online matches, server side. A match (mrtguessr_races) is the host's
// settings and a seed that never leaves the server; each player plays every
// station of it as a round of their own. Kept apart from the database calls
// in race/open.js and round/new.js so it can be tested alone.

import { createHash } from "node:crypto";
import { HttpError } from "./http.js";

// The most players in a match: the party's host and seven guests.
export const RACE_MAX_PLAYERS = 8;

// A match is joined as it starts: a new player may take a seat only this long
// after it was opened. Players already in it may carry on for as long as the
// match can last (see raceEnds).
export const RACE_FRESH_MS = 10 * 60 * 1000;

// Time the party spends around each station: the countdown and the result.
const PER_STATION_SLACK_MS = 20 * 1000;

export function raceEnds(race) {
  return Date.parse(race.created_at) + RACE_FRESH_MS + race.stations * (race.turn_seconds * 1000 + PER_STATION_SLACK_MS);
}

// The station at `index`: the stations ordered by a hash of the match's seed
// and their id. Everybody in the match gets the same one, and nobody without
// the seed can work out which.
export function stationAt(race, stations, index) {
  const ranked = stations
    .map((s) => ({ s, h: createHash("sha256").update(`${race.seed}:${s.id}`).digest("hex") }))
    .sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : 0));
  return ranked[index]?.s ?? null;
}

// `race` is the match, `mine` this client's round at this index (or null),
// `seated` whether this client already holds a seat, `seats` how many seats
// are taken. Returns { existing } for a round asked for again, or { seat }:
// whether the new round takes a seat.
export function planRound(race, index, { mine, seated, seats }, key, now, stationCount) {
  if (!race) throw new HttpError(404, "no_race", "That match does not exist.");
  if (!Number.isInteger(index) || index < 0 || index >= race.stations || index >= stationCount) {
    throw new HttpError(400, "bad_race_index");
  }
  if (mine) return { existing: mine };

  const created = Date.parse(race.created_at);
  if (seated) {
    if (now > raceEnds(race)) throw new HttpError(410, "race_over", "That match is over.");
    return { seat: false };
  }
  if (now - created > RACE_FRESH_MS) throw new HttpError(410, "race_over", "That match started too long ago to join.");
  if (seats >= RACE_MAX_PLAYERS) throw new HttpError(409, "race_full", "That match is full.");
  return { seat: true };
}

// Whether `id` is among the first RACE_MAX_PLAYERS seat rows (oldest first).
// Two players taking seats together can both pass planRound; the one that is
// not among them takes its round back out.
export function holdsSeat(seatRows, id) {
  return seatRows.slice(0, RACE_MAX_PLAYERS).some((row) => row.id === id);
}
