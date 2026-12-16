-- =====================================================================
-- SyncFlix database, part 11: Rewards (free virtual coins and XP, shop, check-in, missions, achievements,
-- leaderboard, transfers, referrals, mystery box). Nothing here has any real-world value.
-- Every balance change happens inside these functions, and every change is written to the ledger.
-- =====================================================================

-- ------------------------------------------------------------ settings (one row, edited by admins)
create table if not exists public.rewards_settings (
  id boolean primary key default true check (id),
  config jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);
alter table public.rewards_settings enable row level security;
revoke all on public.rewards_settings from anon, authenticated;
insert into public.rewards_settings (id, config) values (true, '{}'::jsonb) on conflict (id) do nothing;

create or replace function public._rw_defaults() returns jsonb language sql immutable as $$
  select $json${
    "enabled": true, "transfers_enabled": true, "mystery_enabled": true,
    "earn": {
      "daily_login":      {"enabled": true, "sfc": 5,  "xp": 5},
      "profile_complete": {"enabled": true, "sfc": 20, "xp": 20},
      "first_review":     {"enabled": true, "sfc": 10, "xp": 25},
      "review":           {"enabled": true, "sfc": 0,  "xp": 5, "max_per_day": 5},
      "weekly_bonus":     {"enabled": true, "sfc": 25, "xp": 20, "min_days": 5},
      "referral":         {"enabled": true, "sfc": 30, "xp": 20, "max_per_day": 10}
    },
    "streak_bonus": {"3": 5, "7": 20, "14": 40, "30": 100},
    "max_daily_sfc": 100,
    "levels": [0, 100, 250, 500, 850, 1300, 1900, 2700, 3700, 5000],
    "transfer": {"min": 1, "max": 100, "daily_limit": 200, "min_account_age_hours": 24, "per_hour": 10},
    "box": {"price": 50},
    "referral_window_days": 7
  }$json$::jsonb
$$;

create or replace function public._rw_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select public._rw_defaults() || coalesce((select config from public.rewards_settings where id), '{}'::jsonb)
$$;

create or replace function public._rw_level(p_xp bigint, p_levels jsonb) returns integer language sql immutable as $$
  select greatest(1, count(*)::int) from jsonb_array_elements_text(p_levels) t where t::bigint <= p_xp
$$;

-- ------------------------------------------------------------ wallets and ledger
create table if not exists public.user_wallets (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  sfc_balance bigint not null default 0 check (sfc_balance >= 0),
  total_sfc_earned bigint not null default 0 check (total_sfc_earned >= 0),
  total_sfc_spent bigint not null default 0 check (total_sfc_spent >= 0),
  total_xp bigint not null default 0 check (total_xp >= 0),
  current_level integer not null default 1 check (current_level >= 1),
  current_streak integer not null default 0,
  longest_streak integer not null default 0,
  last_checkin date,
  show_on_leaderboard boolean not null default true,
  referral_code text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.token_transactions (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind text not null,
  currency text not null check (currency in ('SFC', 'XP')),
  amount bigint not null check (amount <> 0), -- positive = credit, negative = debit
  balance_after bigint not null,
  reason text not null default '' check (char_length(reason) <= 300),
  ref_type text,
  ref_id text,
  dedupe_key text, -- the same one-time reward can only be paid once per person
  capped boolean not null default false, -- counts toward the daily earning limit
  admin_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index if not exists token_tx_dedupe_idx on public.token_transactions (user_id, dedupe_key, currency) where dedupe_key is not null;
create index if not exists token_tx_user_idx on public.token_transactions (user_id, id desc);
create index if not exists token_tx_kind_idx on public.token_transactions (kind, created_at);
create index if not exists token_tx_xp_idx on public.token_transactions (created_at) where currency = 'XP';

create table if not exists public.reward_audit (
  id bigint generated always as identity primary key,
  user_id uuid references public.profiles (id) on delete set null,
  kind text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists reward_audit_idx on public.reward_audit (id desc);

create or replace function public._rw_new_wallet() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.user_wallets (user_id, referral_code)
  values (new.id, upper(substr(md5(new.id::text || 'syncflix-ref'), 1, 8))) on conflict do nothing;
  return new;
end;
$$;
drop trigger if exists profiles_create_wallet on public.profiles;
create trigger profiles_create_wallet after insert on public.profiles for each row execute function public._rw_new_wallet();
insert into public.user_wallets (user_id, referral_code)
  select id, upper(substr(md5(id::text || 'syncflix-ref'), 1, 8)) from public.profiles on conflict do nothing;

-- ------------------------------------------------------------ core: the only two ways coins and XP change
create or replace function public._rw_grant(
  p_user uuid, p_sfc bigint, p_xp bigint, p_kind text, p_dedupe text, p_reason text,
  p_ref_type text default null, p_ref_id text default null, p_admin uuid default null, p_capped boolean default false
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  cfg jsonb := public._rw_cfg(); w public.user_wallets; v_sfc bigint := coalesce(p_sfc, 0); v_xp bigint := coalesce(p_xp, 0);
  used bigint; v_lvl integer; v_bal bigint;
begin
  if p_admin is null and not coalesce((cfg ->> 'enabled')::boolean, true) then return jsonb_build_object('granted', false, 'reason', 'disabled'); end if;
  if v_sfc < 0 or v_xp < 0 then raise exception 'Invalid amount'; end if;
  insert into public.user_wallets (user_id, referral_code) values (p_user, upper(substr(md5(p_user::text || 'syncflix-ref'), 1, 8))) on conflict do nothing;
  select * into w from public.user_wallets where user_id = p_user for update; -- one claim at a time per person
  if p_dedupe is not null and exists (select 1 from public.token_transactions where user_id = p_user and dedupe_key = p_dedupe) then
    return jsonb_build_object('granted', false, 'reason', 'already_claimed');
  end if;
  if p_capped and v_sfc > 0 then
    select coalesce(sum(amount), 0) into used from public.token_transactions
      where user_id = p_user and currency = 'SFC' and capped and created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
    v_sfc := least(v_sfc, greatest(0, coalesce((cfg ->> 'max_daily_sfc')::bigint, 100) - used));
  end if;
  if v_sfc = 0 and v_xp = 0 then return jsonb_build_object('granted', false, 'reason', 'daily_limit'); end if;

  v_lvl := public._rw_level(w.total_xp + v_xp, cfg -> 'levels');
  update public.user_wallets set
    sfc_balance = sfc_balance + v_sfc, total_sfc_earned = total_sfc_earned + v_sfc,
    total_xp = total_xp + v_xp, current_level = greatest(current_level, v_lvl), updated_at = now()
  where user_id = p_user returning sfc_balance into v_bal;
  if v_sfc > 0 then
    insert into public.token_transactions (user_id, kind, currency, amount, balance_after, reason, ref_type, ref_id, dedupe_key, capped, admin_id)
    values (p_user, p_kind, 'SFC', v_sfc, v_bal, left(coalesce(p_reason, ''), 300), p_ref_type, p_ref_id, p_dedupe, p_capped, p_admin);
  end if;
  if v_xp > 0 then
    insert into public.token_transactions (user_id, kind, currency, amount, balance_after, reason, ref_type, ref_id, dedupe_key, capped, admin_id)
    values (p_user, p_kind, 'XP', v_xp, w.total_xp + v_xp, left(coalesce(p_reason, ''), 300), p_ref_type, p_ref_id, p_dedupe, false, p_admin);
  end if;
  return jsonb_build_object('granted', true, 'sfc', v_sfc, 'xp', v_xp, 'balance', v_bal, 'level', greatest(w.current_level, v_lvl), 'leveled_up', v_lvl > w.current_level);
end;
$$;

create or replace function public._rw_spend(p_user uuid, p_amount bigint, p_kind text, p_reason text, p_ref_type text default null, p_ref_id text default null, p_admin uuid default null)
returns bigint language plpgsql security definer set search_path = public as $$
declare w public.user_wallets; v_bal bigint;
begin
  if p_amount is null or p_amount <= 0 then raise exception 'Invalid amount'; end if;
  select * into w from public.user_wallets where user_id = p_user for update;
  if not found then raise exception 'No wallet'; end if;
  if w.sfc_balance < p_amount then raise exception 'Not enough coins'; end if;
  update public.user_wallets set sfc_balance = sfc_balance - p_amount, total_sfc_spent = total_sfc_spent + p_amount, updated_at = now()
    where user_id = p_user returning sfc_balance into v_bal;
  insert into public.token_transactions (user_id, kind, currency, amount, balance_after, reason, ref_type, ref_id, admin_id)
  values (p_user, p_kind, 'SFC', -p_amount, v_bal, left(coalesce(p_reason, ''), 300), p_ref_type, p_ref_id, p_admin);
  return v_bal;
end;
$$;

-- ------------------------------------------------------------ catalogue tables
create table if not exists public.reward_items (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9_]{3,40}$'),
  name text not null check (char_length(name) between 3 and 40),
  description text not null default '' check (char_length(description) <= 200),
  category text not null check (category in ('badge', 'frame', 'username_color', 'label', 'watchlist_theme', 'collection_cover')),
  price integer not null check (price between 0 and 100000),
  accent text check (accent is null or accent ~ '^#[0-9A-Fa-f]{6}$'), -- the colour shown on badges, frames and names
  is_active boolean not null default true,
  is_unique boolean not null default true, -- one per person; false = can be bought again
  created_at timestamptz not null default now()
);

create table if not exists public.user_inventory (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  item_id uuid not null references public.reward_items (id) on delete cascade,
  quantity integer not null default 1 check (quantity >= 1),
  is_equipped boolean not null default false,
  purchased_at timestamptz not null default now(),
  unique (user_id, item_id)
);
create index if not exists user_inventory_user_idx on public.user_inventory (user_id);

create table if not exists public.reward_missions (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9_]{3,40}$'),
  title text not null check (char_length(title) between 3 and 60),
  description text not null default '' check (char_length(description) <= 200),
  metric text not null check (metric in ('checkin', 'review_vote', 'room_join')),
  target integer not null default 1 check (target between 1 and 50),
  reward_sfc integer not null default 5 check (reward_sfc between 0 and 10000),
  reward_xp integer not null default 0 check (reward_xp between 0 and 10000),
  is_active boolean not null default true,
  sort integer not null default 0
);

create table if not exists public.reward_achievements (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9_]{3,40}$'),
  name text not null check (char_length(name) between 3 and 40),
  description text not null default '' check (char_length(description) <= 200),
  icon text not null default '*' check (char_length(icon) between 1 and 8),
  metric text not null check (metric in ('profile', 'reviews', 'streak', 'level', 'rooms', 'checkins')),
  required integer not null check (required between 1 and 100000),
  reward_sfc integer not null default 0 check (reward_sfc between 0 and 100000),
  reward_xp integer not null default 0 check (reward_xp between 0 and 100000),
  is_active boolean not null default true,
  sort integer not null default 0
);

create table if not exists public.user_achievements (
  user_id uuid not null references public.profiles (id) on delete cascade,
  achievement_id uuid not null references public.reward_achievements (id) on delete cascade,
  unlocked_at timestamptz not null default now(),
  primary key (user_id, achievement_id)
);

create table if not exists public.daily_checkins (
  user_id uuid not null references public.profiles (id) on delete cascade,
  checkin_date date not null,
  reward_amount integer not null,
  streak_count integer not null,
  primary key (user_id, checkin_date)
);

create table if not exists public.token_transfers (
  id bigint generated always as identity primary key,
  sender_id uuid not null references public.profiles (id) on delete cascade,
  recipient_id uuid not null references public.profiles (id) on delete cascade,
  amount bigint not null check (amount > 0),
  created_at timestamptz not null default now(),
  check (sender_id <> recipient_id)
);
create index if not exists token_transfers_sender_idx on public.token_transfers (sender_id, created_at desc);

create table if not exists public.referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references public.profiles (id) on delete cascade,
  referred_id uuid not null unique references public.profiles (id) on delete cascade, -- a person can only be referred once
  code text not null,
  status text not null default 'pending' check (status in ('pending', 'paid')),
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  check (referrer_id <> referred_id)
);
create index if not exists referrals_referrer_idx on public.referrals (referrer_id);

