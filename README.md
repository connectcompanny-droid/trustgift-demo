# TrustGift demo

Static, mobile-first frontend hosted with GitHub Pages and backed by Supabase
Auth, Postgres, and private Storage. This is still a demo: administrators
review and persist plan entries in three independent queues, but no gifts are
sent, payments are collected, or cash payouts are processed. Center credits are
demo points only.

## Connect Supabase

1. Create a Supabase project.
2. In the Supabase SQL Editor, run the migrations in order:
   - [`supabase/migrations/20261126100000_initial_schema.sql`](./supabase/migrations/20261126100000_initial_schema.sql)
   - [`supabase/migrations/20261126163000_member_workflows.sql`](./supabase/migrations/20261126163000_member_workflows.sql)
   - [`supabase/migrations/20261126170400_support_agent_invitations.sql`](./supabase/migrations/20261126170400_support_agent_invitations.sql)
   - [`supabase/migrations/20261126173700_support_agent_management.sql`](./supabase/migrations/20261126173700_support_agent_management.sql)
   - [`supabase/migrations/20261126193000_all_phone_country_codes.sql`](./supabase/migrations/20261126193000_all_phone_country_codes.sql)
   - [`supabase/migrations/20261202204300_support_admin_inbox.sql`](./supabase/migrations/20261202204300_support_admin_inbox.sql)
   - [`supabase/migrations/20261202212400_plan_activity_admin.sql`](./supabase/migrations/20261202212400_plan_activity_admin.sql)
   - [`supabase/migrations/20261202214500_confirm_demo_plan_entries.sql`](./supabase/migrations/20261202214500_confirm_demo_plan_entries.sql)
   - [`supabase/migrations/20261202214600_accept_demo_entries_after_file.sql`](./supabase/migrations/20261202214600_accept_demo_entries_after_file.sql)
   - [`supabase/migrations/20261205001000_production_boards_and_entries.sql`](./supabase/migrations/20261205001000_production_boards_and_entries.sql)
   - [`supabase/migrations/20261206100000_require_auth_for_member_content.sql`](./supabase/migrations/20261206100000_require_auth_for_member_content.sql)
   - [`supabase/migrations/20261206235400_admin_entry_review_queue.sql`](./supabase/migrations/20261206235400_admin_entry_review_queue.sql)
   - [`supabase/migrations/20261207232000_member_dashboard_progress.sql`](./supabase/migrations/20261207232000_member_dashboard_progress.sql)
   - [`supabase/migrations/20261208160000_member_board_unlocks_and_upload_reliability.sql`](./supabase/migrations/20261208160000_member_board_unlocks_and_upload_reliability.sql)
   - [`supabase/migrations/20261208210000_atomic_plan_entry_requests.sql`](./supabase/migrations/20261208210000_atomic_plan_entry_requests.sql)
   - [`supabase/migrations/20261209102000_plan_entry_usdt_addresses.sql`](./supabase/migrations/20261209102000_plan_entry_usdt_addresses.sql)
   - [`supabase/migrations/20261209103000_personal_dashboard_isolation.sql`](./supabase/migrations/20261209103000_personal_dashboard_isolation.sql)
   - [`supabase/migrations/20261209110000_parallel_centers_admin_integrity.sql`](./supabase/migrations/20261209110000_parallel_centers_admin_integrity.sql)
   - [`supabase/migrations/20261209113000_admin_plan_request_rpc_and_proof_resilience.sql`](./supabase/migrations/20261209113000_admin_plan_request_rpc_and_proof_resilience.sql)
   - [`supabase/migrations/20261209114100_admin_entry_whatsapp_contact.sql`](./supabase/migrations/20261209114100_admin_entry_whatsapp_contact.sql)
   - [`supabase/migrations/20261209203400_admin_platform_member_directory.sql`](./supabase/migrations/20261209203400_admin_platform_member_directory.sql)
   - [`supabase/migrations/20261209210000_sequential_center_cascade.sql`](./supabase/migrations/20261209210000_sequential_center_cascade.sql)
   - Then every later file in `supabase/migrations/` in filename order, ending with
     [`20261216060000_admin_unsubmitted_signups_and_proof_alerts.sql`](./supabase/migrations/20261216060000_admin_unsubmitted_signups_and_proof_alerts.sql)
3. Copy the project URL and the **publishable key** (or legacy `anon` key)
   from Project Settings → API into `supabase-config.js`. Set `siteUrl` to the
   public HTTPS URL of this app; email confirmations use this value instead of
   the browser's current origin. Never put a `service_role` or secret key in
   frontend code.
