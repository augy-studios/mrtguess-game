-- Ranked online matches. Run after 009. Safe to run again.
--
-- An online match is a party game in which every player plays each station as
-- an ordinary server-tracked round of their own (mrtguessr_rounds, under
-- their own client_key), so each solved station goes on the leaderboard
-- through mrtguessr_submit exactly like a solo round. The host only keeps the
-- clock and the standings; it never sees an answer.
--
-- mrtguessr_races is the match: the host's settings (how many stations,
-- difficulty, time limit per station), and a seed that stays on the server
-- and decides which station comes at each index. Every player's round at
-- index k is on the same station. A round belonging to a match carries its
-- race_id and race_index; one player has at most one round per index, so a
-- reload asking again gets the same round back. race_seat marks a player's
-- first round in a match: the first 8 of them hold seats (a ninth, or a
-- tie for the last seat, gives its round back in the API).
--
-- Run it before deploying the site version that starts ranked matches. Until
-- it is applied, /api/race/open fails and the match is played Unranked, as
-- before. Solo rounds send no race_id and are not affected.
--
-- RLS stays on with no policies, so only the service role (the Vercel
-- functions) can read or write; new columns need no new grants.

create table if not exists mrtguessr_races (
  id uuid primary key default gen_random_uuid(),
  host_key text not null,
  -- Never returned by the API: with it, the order of stations could be worked out.
  seed text not null,
  stations smallint not null check (stations >= 1),
  difficulty text not null default 'normal'
    check (difficulty in ('easy', 'normal', 'hard')),
  turn_seconds smallint not null check (turn_seconds in (30, 60, 120)),
  created_at timestamptz not null default now()
);

alter table mrtguessr_races enable row level security;

create index if not exists mrtguessr_races_created
  on mrtguessr_races (created_at);

alter table mrtguessr_rounds
  add column if not exists race_id uuid references mrtguessr_races(id) on delete set null,
  add column if not exists race_index smallint check (race_index >= 0),
  add column if not exists race_seat boolean not null default false;

-- One round per player per station of a match.
create unique index if not exists mrtguessr_rounds_race_once
  on mrtguessr_rounds (race_id, client_key, race_index)
  where race_id is not null;

-- Seats in a match, and a match's rounds.
create index if not exists mrtguessr_rounds_race
  on mrtguessr_rounds (race_id)
  where race_id is not null;

-- As in 001, plus matches nobody has a round in any more.
create or replace function mrtguessr_prune()
returns void
language sql
volatile
as $$
  delete from mrtguessr_rate_limits where window_start < now() - interval '1 day';
  delete from mrtguessr_rounds r
  where r.created_at < now() - interval '2 days'
    and not r.submitted
    and not exists (select 1 from mrtguessr_leaderboard l where l.round_id = r.id);
  delete from mrtguessr_races m
  where m.created_at < now() - interval '2 days'
    and not exists (select 1 from mrtguessr_rounds r where r.race_id = m.id);
$$;

revoke all on function mrtguessr_prune() from public, anon, authenticated;
grant execute on function mrtguessr_prune() to service_role;
