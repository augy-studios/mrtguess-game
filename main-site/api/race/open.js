// POST /api/race/open  { client_key, stations, difficulty?, turn_seconds }
//   -> { race_id, stations, difficulty, turn_seconds }
// The host of an online match opens it here, once, when the game starts. No
// round is made and no station is chosen: each player then asks for their own
// round at each index with /api/round/new { race_id, race_index }. See
// _lib/race.js and migrations/010.

import { randomBytes } from "node:crypto";
import { clientKey, endpoint, HttpError } from "../_lib/http.js";
import { stations } from "../_lib/game.js";
import { rest } from "../_lib/supabase.js";
import { cleanDifficulty } from "../../js/rules.js";

export default endpoint("POST", async ({ bot, body }) => {
  if (bot) throw new HttpError(400, "bad_client_key");
  const key = clientKey(body.client_key);
  const count = Number(body.stations);
  const all = await stations();
  if (!Number.isInteger(count) || count < 1 || count > all.length) throw new HttpError(400, "bad_stations");
  const turn = Number(body.turn_seconds);
  if (![30, 60, 120].includes(turn)) throw new HttpError(400, "bad_turn");

  const [race] = await rest("mrtguessr_races", {
    method: "POST",
    body: {
      host_key: key,
      seed: randomBytes(16).toString("hex"),
      stations: count,
      difficulty: cleanDifficulty(body.difficulty),
      turn_seconds: turn,
    },
    prefer: "return=representation",
  });
  return { race_id: race.id, stations: race.stations, difficulty: race.difficulty, turn_seconds: race.turn_seconds };
});
