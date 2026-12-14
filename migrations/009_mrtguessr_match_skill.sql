-- Online matches: a browser's skill, for the shared matchmaking queue
-- (008_uwugames_matchmaking.sql). Run after 008. Safe to run again.
--
-- A percentile from 0 to 1 (1 is best): this client_key's best leaderboard
-- score among every name's best score on the best-score board
-- (mrtguessr_leaderboard_best). The link is mrtguessr_leaderboard.round_id to
-- mrtguessr_rounds.client_key, which the server wrote when the round started.
-- Ties count half. Null when this client_key has no submitted round, which
-- the queue treats as 0.5. Difficulty and time limit are already in a
-- round's score, so the board's own ranking is used as it is.
--
-- Called only by the Vercel function (main-site/api/_lib/skill.js), with the
-- service role key.

create or replace function mrtguessr_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select max(l.score) as best
    from mrtguessr_leaderboard l
    join mrtguessr_rounds r on r.id = l.round_id
    where r.client_key = p_client_key
  )
  select case
    when mine.best is null then null
    else (
      select (count(*) filter (where b.score < mine.best)
            + 0.5 * count(*) filter (where b.score = mine.best))::real
            / greatest(count(*), 1)
      from mrtguessr_leaderboard_best b
    )
  end
  from mine;
$$;

revoke all on function mrtguessr_match_skill(text) from public, anon, authenticated;
grant execute on function mrtguessr_match_skill(text) to service_role;