create table if not exists public.mystery_rewards (
  id bigint generated always as identity primary key,
  slug text not null unique check (slug ~ '^[a-z0-9_]{3,40}$'),
  label text not null check (char_length(label) between 3 and 60),
  kind text not null check (kind in ('sfc', 'item')),
  sfc_amount integer not null default 0 check (sfc_amount between 0 and 100000), -- the prize, or the coins given instead of an item already owned
  item_id uuid references public.reward_items (id) on delete cascade,
  weight integer not null check (weight between 1 and 100000),
  is_active boolean not null default true,
  check (kind = 'sfc' or item_id is not null)
);

create table if not exists public.mystery_openings (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  reward_id bigint references public.mystery_rewards (id) on delete set null,
  label text not null,
  price integer not null,
  sfc_won integer not null default 0,
  item_id uuid references public.reward_items (id) on delete set null,
  was_duplicate boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists mystery_openings_user_idx on public.mystery_openings (user_id, id desc);

-- ------------------------------------------------------------ privacy: people read only their own rows, nobody writes directly
alter table public.user_wallets enable row level security;
alter table public.token_transactions enable row level security;
alter table public.reward_audit enable row level security;
alter table public.reward_items enable row level security;
alter table public.user_inventory enable row level security;
alter table public.reward_missions enable row level security;
alter table public.reward_achievements enable row level security;
alter table public.user_achievements enable row level security;
alter table public.daily_checkins enable row level security;
alter table public.token_transfers enable row level security;
alter table public.referrals enable row level security;
alter table public.mystery_rewards enable row level security;
alter table public.mystery_openings enable row level security;

revoke all on public.user_wallets, public.token_transactions, public.reward_audit, public.reward_items, public.user_inventory,
  public.reward_missions, public.reward_achievements, public.user_achievements, public.daily_checkins, public.token_transfers,
  public.referrals, public.mystery_rewards, public.mystery_openings from anon, authenticated;
grant select on public.user_wallets, public.user_inventory, public.user_achievements,
  public.daily_checkins, public.token_transfers, public.referrals, public.mystery_openings to authenticated;
-- the ledger: members see their own rows, but not internal columns (dedupe keys, which admin acted)
grant select (id, user_id, kind, currency, amount, balance_after, reason, ref_type, created_at) on public.token_transactions to authenticated;

drop policy if exists "Own wallet" on public.user_wallets;
create policy "Own wallet" on public.user_wallets for select to authenticated using (user_id = auth.uid());
drop policy if exists "Own ledger" on public.token_transactions;
create policy "Own ledger" on public.token_transactions for select to authenticated using (user_id = auth.uid());
drop policy if exists "Own inventory" on public.user_inventory;
create policy "Own inventory" on public.user_inventory for select to authenticated using (user_id = auth.uid());
drop policy if exists "Own achievements" on public.user_achievements;
create policy "Own achievements" on public.user_achievements for select to authenticated using (user_id = auth.uid());
drop policy if exists "Own check-ins" on public.daily_checkins;
create policy "Own check-ins" on public.daily_checkins for select to authenticated using (user_id = auth.uid());
drop policy if exists "Own transfers" on public.token_transfers;
create policy "Own transfers" on public.token_transfers for select to authenticated using (sender_id = auth.uid() or recipient_id = auth.uid());
drop policy if exists "Own referrals" on public.referrals;
create policy "Own referrals" on public.referrals for select to authenticated using (referrer_id = auth.uid() or referred_id = auth.uid());
drop policy if exists "Own box openings" on public.mystery_openings;
create policy "Own box openings" on public.mystery_openings for select to authenticated using (user_id = auth.uid());

-- ------------------------------------------------------------ progress metrics (always counted from real activity)
create or replace function public._rw_metric(p_user uuid, p_metric text) returns bigint language plpgsql stable security definer set search_path = public as $$
begin
  return case p_metric
    when 'profile' then (select case when avatar_color <> '#7C3AED' then 1 else 0 end from public.profiles where id = p_user)
    when 'reviews' then (select count(*) from public.review_votes where user_id = p_user)
    when 'streak' then (select longest_streak from public.user_wallets where user_id = p_user)
    when 'level' then (select current_level from public.user_wallets where user_id = p_user)
    when 'rooms' then (select count(*) from public.room_members where user_id = p_user)
    when 'checkins' then (select count(*) from public.daily_checkins where user_id = p_user)
    else 0 end;
end;
$$;

-- ------------------------------------------------------------ earning
create or replace function public.rewards_checkin() returns jsonb language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid(); cfg jsonb := public._rw_cfg(); e jsonb := public._rw_cfg() #> '{earn,daily_login}';
  today date := (now() at time zone 'utc')::date; w public.user_wallets; v_streak integer; v_bonus bigint; v_base bigint; g jsonb;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not coalesce((cfg ->> 'enabled')::boolean, true) then raise exception 'Rewards are switched off right now'; end if;
  if not coalesce((e ->> 'enabled')::boolean, true) then raise exception 'Daily check-in is switched off right now'; end if;
  insert into public.user_wallets (user_id, referral_code) values (uid, upper(substr(md5(uid::text || 'syncflix-ref'), 1, 8))) on conflict do nothing;
  select * into w from public.user_wallets where user_id = uid for update;
  if w.last_checkin = today then
    return jsonb_build_object('claimed', false, 'streak', w.current_streak, 'message', 'You already claimed today. Come back tomorrow.');
  end if;
  v_streak := case when w.last_checkin = today - 1 then w.current_streak + 1 else 1 end;
  v_base := coalesce((e ->> 'sfc')::bigint, 0);
  v_bonus := coalesce((cfg -> 'streak_bonus' ->> v_streak::text)::bigint, 0);
  insert into public.daily_checkins (user_id, checkin_date, reward_amount, streak_count) values (uid, today, v_base + v_bonus, v_streak);
  update public.user_wallets set last_checkin = today, current_streak = v_streak, longest_streak = greatest(longest_streak, v_streak) where user_id = uid;
  g := public._rw_grant(uid, v_base, coalesce((e ->> 'xp')::bigint, 0), 'daily_login', 'checkin:' || today, 'Daily check-in, day ' || v_streak, 'checkin', today::text, null, true);
  if v_bonus > 0 then
    perform public._rw_grant(uid, v_bonus, 0, 'streak_bonus', 'streak:' || today, 'Streak bonus, day ' || v_streak, 'checkin', today::text, null, false);
  end if;
  return jsonb_build_object('claimed', true, 'streak', v_streak, 'sfc', coalesce((g ->> 'sfc')::bigint, 0) + v_bonus, 'bonus', v_bonus,
    'xp', coalesce((g ->> 'xp')::bigint, 0), 'leveled_up', coalesce((g ->> 'leveled_up')::boolean, false), 'level', g -> 'level');
end;
$$;

create or replace function public.rewards_claim_weekly() returns jsonb language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid(); cfg jsonb := public._rw_cfg(); e jsonb := public._rw_cfg() #> '{earn,weekly_bonus}';
  today date := (now() at time zone 'utc')::date; wk_start date := date_trunc('week', now() at time zone 'utc')::date; days integer; g jsonb;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not coalesce((cfg ->> 'enabled')::boolean, true) or not coalesce((e ->> 'enabled')::boolean, true) then raise exception 'The weekly bonus is switched off right now'; end if;
  select count(*) into days from public.daily_checkins where user_id = uid and checkin_date between wk_start and today;
  if days < coalesce((e ->> 'min_days')::int, 5) then raise exception 'Check in on at least % days this week to claim the weekly bonus (you have %)', coalesce((e ->> 'min_days')::int, 5), days; end if;
  g := public._rw_grant(uid, coalesce((e ->> 'sfc')::bigint, 0), coalesce((e ->> 'xp')::bigint, 0), 'weekly_bonus', 'weekly:' || to_char(today, 'IYYY-IW'), 'Weekly activity bonus', 'week', to_char(today, 'IYYY-IW'), null, true);
  if not coalesce((g ->> 'granted')::boolean, false) then raise exception 'You already claimed this week''s bonus'; end if;
  return g;
end;
$$;

-- Runs when the dashboard opens: pays the one-time profile reward and unlocks achievements that are really earned.
create or replace function public._rw_sync(p_user uuid) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  cfg jsonb := public._rw_cfg(); e jsonb := public._rw_cfg() #> '{earn,profile_complete}'; a public.reward_achievements; unlocked jsonb := '[]'::jsonb; g jsonb; leveled boolean := false;
begin
  if not coalesce((cfg ->> 'enabled')::boolean, true) then return jsonb_build_object('unlocked', unlocked, 'leveled_up', false); end if;
  if coalesce((e ->> 'enabled')::boolean, true) and public._rw_metric(p_user, 'profile') >= 1 then
    g := public._rw_grant(p_user, coalesce((e ->> 'sfc')::bigint, 0), coalesce((e ->> 'xp')::bigint, 0), 'profile_complete', 'profile_complete', 'Profile completed', 'profile', null, null, false);
    leveled := leveled or coalesce((g ->> 'leveled_up')::boolean, false);
  end if;
  for a in select * from public.reward_achievements where is_active order by sort, name loop
    if public._rw_metric(p_user, a.metric) >= a.required
       and not exists (select 1 from public.user_achievements where user_id = p_user and achievement_id = a.id) then
      insert into public.user_achievements (user_id, achievement_id) values (p_user, a.id) on conflict do nothing;
      if found then
        g := public._rw_grant(p_user, a.reward_sfc, a.reward_xp, 'achievement', 'achievement:' || a.id, 'Achievement: ' || a.name, 'achievement', a.id::text, null, false);
        leveled := leveled or coalesce((g ->> 'leveled_up')::boolean, false);
        unlocked := unlocked || jsonb_build_array(jsonb_build_object('name', a.name, 'icon', a.icon, 'sfc', a.reward_sfc, 'xp', a.reward_xp));
      end if;
    end if;
  end loop;
  return jsonb_build_object('unlocked', unlocked, 'leveled_up', leveled);
end;
$$;

-- A new rating pays the first-review reward once, a little XP per different title (with a daily limit), and qualifies referrals.
create or replace function public._rw_on_review() returns trigger language plpgsql security definer set search_path = public as $$
declare cfg jsonb := public._rw_cfg(); f jsonb := public._rw_cfg() #> '{earn,first_review}'; r jsonb := public._rw_cfg() #> '{earn,review}'; rf jsonb := public._rw_cfg() #> '{earn,referral}';
        ref public.referrals; today_count integer; paid_today integer;
begin
  if not coalesce((cfg ->> 'enabled')::boolean, true) then return new; end if;
  if coalesce((f ->> 'enabled')::boolean, true) then
    perform public._rw_grant(new.user_id, coalesce((f ->> 'sfc')::bigint, 0), coalesce((f ->> 'xp')::bigint, 0), 'first_review', 'first_review', 'First review', 'review', new.content_id::text);
  end if;
  if coalesce((r ->> 'enabled')::boolean, true) then
    select count(*) into today_count from public.token_transactions
      where user_id = new.user_id and kind = 'review' and currency = 'XP' and created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
    if today_count < coalesce((r ->> 'max_per_day')::int, 5) then
      perform public._rw_grant(new.user_id, coalesce((r ->> 'sfc')::bigint, 0), coalesce((r ->> 'xp')::bigint, 0), 'review', 'review:' || new.content_id, 'Rated a title', 'review', new.content_id::text);
    end if;
  end if;
  -- qualifying action for a referral: the referred person's first rating
  select * into ref from public.referrals where referred_id = new.user_id and status = 'pending' for update;
  if found and coalesce((rf ->> 'enabled')::boolean, true) then
    select count(*) into paid_today from public.token_transactions
      where user_id = ref.referrer_id and kind = 'referral' and currency = 'SFC' and created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
    if paid_today < coalesce((rf ->> 'max_per_day')::int, 10) then
      perform public._rw_grant(ref.referrer_id, coalesce((rf ->> 'sfc')::bigint, 0), coalesce((rf ->> 'xp')::bigint, 0), 'referral', 'referral:' || new.user_id, 'Friend joined and rated a title', 'referral', new.user_id::text);
      update public.referrals set status = 'paid', paid_at = now() where id = ref.id;
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists review_votes_rewards on public.review_votes;
create trigger review_votes_rewards after insert on public.review_votes for each row execute function public._rw_on_review();

-- ------------------------------------------------------------ missions
create or replace function public.rewards_missions() returns table (
  id uuid, title text, description text, reward_sfc integer, reward_xp integer, target integer, progress integer, completed boolean, claimed boolean, resets_at timestamptz
) language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); today date := (now() at time zone 'utc')::date; day_start timestamptz := (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
begin
  if uid is null then raise exception 'Not signed in'; end if;
  return query
    select m.id, m.title, m.description, m.reward_sfc, m.reward_xp, m.target,
      least(m.target, (case m.metric
        when 'checkin' then (select count(*) from public.daily_checkins c where c.user_id = uid and c.checkin_date = today)
        when 'review_vote' then (select count(*) from public.review_votes v where v.user_id = uid and v.created_at >= day_start)
        else (select count(*) from public.room_members rm where rm.user_id = uid and rm.joined_at >= day_start) end)::int) as progress,
      false, false, day_start + interval '1 day'
    from public.reward_missions m where m.is_active order by m.sort, m.title;
end;
$$;

-- (separate wrapper so "completed" and "claimed" are computed from the same numbers)
create or replace function public.rewards_missions_today() returns table (
  id uuid, title text, description text, reward_sfc integer, reward_xp integer, target integer, progress integer, completed boolean, claimed boolean, resets_at timestamptz
) language sql security definer set search_path = public as $$
  select m.id, m.title, m.description, m.reward_sfc, m.reward_xp, m.target, m.progress, m.progress >= m.target,
    exists (select 1 from public.token_transactions t where t.user_id = auth.uid() and t.dedupe_key = 'mission:' || m.id || ':' || (now() at time zone 'utc')::date),
    m.resets_at
  from public.rewards_missions() m
$$;

create or replace function public.rewards_claim_mission(p_mission uuid) returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); cfg jsonb := public._rw_cfg(); m public.reward_missions; p record; g jsonb; today date := (now() at time zone 'utc')::date;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not coalesce((cfg ->> 'enabled')::boolean, true) then raise exception 'Rewards are switched off right now'; end if;
  select * into m from public.reward_missions where id = p_mission and is_active;
  if not found then raise exception 'Mission not found'; end if;
  select * into p from public.rewards_missions() x where x.id = p_mission;
  if p.progress < m.target then raise exception 'This mission is not finished yet'; end if;
  g := public._rw_grant(uid, m.reward_sfc, m.reward_xp, 'mission', 'mission:' || m.id || ':' || today, 'Mission: ' || m.title, 'mission', m.id::text, null, true);
  if not coalesce((g ->> 'granted')::boolean, false) then
    raise exception '%', case g ->> 'reason' when 'already_claimed' then 'You already claimed this mission today' when 'daily_limit' then 'You reached today''s coin limit. Come back tomorrow.' else 'Could not claim this mission' end;
  end if;
  return g;
