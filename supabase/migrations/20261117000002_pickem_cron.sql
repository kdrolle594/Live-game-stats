-- Run sync-games every 5 minutes. The shared secret is generated here and kept in Vault;
-- the Edge Function checks it with pickem_check_cron().

create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'pickem_cron_secret')
 where not exists (select 1 from vault.secrets where name = 'pickem_cron_secret');

create or replace function public.pickem_check_cron(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
    select exists (select 1 from vault.decrypted_secrets
                    where name = 'pickem_cron_secret' and decrypted_secret = p_secret);
$$;
revoke all on function public.pickem_check_cron(text) from public, anon, authenticated;
grant execute on function public.pickem_check_cron(text) to service_role;

select cron.schedule(
    'pickem-sync-games',
    '*/5 * * * *',
    $$
    select net.http_post(
        url     := 'https://ynycodarqokklyncgzxh.supabase.co/functions/v1/sync-games',
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'pickem_cron_secret')
        ),
        body    := '{}'::jsonb,
        timeout_milliseconds := 30000
    );
    $$
);
