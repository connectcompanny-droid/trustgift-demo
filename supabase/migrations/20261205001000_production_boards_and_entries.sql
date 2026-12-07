-- 1. Converte registros antigos de demo para produção
update public.plan_activity_events
set event_type = 'entry_requested'
where event_type = 'demo_entry';

-- 2. Atualiza a constraint para o fluxo de produção (entry_requested)
alter table public.plan_activity_events
  drop constraint if exists plan_activity_entry_confirmation_state;

alter table public.plan_activity_events
  add constraint plan_activity_entry_confirmation_state check (
    (
      event_type = 'entry_requested'
      and (
        (entry_status = 'pending' and confirmed_at is null and confirmed_by is null)
        or (entry_status = 'confirmed' and confirmed_at is not null and confirmed_by is not null)
      )
    )
    or (
      event_type <> 'entry_requested'
      and entry_status is null
      and confirmed_at is null
      and confirmed_by is null
    )
  );

-- 3. Atualiza a policy de insert para membros autenticados
drop policy if exists "Members can record their own plan activity" on public.plan_activity_events;

create policy "Members can record their own plan activity"
  on public.plan_activity_events for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (
      (
        event_type = 'plan_selected'
        and attachment_path is null
        and attachment_name is null
        and attachment_mime is null
        and entry_status is null
        and confirmed_at is null
        and confirmed_by is null
      )
      or (
        event_type = 'entry_requested'
        and attachment_path is null
        and attachment_name is null
        and attachment_mime is null
        and entry_status = 'pending'
        and confirmed_at is null
        and confirmed_by is null
      )
      or (
        event_type = 'attachment_submitted'
        and attachment_path like (select auth.uid())::text || '/%'
        and entry_status is null
        and confirmed_at is null
        and confirmed_by is null
      )
    )
  );

-- 4. Cria as tabelas reais para persistir o estado das mesas, filas e histórico
create table if not exists public.plan_boards (
  plan_key text primary key,
  plan_name text not null,
  entry_amount numeric not null,
  center_reward numeric not null,
  center_user_id uuid references auth.users (id) on delete set null,
  center_username text,
  entries_this_cycle integer not null default 0,
  completed_cycles integer not null default 0,
  center_points numeric not null default 0,
  is_unlocked boolean not null default false,
  updated_at timestamptz not null default now()
);

insert into public.plan_boards (plan_key, plan_name, entry_amount, center_reward, is_unlocked)
values
  ('bronze', 'Bronze', 15, 150, true),
  ('silver', 'Prata', 60, 600, false),
  ('gold', 'Ouro', 240, 2400, false),
  ('platinum', 'Platinum', 960, 9600, false),
  ('palladium', 'Palladium', 3840, 38400, false)
on conflict (plan_key) do nothing;

create table if not exists public.board_entries (
  id uuid primary key default gen_random_uuid(),
  plan_key text not null references public.plan_boards (plan_key) on delete cascade,
  cycle_number integer not null,
  slot_number integer not null check (slot_number between 1 and 10),
  user_id uuid not null references auth.users (id) on delete cascade,
  username text not null,
  activity_id uuid unique references public.plan_activity_events (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (plan_key, cycle_number, slot_number)
);

create table if not exists public.board_events (
  id uuid primary key default gen_random_uuid(),
  plan_key text not null references public.plan_boards (plan_key) on delete cascade,
  event_kind text not null check (event_kind in ('entry', 'advance', 'complete')),
  cycle_number integer not null,
  entry_order integer,
  participant_username text,
  center_username text,
  next_center_username text,
  unlocked_board_name text,
  sent_points numeric,
  received_points numeric,
  created_at timestamptz not null default now()
);

alter table public.plan_boards enable row level security;
alter table public.board_entries enable row level security;
alter table public.board_events enable row level security;

drop policy if exists "Authenticated members can view boards" on public.plan_boards;
create policy "Authenticated members can view boards"
  on public.plan_boards for select to authenticated using (true);

drop policy if exists "Authenticated members can view board entries" on public.board_entries;
create policy "Authenticated members can view board entries"
  on public.board_entries for select to authenticated using (true);

drop policy if exists "Authenticated members can view board events" on public.board_events;
create policy "Authenticated members can view board events"
  on public.board_events for select to authenticated using (true);

-- 5. Função RPC para o front-end carregar o estado real das mesas
create or replace function public.get_boards_state()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_agg(
    jsonb_build_object(
      'plan_key', b.plan_key,
      'plan_name', b.plan_name,
      'entry_amount', b.entry_amount,
      'center_reward', b.center_reward,
      'center_username', coalesce(b.center_username, ''),
      'entries_this_cycle', b.entries_this_cycle,
      'completed_cycles', b.completed_cycles,
      'center_points', b.center_points,
      'is_unlocked', b.is_unlocked,
      'entries', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'slot_number', e.slot_number,
            'username', e.username,
            'created_at', e.created_at
          ) order by e.slot_number asc
        )
        from public.board_entries e
        where e.plan_key = b.plan_key
          and e.cycle_number = b.completed_cycles + 1
      ), '[]'::jsonb),
      'history', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'type', ev.event_kind,
            'cycle', ev.cycle_number,
            'order', ev.entry_order,
            'participant', ev.participant_username,
            'center', ev.center_username,
            'nextCenter', ev.next_center_username,
            'boardName', ev.unlocked_board_name,
            'sentPoints', ev.sent_points,
            'receivedPoints', ev.received_points,
            'timestamp', extract(epoch from ev.created_at) * 1000
          ) order by ev.created_at asc
        )
        from public.board_events ev
        where ev.plan_key = b.plan_key
      ), '[]'::jsonb)
    )
    order by b.entry_amount asc
  )
  from public.plan_boards b;
