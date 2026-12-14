// POST /api/round/new  { client_key, difficulty?, turn_seconds? }
// Starts a round. The answer stays in mrtguessr_rounds; the reply carries
// only the mask and the free first hint. difficulty is easy, normal or hard,
// turn_seconds 30, 60 or 120; leave either out for normal with no limit.
//
// Ranked online matches (js/party.js) use another shape of the same call:
//   { client_key, race_id, race_index }
//     -> the round view, plus race_id and race_index
//     This player's own round at that station of the match: the same station
//     for everybody, chosen by the match's seed, with the match's difficulty
//     and time limit. Asking again gives the same round back. A new player
//     takes a seat: at most RACE_MAX_PLAYERS, only for ten minutes after the
//     match opened (api/race/open.js). See _lib/race.js.

import { randomInt } from "node:crypto";
import { clientKey, endpoint, HttpError } from "../_lib/http.js";
import { newRoundRow, pickStation, stationById, stations, view } from "../_lib/game.js";
import { holdsSeat, planRound, stationAt } from "../_lib/race.js";
import { rest, rpc } from "../_lib/supabase.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// This player's round at one station of a ranked match.
async function raceRound(key, body) {
  const raceId = typeof body.race_id === "string" ? body.race_id.trim().toLowerCase() : "";
  if (!UUID.test(raceId)) throw new HttpError(400, "bad_race_id");
  const index = typeof body.race_index === "number" ? body.race_index : Number.NaN;

  const [race] = (await rest(`mrtguessr_races?id=eq.${raceId}&select=*`)) ?? [];
  const all = await stations();
  const wanted = encodeURIComponent(key);
  const own = (await rest(`mrtguessr_rounds?race_id=eq.${raceId}&client_key=eq.${wanted}&select=*&limit=200`)) ?? [];
  const seatRows = (await rest(`mrtguessr_rounds?race_id=eq.${raceId}&race_seat=eq.true&select=id&order=created_at.asc,id.asc&limit=9`)) ?? [];

  const plan = planRound(
    race,
    index,
    { mine: own.find((r) => r.race_index === index) ?? null, seated: own.length > 0, seats: seatRows.length },
    key,
    Date.now(),
    all.length
  );
  const reply = (round, station) => ({ ...view(round, station), race_id: raceId, race_index: index });
  if (plan.existing) return reply(plan.existing, await stationById(plan.existing.station_id));

  const station = stationAt(race, all, index);
  if (!station) throw new HttpError(400, "bad_race_index");
  let round;
  try {
    [round] = await rest("mrtguessr_rounds", {
      method: "POST",
      body: {
        ...newRoundRow(station, key, { difficulty: race.difficulty, turn_seconds: race.turn_seconds }),
        race_id: raceId,
        race_index: index,
        race_seat: plan.seat,
      },
      prefer: "return=representation",
    });
  } catch (err) {
    // The same player asking twice at once: the other request's round.
    const [again] = (await rest(`mrtguessr_rounds?race_id=eq.${raceId}&client_key=eq.${wanted}&race_index=eq.${index}&select=*`)) ?? [];
    if (!again) throw err;
    return reply(again, await stationById(again.station_id));
  }

  // Two new players taking seats together can both have passed the check
  // above. Whoever is not among the first RACE_MAX_PLAYERS gives the seat back.
  if (plan.seat) {
    const after = (await rest(`mrtguessr_rounds?race_id=eq.${raceId}&race_seat=eq.true&select=id&order=created_at.asc,id.asc&limit=9`)) ?? [];
    if (!holdsSeat(after, round.id)) {
      await rest(`mrtguessr_rounds?id=eq.${round.id}`, { method: "DELETE" });
      throw new HttpError(409, "race_full", "That match is full.");
    }
  }
  return reply(round, station);
}

export default endpoint("POST", async ({ bot, body }) => {
  const key = clientKey(body.client_key, bot);
  if (body.race_id !== undefined) {
    if (bot) throw new HttpError(400, "bad_client_key");
    return raceRound(key, body);
  }
  const station = await pickStation(key);

  const [round] = await rest("mrtguessr_rounds", {
    method: "POST",
    body: newRoundRow(station, key, body),
    prefer: "return=representation",
  });

  // Now and then, clear out abandoned rounds.
  if (randomInt(50) === 0) rpc("mrtguessr_prune", {}).catch((err) => console.warn("prune failed:", err.message));

  return view(round, station);
});
