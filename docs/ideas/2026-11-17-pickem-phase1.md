# Pick'em — Phase 1 (Core)

## Roadmap
1. **Core** (this doc): Google sign-in, winner picks + coin wagers, server grading, Lock + streak, weekly & season leaderboards
2. Player duels + crowd upset bonus
3. Live quarter picks
4. Ranks / seasons
5. Cosmetic shop + power-ups

One currency: **coins**. Used for wagers now, shop/power-ups later. No cash value.

## Goal
Signed-in users pick game winners and wager coins. Picks lock at tip-off and grade automatically. Daily coins, streaks and leaderboards bring users back.

### Coin rules
- New user: 500 coins.
- Daily login: +100 (once per ET calendar day). No top-up — at 0 coins you wait for daily claim or win.
- Wager: 10–200 per pick, never more than balance.
- Correct pick pays 2x wager; wrong pick loses wager.
- **Lock:** 1 pick per day pays 3x.
- **Streak:** 3+ correct in a row = +10% payout, +10% per extra win, max +50% (7 in a row). A miss resets to 0. Cancelled games don't affect it.

## UI changes
- **Header:** "Sign in with Google" button. Signed in → nickname + coin balance.
- **First sign-in:** prompt to set a nickname (3–16 chars, letters/numbers/underscore, unique).
- **Game card**
  - Upcoming: two team pick buttons, wager stepper, 🔒 Lock toggle. After picking: "You: BOS · 50🪙".
  - Live: pick shown as locked.
  - Final: ✅ +100 or ❌ −50.
- **Pick'em dialog** (from header), 3 tabs:
  - My picks: history + current streak.
  - Weekly: top 50 by coins won this week (resets Monday 12am ET). Your rank pinned at bottom.
  - Season: top 50 by coins won this NBA season. Your rank pinned.
  - Leaderboards show **nickname only** (no avatars, no real names).
- Signed-out users see everything; tapping a pick button prompts sign-in.

## Data (Supabase)
### Tables
- `profiles` — id (auth user), nickname (unique), coins, streak, last_daily_claim
- `games` — espn_id, start_time, home, away, status (pre/in/post/cancelled), winner. Written only by the sync job.
- `picks` — user_id, game_id, team, wager, is_lock, result (pending/won/lost/refunded), payout. Unique (user_id, game_id).
- `coin_ledger` — user_id, amount, reason (signup/daily/wager/payout/refund), pick_id, created_at. Audit trail; leaderboards are computed from it.
- `seasons` — name, start_date, end_date (e.g. 2026-27: Oct–Jun). Season board sums winnings in the active range.

"Coins won" for leaderboards = net (payouts + refunds − wagers) within the period. Daily/signup coins don't count.

### Security
- RLS: users read own profile/picks; leaderboard views expose nickname + totals only. **No direct writes to coins, picks or games from the client.**
- All writes via DB functions (security definer):
  - `set_nickname(name)`
  - `claim_daily()`
  - `place_pick(game_id, team, wager, is_lock)` — checks game is `pre` and `start_time > now()`, balance, wager limits, daily Lock unused. Changing a pick refunds the old wager first.

### Sync job
`sync-games` Edge Function, run by pg_cron every 5 min:
1. Fetch ESPN scoreboard for today + tomorrow (direct call; no CORS issue server-side, so no Worker proxy).
2. Upsert `games`.
3. For newly final games: grade pending picks, pay winners, update streaks, write ledger rows.
4. Cancelled/postponed: refund wagers.

## Code changes
- `index.html` — sign-in button, coin badge, nickname dialog, Pick'em dialog, supabase-js script (pinned CDN version).
- `app.js` — Supabase client + Google auth, daily claim on load, pick controls on cards, Pick'em dialog (history, weekly, season).
- `style.css` — pick controls, dialogs, leaderboard; works at phone width.
- `sw.js` — never cache Supabase requests.
- `supabase/migrations/001_pickem.sql` — tables, RLS, functions, views.
- `supabase/functions/sync-games/index.ts` — sync + grading.
- `winter-sky-692e/src/worker.js` — no change.
- Setup: Google OAuth client (Google Cloud), Google provider in Supabase, pg_cron schedule.

## Edge cases
- Game tips early / cron lag → `place_pick` checks `start_time` server-side.
- Postponed/cancelled → refund, streak untouched.
- ESPN down → grading waits for next run; picks stay pending.
- Low balance / Lock used → controls disabled with message ("Daily coins in 6h").
- Past dates → show your picks/results only, no pick buttons.
- No games today → Pick'em dialog still shows history + leaderboards.
- Offline → pick buttons disabled.
- Nickname taken → inline error, try another.
- Daily claim twice → function is idempotent per ET day.

## Open questions
- Season boundaries: NBA regular season + playoffs, or regular season only?
- Phase 4 "seasons/ranks" was monthly — rename to avoid clashing with the NBA-season leaderboard?