end;
$$;

-- ------------------------------------------------------------ shop and inventory
create or replace function public.rewards_items() returns table (
  id uuid, slug text, name text, description text, category text, price integer, accent text, is_unique boolean, owned_quantity integer, is_equipped boolean
) language sql stable security definer set search_path = public as $$
  select i.id, i.slug, i.name, i.description, i.category, i.price, i.accent, i.is_unique, coalesce(inv.quantity, 0), coalesce(inv.is_equipped, false)
  from public.reward_items i left join public.user_inventory inv on inv.item_id = i.id and inv.user_id = auth.uid()
  where auth.uid() is not null and (i.is_active or inv.id is not null) order by i.price, i.name
$$;

create or replace function public.rewards_buy(p_item uuid) returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); cfg jsonb := public._rw_cfg(); i public.reward_items; owned integer; v_bal bigint;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not coalesce((cfg ->> 'enabled')::boolean, true) then raise exception 'Rewards are switched off right now'; end if;
  if not public.hit_rate_limit('shop:' || uid, 30, 60) then raise exception 'Too many purchases. Wait a minute.'; end if;
  perform 1 from public.user_wallets where user_id = uid for update; -- serialises this person's purchases
  select * into i from public.reward_items where id = p_item and is_active;
  if not found then raise exception 'This item is not available'; end if;
  select quantity into owned from public.user_inventory where user_id = uid and item_id = i.id;
  if owned is not null and i.is_unique then raise exception 'You already own this item'; end if;
  v_bal := public._rw_spend_or_free(uid, i.price, 'shop_purchase', 'Bought ' || i.name, 'item', i.id::text);
  insert into public.user_inventory (user_id, item_id) values (uid, i.id)
    on conflict (user_id, item_id) do update set quantity = public.user_inventory.quantity + 1;
  return jsonb_build_object('ok', true, 'balance', v_bal, 'item', i.name);