4. In Supabase Authentication → URL Configuration, allow
   `https://trustgift.shop/**` as a redirect URL
   and set the Site URL to
   `https://trustgift.shop/`.
5. In Authentication → Providers → Email, choose whether email confirmation
   is required. With confirmation enabled, referrals count as active only once
   the referred member confirms their address.

The app checks that both `member_workflows_ready()` and
`support_agent_management_ready()` return true before enabling registration
and sign-in. A publishable key cannot apply schema changes; run all migrations
manually in the Supabase SQL Editor first.

## Administrator and support invitations

There is no public administrator sign-up or self-promotion flow. Provision the
first administrator only after creating and confirming its normal TrustGift
account:

1. In Supabase SQL Editor, replace the example address with that account's
   confirmed e-mail and run:

   ```sql
   update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
     || '{"trustgift_admin": true, "support_agent": true}'::jsonb
   where lower(email) = lower(trustgifts00@gmail.com');

   insert into public.support_agents (user_id)
   select id from auth.users
   where lower(email) = lower(trustgifts00@gmail.com')
   on conflict (user_id) do nothing;
   ```

2. Confirm that the account is now listed in `public.support_agents`; database
   policies use that table to grant inbox access. Sign out of TrustGift and sign
   in again so Supabase issues a JWT containing the new server-managed claims.
3. Link the Supabase project and deploy the Edge Function:

   ```sh
   supabase link --project-ref YOUR_PROJECT_REF
   supabase functions deploy support-invitations
   ```

   Legacy-secret JWT verification is turned off for this function
   (`verify_jwt = false` in `supabase/config.toml`); the function itself rejects
   any request without a valid signed-in user. If you deploy from the dashboard,
   name the function exactly `support-invitations` and turn off **Verify JWT with
   legacy secret**.

   The function uses Supabase's server-side `SUPABASE_URL` and
   `SUPABASE_SERVICE_ROLE_KEY` environment values. Never add the service-role
   key to `supabase-config.js` or any browser code. The function's CORS allowlist
   is the GitHub Pages origin; update `allowedOrigin` in
   `supabase/functions/support-invitations/index.ts` if the public domain
   changes.
4. Open **Admin → Support invitations**, enter the staff member's e-mail, then
   copy and send the generated link yourself. No e-mail is sent automatically.
   The invited person must register with that same address, accept the regular
   terms, and confirm the e-mail within 7 days. The one-time token is stored as
   a hash and redeemed by the Edge Function only after confirmation.

Only an administrator can create or revoke pending support-agent invitations,
or remove support-agent access. Support authorization is checked against the
`support_agents` table so removing an agent takes effect in database policies
without waiting for an existing JWT to expire. Reusing an accepted or expired
invitation never restores access. The invitation system cannot grant
administrator access; only the Supabase project owner can provision or change
the administrator claim. Apply all migrations before deploying/using the
function.

The registration form links to the demo Terms of Use (`2026-12-v1`) and Privacy
Policy (`2026-12-v2`). These texts describe the current demo, not a production
legal agreement. Have them reviewed and replace the operator/contact and
privacy retention details before public commercial use.

## Connected workflows

- **Access control:** Only sign-up, sign-in, password recovery, and legal pages
  are available without signing in. Boards, leaderboard, dashboard, profile,
  referrals, gifts, and support require an authenticated account; support
  administration and administrator tools also require their respective roles.
  Frontend routing and Supabase grants/RLS both restrict private content.
- **Authentication and profile:** Supabase Auth manages accounts and email
  confirmation. Profiles, contact details, accepted legal-text versions, and
  payment-method preferences are stored in the database with row-level
  security. A user can only manage their own private profile and contacts.
- **Personal dashboard:** Board access, referrals, approved contribution
  totals, and credits assigned to the signed-in member are personal. Shared
  queue/history data is returned by the authenticated `get_boards_state()`
  RPC; clients cannot read the underlying board tables directly. Available
  balance is shown as unavailable because payment and payout tracking are not
  implemented. Apply `20261209103000_personal_dashboard_isolation.sql` to
  enable personal totals and restrict direct access to those tables.
