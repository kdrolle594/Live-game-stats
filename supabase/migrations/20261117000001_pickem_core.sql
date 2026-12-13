-- Pick'em Phase 1. Everything is prefixed pickem_ because this database is shared with Price-Book.
-- Clients never write tables directly. All writes go through the functions below.

-- ---------------------------------------------------------------- tables

create table public.pickem_profiles (
    id               uuid primary key references auth.users (id) on delete cascade,
    nickname         text,
    coins            integer not null default 500 check (coins >= 0),
    streak           integer not null default 0 check (streak >= 0),
    last_daily_claim date,
    created_at       timestamptz not null default now(),
    constraint nickname_format check (nickname is null or nickname ~ '^[A-Za-z0-9_]{3,16}$')
);
create unique index pickem_profiles_nickname_key on public.pickem_profiles (lower(nickname));

-- Filled by the sync-games Edge Function from the ESPN scoreboard.
create table public.pickem_games (
    id          text primary key,                 -- ESPN event id
    start_time  timestamptz not null,
    home_id     text not null,
    away_id     text not null,
    home_abbr   text not null,
    away_abbr   text not null,
    status      text not null check (status in ('pre', 'in', 'post', 'cancelled')),
    winner_id   text,
    season_year integer not null,                 -- ESPN season year (2027 = 2026-27)
    season_type integer not null,                 -- 2 regular, 3 playoffs, 5 play-in
    graded      boolean not null default false,
    updated_at  timestamptz not null default now()
);
create index pickem_games_ungraded_idx on public.pickem_games (start_time) where not graded;

create table public.pickem_picks (
    id         bigint generated always as identity primary key,
    user_id    uuid not null references public.pickem_profiles (id) on delete cascade,
    game_id    text not null references public.pickem_games (id),
    team_id    text not null,
    wager      integer not null check (wager between 10 and 200),
    is_lock    boolean not null default false,
    pick_date  date not null,                     -- game day (ET); one Lock per day
    result     text not null default 'pending' check (result in ('pending', 'won', 'lost', 'refunded')),
    payout     integer not null default 0,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (user_id, game_id)
);
create unique index pickem_picks_one_lock_per_day on public.pickem_picks (user_id, pick_date) where is_lock;
create index pickem_picks_game_idx on public.pickem_picks (game_id) where result = 'pending';

-- Every coin change, for auditing. Leaderboards are computed from picks.
create table public.pickem_ledger (
    id         bigint generated always as identity primary key,
    user_id    uuid not null references public.pickem_profiles (id) on delete cascade,
    amount     integer not null,
    reason     text not null check (reason in ('signup', 'daily', 'wager', 'payout', 'refund')),
    pick_id    bigint references public.pickem_picks (id) on delete set null,
    created_at timestamptz not null default now()
);
create index pickem_ledger_user_idx on public.pickem_ledger (user_id, created_at desc);
create index pickem_ledger_pick_idx on public.pickem_ledger (pick_id);

-- ---------------------------------------------------------------- RLS
-- Read-only access. No insert/update/delete policies, so those are denied.

alter table public.pickem_profiles    enable row level security;
alter table public.pickem_games       enable row level security;
alter table public.pickem_picks       enable row level security;
alter table public.pickem_ledger enable row level security;

create policy "own profile" on public.pickem_profiles for select
    to authenticated using ((select auth.uid()) = id);

create policy "games are public" on public.pickem_games for select
    to anon, authenticated using (true);

create policy "own picks" on public.pickem_picks for select
    to authenticated using ((select auth.uid()) = user_id);

create policy "own ledger" on public.pickem_ledger for select
    to authenticated using ((select auth.uid()) = user_id);

revoke all on public.pickem_profiles, public.pickem_games, public.pickem_picks, public.pickem_ledger from anon, authenticated;
grant select on public.pickem_games to anon, authenticated;
grant select on public.pickem_profiles, public.pickem_picks, public.pickem_ledger to authenticated;