end;
$$;
-- price 0 items are allowed; _rw_spend rejects 0, so free items bypass it:
create or replace function public._rw_spend_or_free(p_user uuid, p_amount bigint, p_kind text, p_reason text, p_ref_type text, p_ref_id text) returns bigint language plpgsql security definer set search_path = public as $$
begin
  if p_amount = 0 then return (select sfc_balance from public.user_wallets where user_id = p_user); end if;
  return public._rw_spend(p_user, p_amount, p_kind, p_reason, p_ref_type, p_ref_id);
end;
$$;

create or replace function public.rewards_equip(p_item uuid, p_equip boolean) returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); cat text;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  select i.category into cat from public.user_inventory inv join public.reward_items i on i.id = inv.item_id where inv.user_id = uid and inv.item_id = p_item;
  if cat is null then raise exception 'You do not own this item'; end if;
  if p_equip then
    update public.user_inventory inv set is_equipped = false from public.reward_items i
      where inv.item_id = i.id and inv.user_id = uid and i.category = cat and inv.item_id <> p_item; -- one per category
  end if;
  update public.user_inventory set is_equipped = coalesce(p_equip, false) where user_id = uid and item_id = p_item;
end;
$$;

-- What is shown next to a person's name (only what they chose to equip).
create or replace function public._rw_equipped(p_user uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(i.category, jsonb_build_object('id', i.id, 'name', i.name, 'accent', i.accent)), '{}'::jsonb)
  from public.user_inventory inv join public.reward_items i on i.id = inv.item_id where inv.user_id = p_user and inv.is_equipped
$$;

