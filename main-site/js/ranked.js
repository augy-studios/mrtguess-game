// Ranked online matches, on this device. The host does not judge: each player
// plays every station as a round on the server (api/round/*), the same round
// a solo player gets, so a solved station can go on the leaderboard. This
// module holds the current round for the party screen and turns the server's
// round view into the shape the party screen draws.
//
// The host is only told how each station went (see PartyHost.report). That is
// shown in the standings; the leaderboard counts the server's own record.

import { api } from "./api.js";

// Errors that will not go away by asking again.
const FINAL = new Set(["race_full", "race_over", "no_race", "bad_race_index", "bad_race_id"]);

export const isFinalError = (err) => FINAL.has(err?.code);

export function describeError(err) {
  switch (err?.code) {
    case "race_full":
      return "This ranked match is full, so you cannot play it.";
    case "race_over":
      return "This ranked match has ended for new players.";
    case "no_race":
      return "This ranked match could not be found.";
    case "offline":
      return "Rounds need a connection.";
    default:
      return err?.message || "Could not start your station.";
  }
}

// The server's view as the party screen's `round`.
export function partyRound(view, index) {
  if (!view) return null;
  const over = Boolean(view.solved || view.gave_up);
  return {
    id: index,
    mask: view.mask,
    length: view.length,
    hints: view.hints ?? { colors: [] },
    score: view.score,
    solved: Boolean(view.solved),
    gave_up: Boolean(view.gave_up),
    next_hint: view.next_hint ?? null,
    next_reveal_in: over || view.expired ? null : view.next_reveal_in ?? null,
    letters_left: null,
    scoring: view.scoring ?? null,
    feedback: null,
  };
}

// What this device tells the host: done once solved, given up, or out of time.
export function reportOf(view, index) {
  if (!view) return null;
  const done = Boolean(view.solved || view.gave_up || view.expired);
  const how = view.solved ? "solved" : view.gave_up ? "gave_up" : view.expired ? "out" : null;
  return { index, done, how, points: view.solved ? view.score : 0 };
}

export function answerOf(view) {
  return view?.answer ?? null;
}

// One device's rounds in one match. Calls `onChange(view, index)` whenever the
// current round changes, and `onError(err, index)` when it cannot be had.
export class RankedPlay extends EventTarget {
  constructor(raceId) {
    super();
    this.raceId = raceId;
    this.views = new Map(); // index -> latest server view
    this.loading = new Set();
    this.failed = new Map(); // index -> error
    this.timers = new Map();
    this.closed = false;
    this.revealed = new Set(); // indexes whose answer was asked for
  }

  view(index) {
    return this.views.get(index) ?? null;
  }

  // The round at `index`, started or fetched again after a reload.
  async ensure(index) {
    if (this.closed || this.views.has(index) || this.loading.has(index)) return;
    this.loading.add(index);
    this.failed.delete(index);
    try {
      this.set(index, await api.raceRound(this.raceId, index));
    } catch (err) {
      this.failed.set(index, err);
      this.dispatchEvent(new CustomEvent("error", { detail: { err, index } }));
    } finally {
      this.loading.delete(index);
    }
  }

  retry(index) {
    this.failed.delete(index);
    return this.ensure(index);
  }

  set(index, view) {
    if (this.closed) return;
    this.views.set(index, view);
    clearTimeout(this.timers.get(index));
    clearTimeout(this.timers.get(`${index}:end`));
    const live = !view.solved && !view.gave_up && !view.expired;
    // The next letter shows on the clock; ask for it then.
    if (live && view.next_reveal_in != null) {
      this.timers.set(index, setTimeout(() => this.refresh(index), Math.max(300, view.next_reveal_in + 150)));
    }
    // And the round ends on the clock too: ask again once time is up.
    if (live && view.time_left != null) {
      this.timers.set(`${index}:end`, setTimeout(() => this.refresh(index), view.time_left + 400));
    }
    this.dispatchEvent(new CustomEvent("change", { detail: { view, index } }));
  }

  async refresh(index) {
    const v = this.views.get(index);
    if (!v || this.closed) return;
    try {
      this.set(index, await api.state(v.round_id));
    } catch {
      // The next action or poll will tell.
    }
  }

  async act(index, kind, guess) {
    const v = this.views.get(index);
    if (!v) return null;
    const out = await (kind === "guess" ? api.guess(v.round_id, guess) : kind === "hint" ? api.hint(v.round_id) : api.giveUp(v.round_id));
    this.set(index, out);
    return out;
  }

  // Once a station is over for everybody, a round not yet finished is ended
  // to learn its answer (the server allows this once time has run out).
  async reveal(index) {
    const v = this.views.get(index);
    if (!v || v.solved || v.gave_up || this.revealed.has(index)) return;
    this.revealed.add(index);
    try {
      this.set(index, await api.giveUp(v.round_id));
    } catch {
      this.revealed.delete(index);
    }
  }

  close() {
    this.closed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