$$;

revoke all on function public.get_boards_state() from public, anon;
grant execute on function public.get_boards_state() to authenticated;

-- 6. Função de confirmação em produção (exige comprovante e atualiza a mesa real)
create or replace function public.confirm_plan_entry(p_activity_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := auth.uid();
  v_req record;
  v_board record;
  v_member_username text;
  v_next_slot integer;
  v_cycle integer;
  v_received numeric;
  v_next_plan_key text;
  v_next_plan_name text;
  v_first_slot_user_id uuid;
  v_first_slot_username text;
begin
  if administrator_id is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only the platform owner can accept plan entries';
  end if;

  select * into v_req
  from public.plan_activity_events
  where id = p_activity_id
    and event_type = 'entry_requested'
    and entry_status = 'pending'
  for update;

  if not found then
    return false;
  end if;

  if not exists (
    select 1
    from public.plan_activity_events as submitted_file
    where submitted_file.user_id = v_req.user_id
      and submitted_file.plan_key = v_req.plan_key
      and submitted_file.event_type = 'attachment_submitted'
  ) then
    return false;
  end if;

  select '@' || username into v_member_username
  from public.profiles
  where id = v_req.user_id;

  if v_member_username is null then
    v_member_username := '@member-' || left(v_req.user_id::text, 6);
  end if;

  select * into v_board
  from public.plan_boards
  where plan_key = v_req.plan_key
  for update;

  if not found or not v_board.is_unlocked then
    return false;
  end if;

  if v_board.center_user_id is null then
    update public.plan_boards
    set center_user_id = v_req.user_id,
        center_username = v_member_username,
        updated_at = now()
    where plan_key = v_board.plan_key;

    update public.plan_activity_events
    set entry_status = 'confirmed',
        confirmed_at = now(),
        confirmed_by = administrator_id
    where id = p_activity_id;

    return true;
  end if;

  v_cycle := v_board.completed_cycles + 1;
  v_next_slot := v_board.entries_this_cycle + 1;
  v_received := case when v_next_slot <= 4 then v_board.center_reward / 4.0 else 0 end;

  insert into public.board_entries (plan_key, cycle_number, slot_number, user_id, username, activity_id)
  values (v_board.plan_key, v_cycle, v_next_slot, v_req.user_id, v_member_username, p_activity_id);

  insert into public.board_events (
    plan_key, event_kind, cycle_number, entry_order, participant_username, center_username, sent_points, received_points
  ) values (
    v_board.plan_key, 'entry', v_cycle, v_next_slot, v_member_username, v_board.center_username, v_board.entry_amount, v_received
  );

  update public.plan_boards
  set entries_this_cycle = v_next_slot,
      center_points = center_points + v_received,
      updated_at = now()
  where plan_key = v_board.plan_key;

  if v_next_slot = 4 then
    v_next_plan_key := case v_board.plan_key
      when 'bronze' then 'silver'
      when 'silver' then 'gold'
      when 'gold' then 'platinum'
      when 'platinum' then 'palladium'
      else null
    end;

    if v_next_plan_key is not null then
      select plan_name into v_next_plan_name
      from public.plan_boards
      where plan_key = v_next_plan_key;

      update public.plan_boards
      set is_unlocked = true,
          center_user_id = coalesce(center_user_id, v_board.center_user_id),
          center_username = coalesce(center_username, v_board.center_username),
          updated_at = now()
      where plan_key = v_next_plan_key;

      insert into public.board_events (
        plan_key, event_kind, cycle_number, center_username, unlocked_board_name
      ) values (
        v_board.plan_key, 'advance', v_cycle, v_board.center_username, v_next_plan_name
      );
    end if;
  end if;

  if v_next_slot >= 10 then
    select user_id, username into v_first_slot_user_id, v_first_slot_username
    from public.board_entries
    where plan_key = v_board.plan_key
      and cycle_number = v_cycle
      and slot_number = 1;

    insert into public.board_events (
      plan_key, event_kind, cycle_number, center_username, next_center_username, received_points
    ) values (
      v_board.plan_key, 'complete', v_cycle, v_board.center_username, v_first_slot_username, v_board.center_points + v_received
    );

    update public.plan_boards
    set center_user_id = v_first_slot_user_id,
        center_username = v_first_slot_username,
        entries_this_cycle = 0,
        completed_cycles = completed_cycles + 1,
        center_points = 0,
        updated_at = now()
    where plan_key = v_board.plan_key;
  end if;

  update public.plan_activity_events
  set entry_status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = administrator_id
  where id = p_activity_id;

  return true;
end;
$$;

revoke all on function public.confirm_plan_entry(uuid) from public, anon;
grant execute on function public.confirm_plan_entry(uuid) to authenticated;

-- 7. Atualiza verificação de prontidão do schema
create or replace function public.member_workflows_ready()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    to_regclass('public.profile_contacts') is not null
    and to_regclass('public.support_threads') is not null
    and to_regclass('public.support_messages') is not null
    and to_regclass('public.member_payment_methods') is not null
    and to_regclass('public.payment_intents') is not null
    and to_regclass('public.plan_activity_events') is not null
    and to_regclass('public.plan_boards') is not null
    and to_regclass('public.board_entries') is not null
    and to_regclass('public.board_events') is not null
    and exists (
      select 1
      from storage.buckets as bucket
      where bucket.id = 'support-attachments' and bucket.public is false
    )
    and to_regprocedure('public.confirm_plan_entry(uuid)') is not null
    and to_regprocedure('public.get_boards_state()') is not null
    and to_regprocedure('public.my_referral_stats()') is not null
    and to_regprocedure('public.my_referrals()') is not null
    and to_regprocedure('public.public_leaderboard()') is not null;
$$;

revoke all on function public.member_workflows_ready() from public;
grant execute on function public.member_workflows_ready() to anon, authenticated;
alter table public.plan_activity_events
  drop constraint if exists plan_activity_attachment_details;

alter table public.plan_activity_events
  add constraint plan_activity_attachment_details check (
    (
      event_type = 'attachment_submitted'
      and attachment_path is not null
      and attachment_name is not null
      and attachment_mime is not null
    )
    or (
      event_type in ('plan_selected', 'entry_requested')
      and attachment_path is null
      and attachment_name is null
      and attachment_mime is null
    )
  );
  -- Atualiza os eventos antigos demo_entry para entry_requested (se existirem)
update public.plan_activity_events
set event_type = 'entry_requested'
where event_type = 'demo_entry';

-- Garante que event_type aceite os eventos usados no app.js
alter table public.plan_activity_events
  drop constraint if exists plan_activity_events_event_type_check;

alter table public.plan_activity_events
  add constraint plan_activity_events_event_type_check check (
    event_type in (
      'plan_selected',
      'entry_requested',
      'demo_entry',
      'attachment_submitted',
      'board_entry_confirmed'
    )
  );

-- Recria a constraint de detalhes de anexo aceitando entry_requested sem anexo
alter table public.plan_activity_events
  drop constraint if exists plan_activity_attachment_details;

alter table public.plan_activity_events
  add constraint plan_activity_attachment_details check (
    (
      event_type = 'attachment_submitted'
      and attachment_path is not null
      and attachment_name is not null
      and attachment_mime is not null
    )
    or (
      event_type in ('plan_selected', 'entry_requested', 'demo_entry')
      and attachment_path is null
      and attachment_name is null
      and attachment_mime is null
    )
  );

-- Recria a constraint de confirmação aceitando entry_requested pendente ou confirmado
alter table public.plan_activity_events
  drop constraint if exists plan_activity_entry_confirmation_state;

alter table public.plan_activity_events
  add constraint plan_activity_entry_confirmation_state check (
    (
      event_type in ('entry_requested', 'demo_entry')
      and (
        (entry_status = 'pending' and confirmed_at is null and confirmed_by is null)
        or (entry_status = 'confirmed' and confirmed_at is not null and confirmed_by is not null)
      )
    )
    or (
      event_type not in ('entry_requested', 'demo_entry')
      and entry_status is null
      and confirmed_at is null
      and confirmed_by is null
    )
  );