create or replace function public.rewards_profile(p_username text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare p public.profiles; w public.user_wallets;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  select * into p from public.profiles where username = lower(p_username);
  if not found then return null; end if;
  select * into w from public.user_wallets where user_id = p.id;
  return jsonb_build_object('username', p.username, 'level', coalesce(w.current_level, 1), 'equipped', public._rw_equipped(p.id));
end;
$$;

-- ------------------------------------------------------------ summary for the dashboard
create or replace function public.rewards_summary() returns jsonb language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid(); cfg jsonb := public._rw_cfg(); w public.user_wallets; sync jsonb; lv jsonb := public._rw_cfg() -> 'levels';
  today date := (now() at time zone 'utc')::date; wk_start date := date_trunc('week', now() at time zone 'utc')::date;
  v_next bigint; v_cur bigint; used bigint; days integer;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  insert into public.user_wallets (user_id, referral_code) values (uid, upper(substr(md5(uid::text || 'syncflix-ref'), 1, 8))) on conflict do nothing;
  sync := public._rw_sync(uid);
  select * into w from public.user_wallets where user_id = uid;
  select (t)::bigint into v_cur from jsonb_array_elements_text(lv) t where t::bigint <= w.total_xp order by t::bigint desc limit 1;
  select (t)::bigint into v_next from jsonb_array_elements_text(lv) t where t::bigint > w.total_xp order by t::bigint limit 1;
  select coalesce(sum(amount), 0) into used from public.token_transactions
    where user_id = uid and currency = 'SFC' and capped and created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
  select count(*) into days from public.daily_checkins where user_id = uid and checkin_date between wk_start and today;
  return jsonb_build_object(
    'enabled', coalesce((cfg ->> 'enabled')::boolean, true), 'transfers_enabled', coalesce((cfg ->> 'transfers_enabled')::boolean, true),
    'mystery_enabled', coalesce((cfg ->> 'mystery_enabled')::boolean, true), 'box_price', cfg #> '{box,price}',
    'balance', w.sfc_balance, 'total_earned', w.total_sfc_earned, 'total_spent', w.total_sfc_spent,
    'xp', w.total_xp, 'level', w.current_level, 'level_xp', coalesce(v_cur, 0), 'next_level_xp', v_next,
    'streak', case when w.last_checkin >= today - 1 then w.current_streak else 0 end, 'longest_streak', w.longest_streak,
    'checked_in_today', w.last_checkin = today,
    'week_checkins', days, 'weekly_min_days', cfg #> '{earn,weekly_bonus,min_days}', 'weekly_reward', cfg #> '{earn,weekly_bonus,sfc}',
    'weekly_claimed', exists (select 1 from public.token_transactions where user_id = uid and dedupe_key = 'weekly:' || to_char(today, 'IYYY-IW')),
    'daily_reward', cfg #> '{earn,daily_login,sfc}', 'streak_bonus', cfg -> 'streak_bonus',
    'cap', cfg -> 'max_daily_sfc', 'cap_used_today', used, 'earn', cfg -> 'earn',
    'show_on_leaderboard', w.show_on_leaderboard, 'referral_code', w.referral_code, 'levels', lv,
    'equipped', public._rw_equipped(uid), 'transfer', cfg -> 'transfer',
    'new_achievements', sync -> 'unlocked', 'leveled_up', sync -> 'leveled_up');
end;
$$;

create or replace function public.rewards_set_visibility(p_show boolean) returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  update public.user_wallets set show_on_leaderboard = coalesce(p_show, true) where user_id = auth.uid();
end;
$$;

-- ------------------------------------------------------------ achievements
create or replace function public.rewards_achievements() returns table (
  id uuid, name text, description text, icon text, required integer, progress bigint, reward_sfc integer, reward_xp integer, unlocked_at timestamptz
) language sql security definer set search_path = public as $$
  select a.id, a.name, a.description, a.icon, a.required, least(public._rw_metric(auth.uid(), a.metric), a.required), a.reward_sfc, a.reward_xp, ua.unlocked_at
  from public.reward_achievements a left join public.user_achievements ua on ua.achievement_id = a.id and ua.user_id = auth.uid()
  where auth.uid() is not null and (a.is_active or ua.user_id is not null) order by a.sort, a.name
$$;

-- ------------------------------------------------------------ leaderboard (people who opted out are never listed)
create or replace function public.rewards_leaderboard(p_board text, p_period text, p_limit integer default 25)
returns table (pos bigint, username text, avatar_color text, level integer, score bigint, is_me boolean, name_color text, badge text)
language plpgsql stable security definer set search_path = public as $$
declare since timestamptz; lim integer := least(greatest(coalesce(p_limit, 25), 1), 100);
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if p_board not in ('xp', 'reviewers', 'level') then raise exception 'Unknown leaderboard'; end if;
  if p_period not in ('week', 'month', 'all') then raise exception 'Unknown period'; end if;
  since := case p_period when 'week' then date_trunc('week', now() at time zone 'utc') at time zone 'utc'
                         when 'month' then date_trunc('month', now() at time zone 'utc') at time zone 'utc' else null end;
  return query
    with xp_p as (
      select t.user_id, sum(t.amount)::bigint as s from public.token_transactions t
      where p_board = 'xp' and since is not null and t.currency = 'XP' and t.amount > 0 and t.created_at >= since group by t.user_id),
    rev_p as (
      select v.user_id, count(*)::bigint as s from public.review_votes v
      where p_board = 'reviewers' and (since is null or v.created_at >= since) group by v.user_id),
    base as (
      select w.user_id, w.current_level as lvl,
        case p_board when 'xp' then case when since is null then w.total_xp else coalesce(x.s, 0) end
                     when 'reviewers' then coalesce(r.s, 0) else w.current_level::bigint end as sc,
        case when p_board = 'level' then w.total_xp else 0 end as tie
      from public.user_wallets w left join xp_p x on x.user_id = w.user_id left join rev_p r on r.user_id = w.user_id
      where w.show_on_leaderboard),
    ranked as (select b.*, rank() over (order by b.sc desc, b.tie desc) as rk from base b where b.sc > 0)
    select r.rk, p.username, p.avatar_color, r.lvl, r.sc, r.user_id = auth.uid(),
      (select i.accent from public.user_inventory inv join public.reward_items i on i.id = inv.item_id where inv.user_id = r.user_id and inv.is_equipped and i.category = 'username_color' limit 1),
      (select i.name from public.user_inventory inv join public.reward_items i on i.id = inv.item_id where inv.user_id = r.user_id and inv.is_equipped and i.category = 'badge' limit 1)
    from ranked r join public.profiles p on p.id = r.user_id
    where r.rk <= lim or r.user_id = auth.uid() order by r.rk, p.username;
end;
$$;

-- ------------------------------------------------------------ gifts between members
create or replace function public.rewards_transfer(p_username text, p_amount integer) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid(); cfg jsonb := public._rw_cfg(); t jsonb := public._rw_cfg() -> 'transfer'; rcpt public.profiles; me public.profiles;
  sent_today bigint; a bigint := p_amount; first_id uuid; second_id uuid; sb bigint; rb bigint;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not coalesce((cfg ->> 'enabled')::boolean, true) or not coalesce((cfg ->> 'transfers_enabled')::boolean, true) then
    return jsonb_build_object('ok', false, 'error', 'Sending coins is switched off right now');
  end if;
  if a is null or a < coalesce((t ->> 'min')::int, 1) or a > coalesce((t ->> 'max')::int, 100) then
    return jsonb_build_object('ok', false, 'error', format('You can send between %s and %s coins at a time', coalesce(t ->> 'min', '1'), coalesce(t ->> 'max', '100')));
  end if;
  if not public.hit_rate_limit('transfer:' || uid, coalesce((t ->> 'per_hour')::int, 10), 3600) then
    insert into public.reward_audit (user_id, kind, detail) values (uid, 'transfer_rate_limited', jsonb_build_object('amount', a, 'to', p_username));
    return jsonb_build_object('ok', false, 'error', 'You are sending too fast. Try again later.');
  end if;
  select * into me from public.profiles where id = uid;
  if me.created_at > now() - make_interval(hours => coalesce((t ->> 'min_account_age_hours')::int, 24)) then
    insert into public.reward_audit (user_id, kind, detail) values (uid, 'transfer_new_account', jsonb_build_object('amount', a, 'to', p_username));
    return jsonb_build_object('ok', false, 'error', 'New accounts can send coins after a short waiting time');
  end if;
  select * into rcpt from public.profiles where username = lower(trim(coalesce(p_username, '')));
  if not found then return jsonb_build_object('ok', false, 'error', 'No member has that username'); end if;
  if rcpt.id = uid then return jsonb_build_object('ok', false, 'error', 'You cannot send coins to yourself'); end if;
  select coalesce(sum(amount), 0) into sent_today from public.token_transfers where sender_id = uid and created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
  if sent_today + a > coalesce((t ->> 'daily_limit')::bigint, 200) then
    insert into public.reward_audit (user_id, kind, detail) values (uid, 'transfer_daily_limit', jsonb_build_object('amount', a, 'sent_today', sent_today));
    return jsonb_build_object('ok', false, 'error', 'This would go over your daily sending limit');
  end if;
  -- lock both wallets in a fixed order so two people sending to each other cannot block each other
  first_id := least(uid, rcpt.id); second_id := greatest(uid, rcpt.id);
  perform 1 from public.user_wallets where user_id = first_id for update;
  perform 1 from public.user_wallets where user_id = second_id for update;
  if (select sfc_balance from public.user_wallets where user_id = uid) < a then return jsonb_build_object('ok', false, 'error', 'Not enough coins'); end if;
  sb := public._rw_spend(uid, a, 'transfer_out', 'Sent to ' || rcpt.username, 'transfer', rcpt.id::text);
  update public.user_wallets set sfc_balance = sfc_balance + a, updated_at = now() where user_id = rcpt.id returning sfc_balance into rb; -- gifts are not "earned"
  insert into public.token_transactions (user_id, kind, currency, amount, balance_after, reason, ref_type, ref_id)
    values (rcpt.id, 'transfer_in', 'SFC', a, rb, 'Gift from ' || me.username, 'transfer', uid::text);
  insert into public.token_transfers (sender_id, recipient_id, amount) values (uid, rcpt.id, a);
  return jsonb_build_object('ok', true, 'balance', sb, 'to', rcpt.username, 'amount', a);
end;
$$;

-- ------------------------------------------------------------ referrals
create or replace function public.rewards_apply_referral(p_code text) returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); cfg jsonb := public._rw_cfg(); w public.user_wallets; r public.user_wallets; me public.profiles;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not public.hit_rate_limit('refapply:' || uid, 5, 3600) then raise exception 'Too many attempts. Try again later.'; end if;
  select * into me from public.profiles where id = uid;
  select * into r from public.user_wallets where referral_code = upper(trim(coalesce(p_code, '')));
  if not found then raise exception 'That referral code does not exist'; end if;
  if r.user_id = uid then raise exception 'You cannot use your own referral code'; end if;
  if exists (select 1 from public.referrals where referred_id = uid) then raise exception 'You already used a referral code'; end if;
  if me.created_at < now() - make_interval(days => coalesce((cfg ->> 'referral_window_days')::int, 7)) then raise exception 'Referral codes can only be used in your first days'; end if;
  if exists (select 1 from public.review_votes where user_id = uid) then raise exception 'Referral codes must be used before your first review'; end if;
  insert into public.referrals (referrer_id, referred_id, code) values (r.user_id, uid, r.referral_code);
  return jsonb_build_object('ok', true);