- **Parallel centers:** Each plan stores three FIFO centers with ten positions
  each. Approved requests fill CENTER 1 through position 10, then CENTER 2,
  then CENTER 3. Each numbered position credits one tenth of the center reward.
  The first approved request in an empty center establishes its beneficiary;
  subsequent requests fill its positions. After all three centers complete
  their ten positions, they reset together and their beneficiaries rotate.
  Apply `supabase/migrations/20261209210000_sequential_center_cascade.sql` to
  reorder active positions and enable sequential allocation.
- **Referrals:** Referral codes are validated in the database. Counts and
  member lists are available only to the referring signed-in member. A referral
  is active after email confirmation.
- **Leaderboard:** Public ranking is limited to email-confirmed members who
  explicitly opt in. It reveals only username, country, and confirmed referral
  count.
- **Support:** Authenticated members can exchange private messages and upload
  JPG, PNG, GIF, WebP, or PDF attachments up to 8 MB. To grant staff access,
  an administrator creates a one-time invitation in the admin panel. The
  invited person completes the regular sign-up and confirms the invited e-mail
  before the Edge Function grants `app_metadata.support_agent`. Never grant
  this claim through user-editable metadata or frontend code.
- **Entry review:** The administrator panel shows pending requests as cards
  with the member's name, e-mail, board, BEP-20 USDT receiving address, request
  time, and private proof link. Each plan request requires a valid BNB Smart
  Chain address. Only administrators can retrieve this information or
  accept/reject requests; decisions are recorded in the database. Apply the
  `20261209102000_plan_entry_usdt_addresses.sql` migration before using this
  panel.
- **Member directory:** The administrator panel includes a searchable,
  paginated directory of registered accounts, selected plans, each plan's most
  recently submitted BEP-20 wallet address, and voluntarily provided WhatsApp
  contacts. Wallet copying and WhatsApp links are available only in the
  administrator panel. Apply
  `supabase/migrations/20261209203400_admin_platform_member_directory.sql`
  before using the directory.
- **Proof submissions:** A proof upload and its pending review request are
  recorded together by a database function. The latest proof-only records
  without a matching request are backfilled to the admin review queue by the
  latest migration. Ambiguous RPC failures preserve the uploaded file, and a
  missing proof link no longer prevents other admin activity from loading.
- **Board access and placement:** Bronze is available to signed-in members.
  Approval of a member's entry unlocks only that member's next plan; the
  progression is Bronze → Silver → Gold → Platinum → Palladium. Each approved
  entry is assigned to the selected board's center or next numbered position.
  An entry appears across the three number queues of its selected plan only.
  Apply `supabase/migrations/20261208210000_atomic_plan_entry_requests.sql`
  after `supabase/migrations/20261208160000_member_board_unlocks_and_upload_reliability.sql`.
- **Languages:** The interface can be switched between English, French,
  Spanish, and Brazilian Portuguese; the selection is saved in the current
  browser. Brand names and example values stay in English. Signed-in screens
  have not been fully checked for untranslated text, and the translations have
  not had a professional review.
- **Account recovery and legal pages:** Members can request a password reset
  by e-mail. The registration links open the demo Terms of Use and Privacy
  Policy; these are not production legal documents and require operator and
  jurisdiction-specific review before launch.
- **Payment preparation:** Profile payment preferences store only selected
  method types and currencies—not Pix keys, wallet addresses, bank details, or
  provider credentials. A member's BEP-20 USDT receiving address is stored
  separately with the plan request for administrator review. Pix is available
  only when the profile country is Brazil. Payment intents and provider events
  are reserved for a future server-side integration; client-side transactions
  and payouts are not implemented.

The amounts and queue details on the levels page are illustrative only. Do
not use this demo to collect real payments or promise returns.

## Payment proof reminders (e-mail + in-app)

1. Apply `20261216060000_admin_unsubmitted_signups_and_proof_alerts.sql`.
2. Deploy the function and set its secrets:
   `supabase functions deploy send-payment-proof-reminders` and
   `supabase secrets set CRON_SECRET=... RESEND_API_KEY=... REMINDER_FROM_EMAIL="TrustGift <no-reply@your-domain>" SITE_URL=https://trustgift.shop`.
   Without `RESEND_API_KEY` the in-app notification is still created and the log shows `email_provider_not_configured`.
3. Automatic mode: enable `pg_cron` and `pg_net`, then run the `cron.schedule(...)` statement written in the header of the migration (replace `<PROJECT_REF>` and `<CRON_SECRET>`).
4. Admin: Entry Reviews & Proofs → "Payment proof reminders" (toggle, delays, maximum, manual sends).
