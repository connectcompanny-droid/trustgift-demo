-- TRUSTGIFT: keep a safe, short e-mail delivery detail on each payment proof reminder log.
--   email_error    provider status / message (never a secret), written by the Edge Function.
--   email_sent_at  when the provider accepted the e-mail.
-- email_status values: pending | sent | failed | email_provider_not_configured.
-- Requires 20261216050000. Safe to run again.

alter table public.payment_reminder_logs add column if not exists email_error text;
alter table public.payment_reminder_logs add column if not exists email_sent_at timestamptz;