end;
$$;

-- ------------------------------------------------------------ mystery box (prices and chances are shown to everyone)
create or replace function public.rewards_box_info() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'enabled', coalesce((public._rw_cfg() ->> 'mystery_enabled')::boolean, true) and coalesce((public._rw_cfg() ->> 'enabled')::boolean, true),
    'price', public._rw_cfg() #> '{box,price}',
    'rewards', coalesce((select jsonb_agg(jsonb_build_object('label', m.label, 'kind', m.kind, 'sfc', m.sfc_amount,
        'chance', round(m.weight * 100.0 / (select sum(weight) from public.mystery_rewards where is_active), 1)) order by m.weight desc, m.id)
      from public.mystery_rewards m where m.is_active), '[]'::jsonb))
$$;

create or replace function public.rewards_open_box() returns jsonb language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid(); cfg jsonb := public._rw_cfg(); price integer := coalesce((public._rw_cfg() #>> '{box,price}')::int, 50);
  total integer; pick numeric; acc integer := 0; r public.mystery_rewards; sel public.mystery_rewards; owned boolean := false; v_bal bigint; won integer := 0; g jsonb;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not coalesce((cfg ->> 'enabled')::boolean, true) or not coalesce((cfg ->> 'mystery_enabled')::boolean, true) then raise exception 'Mystery boxes are switched off right now'; end if;
  if not public.hit_rate_limit('box:' || uid, 20, 60) then raise exception 'Too many boxes. Wait a minute.'; end if;
  select coalesce(sum(weight), 0) into total from public.mystery_rewards where is_active;
  if total = 0 then raise exception 'No box rewards are set up'; end if;
  perform 1 from public.user_wallets where user_id = uid for update;
  v_bal := public._rw_spend(uid, price, 'mystery_box', 'Opened a mystery box', 'box', null);
  pick := random() * total;
  for r in select * from public.mystery_rewards where is_active order by id loop
    acc := acc + r.weight; sel := r;
    exit when pick < acc;
  end loop;
  if sel.kind = 'item' then
    owned := exists (select 1 from public.user_inventory where user_id = uid and item_id = sel.item_id);
    if owned then won := sel.sfc_amount; else insert into public.user_inventory (user_id, item_id) values (uid, sel.item_id); end if;
  else
    won := sel.sfc_amount;
  end if;
  if won > 0 then
    g := public._rw_grant(uid, won, 0, 'mystery_win', null, case when owned then 'Box prize (you already had the item): ' else 'Box prize: ' end || sel.label, 'box', sel.id::text, null, false);
    v_bal := (g ->> 'balance')::bigint;
  end if;
  insert into public.mystery_openings (user_id, reward_id, label, price, sfc_won, item_id, was_duplicate)
    values (uid, sel.id, sel.label, price, won, case when sel.kind = 'item' and not owned then sel.item_id end, owned);
  return jsonb_build_object('ok', true, 'label', sel.label, 'sfc', won, 'item', sel.kind = 'item' and not owned, 'duplicate', owned, 'balance', v_bal);
end;
$$;

-- ------------------------------------------------------------ admin (everything checks is_admin() first)
create or replace function public._rw_admin() returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
end;
$$;

create or replace function public.admin_rewards_get() returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public._rw_admin();
  return public._rw_cfg();
end;
$$;

create or replace function public.admin_rewards_set(p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare merged jsonb; lv jsonb; prev bigint := -1; x text;
begin
  perform public._rw_admin();
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Settings must be an object'; end if;
  merged := public._rw_cfg() || p;
  lv := merged -> 'levels';
  if jsonb_typeof(lv) <> 'array' or jsonb_array_length(lv) < 2 or jsonb_array_length(lv) > 50 then raise exception 'Levels must be a list of 2 to 50 numbers'; end if;
  for x in select jsonb_array_elements_text(lv) loop
    if x::bigint <= prev and not (prev = -1 and x::bigint = 0) then raise exception 'Level XP numbers must start at 0 and go up'; end if;
    prev := x::bigint;
  end loop;
  if (lv ->> 0)::bigint <> 0 then raise exception 'The first level must start at 0 XP'; end if;
  if coalesce((merged ->> 'max_daily_sfc')::bigint, 0) < 0 or coalesce((merged ->> 'max_daily_sfc')::bigint, 0) > 100000 then raise exception 'Daily limit must be between 0 and 100000'; end if;
  if coalesce((merged #>> '{box,price}')::int, 0) < 1 then raise exception 'The box price must be at least 1'; end if;
  update public.rewards_settings set config = merged, updated_at = now(), updated_by = auth.uid() where id;
  insert into public.reward_audit (user_id, kind, detail) values (auth.uid(), 'admin_settings', jsonb_build_object('changed', p));
  return merged;
end;
$$;

create or replace function public.admin_wallet_search(p_q text) returns table (user_id uuid, username text, sfc_balance bigint, total_xp bigint, current_level integer)
language plpgsql stable security definer set search_path = public as $$
begin
  perform public._rw_admin();
  return query select w.user_id, p.username, w.sfc_balance, w.total_xp, w.current_level from public.user_wallets w join public.profiles p on p.id = w.user_id
    where p.username like lower(replace(replace(coalesce(p_q, ''), '%', ''), '_', '\_')) || '%' order by p.username limit 20;
end;
$$;

create or replace function public.admin_wallet_adjust(p_user uuid, p_amount bigint, p_reason text) returns jsonb language plpgsql security definer set search_path = public as $$
declare g jsonb; v_bal bigint;
begin
  perform public._rw_admin();
  if p_amount is null or p_amount = 0 or abs(p_amount) > 1000000 then raise exception 'Enter an amount between 1 and 1000000 (negative to take coins away)'; end if;
  if char_length(trim(coalesce(p_reason, ''))) < 3 then raise exception 'A reason is required'; end if;
  if not exists (select 1 from public.user_wallets where user_id = p_user) then raise exception 'Member not found'; end if;
  if p_amount > 0 then
    g := public._rw_grant(p_user, p_amount, 0, 'admin_adjust', null, trim(p_reason), 'admin', null, auth.uid(), false);
    return g;
  end if;
  v_bal := public._rw_spend(p_user, -p_amount, 'admin_deduct', trim(p_reason), 'admin', null, auth.uid());
  return jsonb_build_object('granted', true, 'balance', v_bal);
end;
$$;

create or replace function public.admin_wallet_history(p_user uuid, p_limit integer default 50, p_offset integer default 0)
returns setof public.token_transactions language plpgsql stable security definer set search_path = public as $$
begin
  perform public._rw_admin();
  return query select * from public.token_transactions where user_id = p_user order by id desc limit least(greatest(coalesce(p_limit, 50), 1), 200) offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

create or replace function public.admin_rewards_audit() returns setof public.reward_audit language plpgsql stable security definer set search_path = public as $$
begin
  perform public._rw_admin();
  return query select * from public.reward_audit order by id desc limit 100;
end;
$$;

create or replace function public.admin_rewards_catalog() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public._rw_admin();
  return jsonb_build_object(
    'items', coalesce((select jsonb_agg(to_jsonb(i) order by i.price, i.name) from public.reward_items i), '[]'::jsonb),
    'missions', coalesce((select jsonb_agg(to_jsonb(m) order by m.sort, m.title) from public.reward_missions m), '[]'::jsonb),
    'achievements', coalesce((select jsonb_agg(to_jsonb(a) order by a.sort, a.name) from public.reward_achievements a), '[]'::jsonb),
    'mystery', coalesce((select jsonb_agg(to_jsonb(r) order by r.weight desc, r.id) from public.mystery_rewards r), '[]'::jsonb));
end;
$$;

create or replace function public.admin_item_save(p jsonb) returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid := nullif(p ->> 'id', '')::uuid; v_slug text := lower(nullif(trim(coalesce(p ->> 'slug', '')), '')); v_name text := trim(coalesce(p ->> 'name', ''));
begin
  perform public._rw_admin();
  if v_slug is null then v_slug := regexp_replace(lower(v_name), '[^a-z0-9]+', '_', 'g'); v_slug := trim(both '_' from v_slug); end if;
  if v_id is null then
    insert into public.reward_items (slug, name, description, category, price, accent, is_active, is_unique)
    values (v_slug, v_name, coalesce(p ->> 'description', ''), p ->> 'category', (p ->> 'price')::int, nullif(p ->> 'accent', ''),
            coalesce((p ->> 'is_active')::boolean, true), coalesce((p ->> 'is_unique')::boolean, true)) returning id into v_id;
  else
    update public.reward_items set name = v_name, description = coalesce(p ->> 'description', description), category = coalesce(p ->> 'category', category),
      price = coalesce((p ->> 'price')::int, price), accent = case when p ? 'accent' then nullif(p ->> 'accent', '') else accent end,
      is_active = coalesce((p ->> 'is_active')::boolean, is_active), is_unique = coalesce((p ->> 'is_unique')::boolean, is_unique) where id = v_id;
    if not found then raise exception 'Item not found'; end if;
  end if;
  insert into public.reward_audit (user_id, kind, detail) values (auth.uid(), 'admin_item', jsonb_build_object('item', v_id, 'data', p));
  return v_id;
end;
$$;

create or replace function public.admin_item_delete(p_id uuid) returns void language plpgsql security definer set search_path = public as $$
begin
  perform public._rw_admin();
  if exists (select 1 from public.user_inventory where item_id = p_id) then raise exception 'Members own this item. Disable it instead of deleting it.'; end if;
  delete from public.reward_items where id = p_id;
  insert into public.reward_audit (user_id, kind, detail) values (auth.uid(), 'admin_item_delete', jsonb_build_object('item', p_id));
end;
$$;

create or replace function public.admin_mission_save(p jsonb) returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid := nullif(p ->> 'id', '')::uuid;
begin
  perform public._rw_admin();
  if v_id is null then
    insert into public.reward_missions (slug, title, description, metric, target, reward_sfc, reward_xp, is_active, sort)
    values (coalesce(nullif(p ->> 'slug', ''), regexp_replace(lower(p ->> 'title'), '[^a-z0-9]+', '_', 'g')), p ->> 'title', coalesce(p ->> 'description', ''), p ->> 'metric',
      coalesce((p ->> 'target')::int, 1), coalesce((p ->> 'reward_sfc')::int, 5), coalesce((p ->> 'reward_xp')::int, 0), coalesce((p ->> 'is_active')::boolean, true), coalesce((p ->> 'sort')::int, 0)) returning id into v_id;
  else
    update public.reward_missions set title = coalesce(p ->> 'title', title), description = coalesce(p ->> 'description', description), target = coalesce((p ->> 'target')::int, target),
      reward_sfc = coalesce((p ->> 'reward_sfc')::int, reward_sfc), reward_xp = coalesce((p ->> 'reward_xp')::int, reward_xp), is_active = coalesce((p ->> 'is_active')::boolean, is_active) where id = v_id;
    if not found then raise exception 'Mission not found'; end if;
  end if;
  insert into public.reward_audit (user_id, kind, detail) values (auth.uid(), 'admin_mission', jsonb_build_object('mission', v_id, 'data', p));
  return v_id;
end;
$$;

create or replace function public.admin_achievement_save(p jsonb) returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid := nullif(p ->> 'id', '')::uuid;
begin
  perform public._rw_admin();
  if v_id is null then
    insert into public.reward_achievements (slug, name, description, icon, metric, required, reward_sfc, reward_xp, is_active, sort)
    values (coalesce(nullif(p ->> 'slug', ''), regexp_replace(lower(p ->> 'name'), '[^a-z0-9]+', '_', 'g')), p ->> 'name', coalesce(p ->> 'description', ''), coalesce(nullif(p ->> 'icon', ''), '*'), p ->> 'metric',
      (p ->> 'required')::int, coalesce((p ->> 'reward_sfc')::int, 0), coalesce((p ->> 'reward_xp')::int, 0), coalesce((p ->> 'is_active')::boolean, true), coalesce((p ->> 'sort')::int, 0)) returning id into v_id;
  else
    update public.reward_achievements set name = coalesce(p ->> 'name', name), description = coalesce(p ->> 'description', description), required = coalesce((p ->> 'required')::int, required),
      reward_sfc = coalesce((p ->> 'reward_sfc')::int, reward_sfc), reward_xp = coalesce((p ->> 'reward_xp')::int, reward_xp), is_active = coalesce((p ->> 'is_active')::boolean, is_active) where id = v_id;
    if not found then raise exception 'Achievement not found'; end if;
  end if;
  insert into public.reward_audit (user_id, kind, detail) values (auth.uid(), 'admin_achievement', jsonb_build_object('achievement', v_id, 'data', p));
  return v_id;
end;
$$;

create or replace function public.admin_mystery_save(p jsonb) returns bigint language plpgsql security definer set search_path = public as $$
declare v_id bigint := nullif(p ->> 'id', '')::bigint;
begin
  perform public._rw_admin();
  if v_id is null then
    insert into public.mystery_rewards (slug, label, kind, sfc_amount, item_id, weight, is_active)
    values (coalesce(nullif(p ->> 'slug', ''), regexp_replace(lower(p ->> 'label'), '[^a-z0-9]+', '_', 'g')), p ->> 'label', coalesce(p ->> 'kind', 'sfc'), coalesce((p ->> 'sfc_amount')::int, 0),
      nullif(p ->> 'item_id', '')::uuid, (p ->> 'weight')::int, coalesce((p ->> 'is_active')::boolean, true)) returning id into v_id;
  else
    update public.mystery_rewards set label = coalesce(p ->> 'label', label), sfc_amount = coalesce((p ->> 'sfc_amount')::int, sfc_amount), weight = coalesce((p ->> 'weight')::int, weight),
      is_active = coalesce((p ->> 'is_active')::boolean, is_active) where id = v_id;
    if not found then raise exception 'Box reward not found'; end if;
  end if;
  insert into public.reward_audit (user_id, kind, detail) values (auth.uid(), 'admin_mystery', jsonb_build_object('reward', v_id, 'data', p));
  return v_id;
end;
$$;

-- ------------------------------------------------------------ starting content (safe to run again)
insert into public.reward_items (slug, name, description, category, price, accent, is_active, is_unique) values
  ('royal_badge', 'Royal Profile Badge', 'A golden badge shown next to your name.', 'badge', 100, '#F5B301', true, true),
  ('neon_frame', 'Neon Profile Frame', 'A glowing frame around your avatar.', 'frame', 150, '#22D3EE', true, true),
  ('collector_badge', 'Movie Collector Badge', 'For people who love rating titles.', 'badge', 200, '#34D399', true, true),
  ('legendary_badge', 'Legendary Badge', 'The rarest badge in SyncFlix.', 'badge', 300, '#F43F5E', true, true),
  ('username_color', 'Special Username Color', 'Show your username in a vivid colour.', 'username_color', 75, '#A78BFA', true, true),
  ('watchlist_theme', 'Custom Watchlist Theme', 'Needs the watchlist feature, which is not available yet.', 'watchlist_theme', 100, null, false, true),
  ('collection_cover', 'Collection Cover Design', 'Needs collections, which are not available yet.', 'collection_cover', 50, null, false, true)
on conflict (slug) do nothing;

insert into public.reward_missions (slug, title, description, metric, target, reward_sfc, reward_xp, sort) values
  ('daily_checkin', 'Daily check-in', 'Claim your daily check-in reward.', 'checkin', 1, 5, 5, 1),
  ('rate_a_title', 'Rate a title', 'Give your verdict on a movie, series or anime you have not rated yet.', 'review_vote', 1, 5, 10, 2),
  ('join_a_room', 'Join a room', 'Join or create a watch room today.', 'room_join', 1, 5, 5, 3)
on conflict (slug) do nothing;

insert into public.reward_achievements (slug, name, description, icon, metric, required, reward_sfc, reward_xp, sort) values
  ('first_steps', 'First Steps', 'Choose your own avatar colour.', '1', 'profile', 1, 10, 20, 1),
  ('first_review', 'First Review', 'Give your verdict on your first title.', 'R', 'reviews', 1, 10, 25, 2),
  ('critic', 'Critic', 'Rate 10 titles.', 'C', 'reviews', 10, 25, 60, 3),
  ('seasoned_critic', 'Seasoned Critic', 'Rate 50 titles.', 'S', 'reviews', 50, 50, 150, 4),
  ('room_regular', 'Room Regular', 'Join 5 watch rooms.', 'W', 'rooms', 5, 15, 40, 5),
  ('loyal_member', 'Loyal Member', 'Keep a 7-day check-in streak.', 'L', 'streak', 7, 25, 50, 6),
  ('dedicated', 'Dedicated', 'Keep a 30-day check-in streak.', 'D', 'streak', 30, 100, 200, 7),
  ('rising_star', 'Rising Star', 'Reach level 5.', '5', 'level', 5, 30, 0, 8),
  ('syncflix_legend', 'SyncFlix Legend', 'Reach level 10.', '10', 'level', 10, 150, 0, 9)
on conflict (slug) do nothing;

insert into public.mystery_rewards (slug, label, kind, sfc_amount, item_id, weight) values
  ('coins_10', '10 coins', 'sfc', 10, null, 450), ('coins_25', '25 coins', 'sfc', 25, null, 300),
  ('coins_50', '50 coins', 'sfc', 50, null, 150), ('coins_100', '100 coins', 'sfc', 100, null, 70)
on conflict (slug) do nothing;
insert into public.mystery_rewards (slug, label, kind, sfc_amount, item_id, weight)
  select 'item_royal_badge', 'Royal Profile Badge', 'item', 40, id, 20 from public.reward_items where slug = 'royal_badge' on conflict (slug) do nothing;
insert into public.mystery_rewards (slug, label, kind, sfc_amount, item_id, weight)
  select 'item_neon_frame', 'Neon Profile Frame', 'item', 60, id, 10 from public.reward_items where slug = 'neon_frame' on conflict (slug) do nothing;

-- ------------------------------------------------------------ who may call what
revoke execute on function public._rw_defaults(), public._rw_cfg(), public._rw_level(bigint, jsonb), public._rw_new_wallet(),
  public._rw_grant(uuid, bigint, bigint, text, text, text, text, text, uuid, boolean), public._rw_spend(uuid, bigint, text, text, text, text, uuid),
  public._rw_spend_or_free(uuid, bigint, text, text, text, text), public._rw_metric(uuid, text), public._rw_sync(uuid), public._rw_on_review(),
  public._rw_equipped(uuid), public._rw_admin() from public, anon, authenticated;
revoke execute on function public.rewards_checkin(), public.rewards_claim_weekly(), public.rewards_missions(), public.rewards_missions_today(), public.rewards_claim_mission(uuid),
  public.rewards_items(), public.rewards_buy(uuid), public.rewards_equip(uuid, boolean), public.rewards_profile(text), public.rewards_summary(), public.rewards_set_visibility(boolean),
  public.rewards_achievements(), public.rewards_leaderboard(text, text, integer), public.rewards_transfer(text, integer), public.rewards_apply_referral(text),
  public.rewards_box_info(), public.rewards_open_box(), public.admin_rewards_get(), public.admin_rewards_set(jsonb), public.admin_wallet_search(text),
  public.admin_wallet_adjust(uuid, bigint, text), public.admin_wallet_history(uuid, integer, integer), public.admin_rewards_audit(), public.admin_rewards_catalog(),
  public.admin_item_save(jsonb), public.admin_item_delete(uuid), public.admin_mission_save(jsonb), public.admin_achievement_save(jsonb), public.admin_mystery_save(jsonb) from public, anon;
grant execute on function public.rewards_checkin(), public.rewards_claim_weekly(), public.rewards_missions(), public.rewards_missions_today(), public.rewards_claim_mission(uuid),
  public.rewards_items(), public.rewards_buy(uuid), public.rewards_equip(uuid, boolean), public.rewards_profile(text), public.rewards_summary(), public.rewards_set_visibility(boolean),
  public.rewards_achievements(), public.rewards_leaderboard(text, text, integer), public.rewards_transfer(text, integer), public.rewards_apply_referral(text),
  public.rewards_box_info(), public.rewards_open_box(), public.admin_rewards_get(), public.admin_rewards_set(jsonb), public.admin_wallet_search(text),
  public.admin_wallet_adjust(uuid, bigint, text), public.admin_wallet_history(uuid, integer, integer), public.admin_rewards_audit(), public.admin_rewards_catalog(),
  public.admin_item_save(jsonb), public.admin_item_delete(uuid), public.admin_mission_save(jsonb), public.admin_achievement_save(jsonb), public.admin_mystery_save(jsonb) to authenticated;
