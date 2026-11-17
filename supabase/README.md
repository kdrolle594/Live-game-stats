# Pick'em backend setup

1. **Project:** create a Supabase project (e.g. `nba-live-hub`).
2. **Database:** run `migrations/20261117000001_pickem_core.sql` (SQL editor, or `supabase db push`).
3. **Google sign-in**
   - Google Cloud Console → APIs & Services → Credentials → OAuth client (Web).
     Authorized redirect URI: `https://<project-ref>.supabase.co/auth/v1/callback`
   - Supabase → Authentication → Providers → Google: paste client ID + secret.
   - Supabase → Authentication → URL Configuration: add the site URL(s) the app is served from.
4. **Sync function**
   - Deploy `functions/sync-games` with JWT verification **off** (it checks `x-cron-secret` instead).
   - Set the function secret `CRON_SECRET` to a long random string.
5. **Cron:** add Vault secrets `project_url` and `cron_secret` (same value as above), then run
   `migrations/20261117000002_pickem_cron.sql`.
6. **Front end:** put the project URL and publishable key in `SUPABASE_URL` / `SUPABASE_KEY` at the top of `pickem.js`.
   Empty values keep Pick'em hidden.
