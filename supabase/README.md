# Pick'em backend

Lives in the **Price-Book** Supabase project (free plan limit). Everything is prefixed `pickem_`
so it never touches Price-Book's tables. No trigger on `auth.users`: a pick'em profile is created
the first time a signed-in user opens the app.

## Already done
- `migrations/20261117000001_pickem_core.sql` applied
- `migrations/20261117000002_pickem_cron.sql` applied: sync every 5 min, secret generated in Vault
- `functions/sync-games` deployed (JWT check off; it checks the Vault secret instead)
- `pickem.js` has the project URL + publishable key

## Still to do (dashboard)
1. Google Cloud Console → APIs & Services → Credentials → OAuth client (Web).
   Authorized redirect URI: `https://ynycodarqokklyncgzxh.supabase.co/auth/v1/callback`
2. Supabase → Authentication → Providers → Google: paste client ID + secret, enable.
3. Supabase → Authentication → URL Configuration → Redirect URLs: add the URL(s) the NBA app is served from.