-- ---------------------------------------------------------------- helpers

create schema if not exists pickem_private;
revoke all on schema pickem_private from public, anon, authenticated;

-- "Today" for pick'em is the US Eastern calendar day.
create or replace function pickem_private.et_date(ts timestamptz default now())
returns date language sql stable set search_path = '' as $$
    select (ts at time zone 'America/New_York')::date;
$$;

-- Create the caller's pick'em profile (500 starting coins) on first use.
-- No trigger on auth.users: this project's auth is shared with another app.
create or replace function pickem_private.ensure_profile(p_uid uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
    insert into public.pickem_profiles (id) values (p_uid) on conflict (id) do nothing;
    if found then
        insert into public.pickem_ledger (user_id, amount, reason) values (p_uid, 500, 'signup');
    end if;
end;
$$;

-- ---------------------------------------------------------------- user actions

create or replace function public.pickem_set_nickname(p_nickname text)
returns text language plpgsql security definer set search_path = '' as $$
declare
    v_uid uuid := auth.uid();
begin
    if v_uid is null then raise exception 'Sign in first' using errcode = '28000'; end if;
    perform pickem_private.ensure_profile(v_uid);
    if p_nickname is null or p_nickname !~ '^[A-Za-z0-9_]{3,16}$' then
        raise exception 'Nickname must be 3-16 letters, numbers or _' using errcode = '22023';
    end if;
    if exists (select 1 from public.pickem_profiles where lower(nickname) = lower(p_nickname) and id <> v_uid) then
        raise exception 'Nickname taken' using errcode = '23505';
    end if;
    update public.pickem_profiles set nickname = p_nickname where id = v_uid;
    return p_nickname;
end;
$$;

-- +100 coins once per ET day. Safe to call on every app open.
create or replace function public.pickem_claim_daily()
returns table (claimed boolean, balance integer) language plpgsql security definer set search_path = '' as $$
declare
    v_uid   uuid := auth.uid();
    v_today date := pickem_private.et_date();
    v_coins integer;
begin
    if v_uid is null then raise exception 'Sign in first' using errcode = '28000'; end if;
    perform pickem_private.ensure_profile(v_uid);

    update public.pickem_profiles p
       set coins = p.coins + 100, last_daily_claim = v_today
     where p.id = v_uid and (p.last_daily_claim is null or p.last_daily_claim < v_today)
    returning p.coins into v_coins;

    if found then
        insert into public.pickem_ledger (user_id, amount, reason) values (v_uid, 100, 'daily');
        return query select true, v_coins;
    else
        return query select false, p.coins from public.pickem_profiles p where p.id = v_uid;
    end if;
end;
$$;

-- Make or change a pick before tip-off. Changing refunds the old wager.
create or replace function public.pickem_place_pick(p_game_id text, p_team_id text, p_wager integer, p_lock boolean default false)
returns table (pick_id bigint, balance integer) language plpgsql security definer set search_path = '' as $$
declare
    v_uid   uuid := auth.uid();
    v_game  public.pickem_games;
    v_prof  public.pickem_profiles;
    v_old   public.pickem_picks;
    v_delta integer;
    v_day   date;
    v_id    bigint;
begin
    if v_uid is null then raise exception 'Sign in first' using errcode = '28000'; end if;
    perform pickem_private.ensure_profile(v_uid);

    select * into v_prof from public.pickem_profiles where id = v_uid for update;
    if v_prof.nickname is null then raise exception 'Set a nickname first' using errcode = '22023'; end if;

    select * into v_game from public.pickem_games where id = p_game_id;
    if not found then raise exception 'Game not open for picks yet' using errcode = '22023'; end if;
    if v_game.status <> 'pre' or v_game.start_time <= now() then
        raise exception 'Picks are locked for this game' using errcode = '22023';
    end if;
    if p_team_id not in (v_game.home_id, v_game.away_id) then
        raise exception 'Team not in this game' using errcode = '22023';
    end if;
    if p_wager is null or p_wager < 10 or p_wager > 200 then
        raise exception 'Wager must be 10-200' using errcode = '22023';
    end if;

    v_day := pickem_private.et_date(v_game.start_time);
    if coalesce(p_lock, false) and exists (
        select 1 from public.pickem_picks
         where user_id = v_uid and pick_date = v_day and is_lock and game_id <> p_game_id
    ) then
        raise exception 'Lock already used for this day' using errcode = '22023';
    end if;

    select * into v_old from public.pickem_picks where user_id = v_uid and game_id = p_game_id;
    v_delta := p_wager - coalesce(v_old.wager, 0);
    if v_delta > v_prof.coins then raise exception 'Not enough coins' using errcode = '22023'; end if;

    insert into public.pickem_picks (user_id, game_id, team_id, wager, is_lock, pick_date)
    values (v_uid, p_game_id, p_team_id, p_wager, coalesce(p_lock, false), v_day)
    on conflict (user_id, game_id) do update
       set team_id = excluded.team_id, wager = excluded.wager,
           is_lock = excluded.is_lock, updated_at = now()
    returning id into v_id;

    if v_delta <> 0 then
        update public.pickem_profiles set coins = coins - v_delta where id = v_uid;
        insert into public.pickem_ledger (user_id, amount, reason, pick_id)
        values (v_uid, -v_delta, case when v_delta > 0 then 'wager' else 'refund' end, v_id);
    end if;

    return query select v_id, p.coins from public.pickem_profiles p where p.id = v_uid;
end;
$$;

-- Top 50 + the caller's own row. Shows nickname and net coins won only.
-- p_period: 'week' | 'month' | 'season' | 'playoffs'
create or replace function public.pickem_leaderboard(p_period text)
returns table (rank bigint, nickname text, net integer, picks integer, is_me boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
    v_uid    uuid := auth.uid();
    v_now_et timestamp := now() at time zone 'America/New_York';
    v_from   timestamptz;
    v_season integer;
begin
    if p_period = 'week' then
        v_from := date_trunc('week', v_now_et) at time zone 'America/New_York';
    elsif p_period = 'month' then
        v_from := date_trunc('month', v_now_et) at time zone 'America/New_York';
    elsif p_period in ('season', 'playoffs') then
        select max(season_year) into v_season from public.pickem_games;
    else
        raise exception 'Unknown period' using errcode = '22023';
    end if;

    return query
    with scored as (
        select pk.user_id,
               sum(case pk.result when 'won' then pk.payout - pk.wager else -pk.wager end)::integer as net,
               count(*)::integer as n
          from public.pickem_picks pk
          join public.pickem_games g on g.id = pk.game_id
         where pk.result in ('won', 'lost')
           and case p_period
                   when 'season'   then g.season_year = v_season and g.season_type = 2
                   when 'playoffs' then g.season_year = v_season and g.season_type in (3, 5)
                   else g.start_time >= v_from
               end
         group by pk.user_id
    ), ranked as (
        select rank() over (order by s.net desc) as rk, pr.nickname, s.net, s.n, s.user_id = v_uid as me
          from scored s
          join public.pickem_profiles pr on pr.id = s.user_id
         where pr.nickname is not null
    )
    select r.rk, r.nickname, r.net, r.n, r.me
      from ranked r
     where r.rk <= 50 or r.me
     order by r.rk, r.nickname
     limit 51;
end;
$$;

-- ---------------------------------------------------------------- sync + grading
-- Called only by the sync-games Edge Function (service role).
-- p_games: [{id, start_time, home_id, away_id, home_abbr, away_abbr, status, winner_id, season_year, season_type}]

create or replace function public.pickem_sync_games(p_games jsonb)
returns table (games_saved integer, games_graded integer) language plpgsql security definer set search_path = '' as $$
declare
    v_upserted integer;
    v_graded   integer := 0;
    v_game     public.pickem_games;
    v_pick     record;
    v_streak   integer;
    v_bonus    integer;
    v_payout   integer;
begin
    insert into public.pickem_games as g (id, start_time, home_id, away_id, home_abbr, away_abbr,
                                   status, winner_id, season_year, season_type)
    select x.id, x.start_time, x.home_id, x.away_id, x.home_abbr, x.away_abbr,
           x.status, x.winner_id, x.season_year, x.season_type
      from jsonb_to_recordset(p_games) as x(
            id text, start_time timestamptz, home_id text, away_id text, home_abbr text, away_abbr text,
            status text, winner_id text, season_year integer, season_type integer)
    on conflict (id) do update
       set start_time = excluded.start_time, status = excluded.status, winner_id = excluded.winner_id,
           season_year = excluded.season_year, season_type = excluded.season_type, updated_at = now()
     where not g.graded;
    get diagnostics v_upserted = row_count;

    for v_game in
        select * from public.pickem_games
         where not graded
           and ((status = 'post' and winner_id is not null) or status = 'cancelled')
         order by start_time
         for update
    loop
        for v_pick in
            select pk.* from public.pickem_picks pk
             where pk.game_id = v_game.id and pk.result = 'pending'
             order by pk.id
             for update
        loop
            if v_game.status = 'cancelled' then
                update public.pickem_picks set result = 'refunded', payout = v_pick.wager, updated_at = now()
                 where id = v_pick.id;
                update public.pickem_profiles set coins = coins + v_pick.wager where id = v_pick.user_id;
                insert into public.pickem_ledger (user_id, amount, reason, pick_id)
                values (v_pick.user_id, v_pick.wager, 'refund', v_pick.id);

            elsif v_pick.team_id = v_game.winner_id then
                update public.pickem_profiles set streak = streak + 1 where id = v_pick.user_id
                returning streak into v_streak;
                -- 3 in a row = +10%, +10% per extra win, max +50% at 7
                v_bonus  := case when v_streak >= 3 then least((v_streak - 2) * 10, 50) else 0 end;
                v_payout := round(v_pick.wager * (case when v_pick.is_lock then 3 else 2 end) * (100 + v_bonus) / 100.0);
                update public.pickem_picks set result = 'won', payout = v_payout, updated_at = now()
                 where id = v_pick.id;
                update public.pickem_profiles set coins = coins + v_payout where id = v_pick.user_id;
                insert into public.pickem_ledger (user_id, amount, reason, pick_id)
                values (v_pick.user_id, v_payout, 'payout', v_pick.id);

            else
                update public.pickem_profiles set streak = 0 where id = v_pick.user_id;
                update public.pickem_picks set result = 'lost', payout = 0, updated_at = now()
                 where id = v_pick.id;
            end if;
        end loop;

        update public.pickem_games set graded = true where id = v_game.id;
        v_graded := v_graded + 1;
    end loop;

    return query select v_upserted, v_graded;
end;
$$;

-- ---------------------------------------------------------------- function access
-- Postgres grants EXECUTE to PUBLIC by default; lock each function down explicitly.

revoke all on function pickem_private.et_date(timestamptz)                         from public, anon, authenticated;
revoke all on function pickem_private.ensure_profile(uuid)                         from public, anon, authenticated;
revoke all on function public.pickem_set_nickname(text)                            from public, anon;
revoke all on function public.pickem_claim_daily()                                 from public, anon;
revoke all on function public.pickem_place_pick(text, text, integer, boolean)      from public, anon;
revoke all on function public.pickem_leaderboard(text)                         from public;
revoke all on function public.pickem_sync_games(jsonb)                             from public, anon, authenticated;

grant execute on function public.pickem_set_nickname(text)                         to authenticated;
grant execute on function public.pickem_claim_daily()                              to authenticated;
grant execute on function public.pickem_place_pick(text, text, integer, boolean)   to authenticated;
grant execute on function public.pickem_leaderboard(text)                      to anon, authenticated;
grant execute on function public.pickem_sync_games(jsonb)                          to service_role;
grant usage on schema pickem_private to service_role;
