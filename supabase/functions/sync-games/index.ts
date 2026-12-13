// Pulls the ESPN scoreboard for yesterday, today and tomorrow (ET),
// saves games and grades finished ones. Called every 5 min by pg_cron.
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard';
// ESPN refuses some server requests; the app's Cloudflare Worker proxy is the fallback
const PROXY = 'https://winter-sky-692e.kdrolle594.workers.dev/?url=';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; NBALiveHub/1.0)', 'Accept': 'application/json' };
const CANCELLED = new Set(['STATUS_POSTPONED', 'STATUS_CANCELED', 'STATUS_FORFEIT']);

// YYYYMMDD in US Eastern time, offset by `days`
function etDate(days: number): string {
    const d = new Date(Date.now() + days * 86_400_000);
    return d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).replaceAll('-', '');
}

async function fetchScoreboard(date: string) {
    const url = `${ESPN}?dates=${date}`;
    let res = await fetch(url, { headers: HEADERS });
    if (!res.ok) res = await fetch(PROXY + encodeURIComponent(url), { headers: HEADERS });
    if (!res.ok) throw new Error(`ESPN ${res.status}`);
    return res.json();
}

// deno-lint-ignore no-explicit-any
function toRow(event: any) {
    const comp = event.competitions?.[0];
    const home = comp?.competitors?.find((c: any) => c.homeAway === 'home');
    const away = comp?.competitors?.find((c: any) => c.homeAway === 'away');
    if (!home || !away) return null;

    const type = event.status?.type ?? {};
    const status = CANCELLED.has(type.name) ? 'cancelled' : type.state; // pre | in | post
    if (!['pre', 'in', 'post', 'cancelled'].includes(status)) return null;
    const winner = [home, away].find((c: any) => c.winner === true);

    return {
        id: String(event.id),
        start_time: event.date,
        home_id: String(home.team.id),
        away_id: String(away.team.id),
        home_abbr: home.team.abbreviation,
        away_abbr: away.team.abbreviation,
        status,
        winner_id: status === 'post' && winner ? String(winner.team.id) : null,
        season_year: event.season?.year,
        season_type: event.season?.type
    };
}

Deno.serve(async (req) => {
    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
        auth: { persistSession: false }
    });

    // Only the pg_cron job knows this secret (it lives in Vault)
    const { data: ok } = await db.rpc('pickem_check_cron', { p_secret: req.headers.get('x-cron-secret') ?? '' });
    if (ok !== true) return new Response('Forbidden', { status: 403 });

    const rows = [];
    for (const day of [-1, 0, 1]) {
        let data;
        try {
            data = await fetchScoreboard(etDate(day));
        } catch (e) {
            return new Response(String(e), { status: 502 });
        }
        for (const ev of data.events ?? []) {
            const row = toRow(ev);
            if (row?.season_year && row?.season_type) rows.push(row);
        }
    }

    const { data, error } = await db.rpc('pickem_sync_games', { p_games: rows });
    if (error) {
        console.error(error);
        return new Response(error.message, { status: 500 });
    }
    return Response.json({ fetched: rows.length, ...data?.[0] });
});
