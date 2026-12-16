-- SyncFlix database, part 1: user profiles
-- Run this once in Supabase: SQL Editor -> New query -> paste -> Run

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9_]{3,20}$'),
  avatar_color text not null default '#7C3AED' check (avatar_color ~ '^#[0-9A-Fa-f]{6}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

drop policy if exists "Signed-in users can view profiles" on public.profiles;
create policy "Signed-in users can view profiles"
  on public.profiles for select to authenticated using (true);

drop policy if exists "Users can update their own profile" on public.profiles;
create policy "Users can update their own profile"
  on public.profiles for update to authenticated
  using (auth.uid() = id) with check (auth.uid() = id);

-- Profiles are created only by the trigger below, never directly by the browser.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, username)
  values (
    new.id,
    lower(coalesce(new.raw_user_meta_data ->> 'username', 'user_' || substr(new.id::text, 1, 8)))
  );
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Lets the sign-up form check if a username is free before creating the account.
create or replace function public.username_available(name text)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select not exists (select 1 from public.profiles where username = lower(name));
$$;

grant execute on function public.username_available(text) to anon, authenticated;


-- =====================================================================
-- SyncFlix database, part 2: rooms and room members
-- =====================================================================

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
  name text not null check (char_length(name) between 3 and 60),
  description text not null default '' check (char_length(description) <= 300),
  is_public boolean not null default true,
  host_id uuid not null references public.profiles (id) on delete cascade,
  max_members integer not null default 10 check (max_members between 2 and 50),
  created_at timestamptz not null default now()
);

create table if not exists public.room_members (
  room_id uuid not null references public.rooms (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

create index if not exists room_members_user_idx on public.room_members (user_id);
create index if not exists rooms_public_idx on public.rooms (is_public, created_at desc);

-- Helper functions (they bypass row security safely, to avoid policy loops)
create or replace function public.is_room_member(p_room uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from public.room_members where room_id = p_room and user_id = auth.uid());
$$;

create or replace function public.is_room_host(p_room uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from public.rooms where id = p_room and host_id = auth.uid());
$$;

create or replace function public.room_host_id(p_room uuid)
returns uuid language sql security definer set search_path = public stable as $$
  select host_id from public.rooms where id = p_room;
$$;

alter table public.rooms enable row level security;
alter table public.room_members enable row level security;

-- Rooms: public rooms are visible to everyone signed in; private rooms only to members.
drop policy if exists "See public rooms and your own rooms" on public.rooms;
create policy "See public rooms and your own rooms"
  on public.rooms for select to authenticated
  using (is_public or host_id = auth.uid() or public.is_room_member(id));

drop policy if exists "Host can update room" on public.rooms;
create policy "Host can update room"
  on public.rooms for update to authenticated
  using (host_id = auth.uid()) with check (host_id = auth.uid());

drop policy if exists "Host can delete room" on public.rooms;
create policy "Host can delete room"
  on public.rooms for delete to authenticated
  using (host_id = auth.uid());

-- The host may change only these settings (never the host, code or id).
revoke update on public.rooms from authenticated;
grant update (name, description, is_public, max_members) on public.rooms to authenticated;

-- Members: members see each other. Leave yourself, or the host removes someone. The host cannot be removed.
drop policy if exists "Members see room members" on public.room_members;
create policy "Members see room members"
  on public.room_members for select to authenticated
  using (public.is_room_member(room_id));

drop policy if exists "Leave room or host removes member" on public.room_members;
create policy "Leave room or host removes member"
  on public.room_members for delete to authenticated
  using ((user_id = auth.uid() or public.is_room_host(room_id)) and user_id <> public.room_host_id(room_id));

-- Creating and joining go through these functions so the rules are enforced in the database.
create or replace function public.create_room(p_name text, p_description text, p_is_public boolean, p_max_members integer)
returns uuid language plpgsql security definer set search_path = public as $$
declare new_id uuid;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if (select count(*) from public.rooms where host_id = auth.uid()) >= 10 then
    raise exception 'You have reached the limit of 10 rooms';
  end if;
  insert into public.rooms (name, description, is_public, max_members, host_id)
  values (trim(p_name), trim(coalesce(p_description, '')), coalesce(p_is_public, true), coalesce(p_max_members, 10), auth.uid())
  returning id into new_id;
  insert into public.room_members (room_id, user_id) values (new_id, auth.uid());
  return new_id;
end;
$$;

create or replace function public.join_room(p_code text)
returns uuid language plpgsql security definer set search_path = public as $$
declare r public.rooms; cnt integer;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  select * into r from public.rooms where code = upper(trim(p_code));
  if not found then raise exception 'Room not found'; end if;
  if exists (select 1 from public.room_members where room_id = r.id and user_id = auth.uid()) then
    return r.id;
  end if;
  select count(*) into cnt from public.room_members where room_id = r.id;
  if cnt >= r.max_members then raise exception 'Room is full'; end if;
  insert into public.room_members (room_id, user_id) values (r.id, auth.uid());
  return r.id;
end;
$$;

create or replace function public.explore_rooms()
returns table (id uuid, code text, name text, description text, max_members integer,
               member_count bigint, host_username text, created_at timestamptz)
language sql security definer set search_path = public stable as $$
  select r.id, r.code, r.name, r.description, r.max_members,
         (select count(*) from public.room_members m where m.room_id = r.id),
         p.username, r.created_at
  from public.rooms r join public.profiles p on p.id = r.host_id
  where r.is_public
  order by r.created_at desc
  limit 50;
$$;

revoke execute on function public.create_room(text, text, boolean, integer) from public, anon;
revoke execute on function public.join_room(text) from public, anon;
revoke execute on function public.explore_rooms() from public, anon;
grant execute on function public.create_room(text, text, boolean, integer) to authenticated;
grant execute on function public.join_room(text) to authenticated;
grant execute on function public.explore_rooms() to authenticated;


-- =====================================================================
-- SyncFlix database, part 3: synchronized playback
-- =====================================================================

create table if not exists public.playback_states (
  room_id uuid primary key references public.rooms (id) on delete cascade,
  video_url text check (video_url is null or (char_length(video_url) <= 2000 and video_url ~* '^https://[^[:space:]]+$')),
  title text not null default '' check (char_length(title) <= 100),
  is_playing boolean not null default false,
  position_seconds double precision not null default 0 check (position_seconds >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  updated_by uuid references public.profiles (id) on delete set null,
  version bigint not null default 1
);

alter table public.playback_states enable row level security;

-- Members can read the room's playback state. Nobody writes directly: only set_playback() below can.
drop policy if exists "Members read playback" on public.playback_states;
create policy "Members read playback"
  on public.playback_states for select to authenticated
  using (public.is_room_member(room_id));

-- The browser asks the server for its clock so everyone agrees on "now".
create or replace function public.server_time()
returns timestamptz language sql stable as $$ select clock_timestamp(); $$;

-- Only the host can change what is playing, and where.
create or replace function public.set_playback(
  p_room uuid, p_video_url text, p_title text, p_is_playing boolean, p_position double precision)
returns bigint language plpgsql security definer set search_path = public as $$
declare v bigint; url text := nullif(trim(coalesce(p_video_url, '')), '');
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if not public.can_control_room(p_room) then raise exception 'You do not have permission to control playback'; end if;
  if url is not null and (char_length(url) > 2000 or url !~* '^https://[^[:space:]]+$') then
    raise exception 'Video link must start with https://';
  end if;
  if p_position is null or p_position < 0 or p_position > 259200 then raise exception 'Invalid position'; end if;

  insert into public.playback_states (room_id, video_url, title, is_playing, position_seconds, updated_at, updated_by, version)
  values (p_room, url, left(trim(coalesce(p_title, '')), 100), coalesce(p_is_playing, false) and url is not null,
          p_position, clock_timestamp(), auth.uid(), 1)
  on conflict (room_id) do update set
    video_url = excluded.video_url, title = excluded.title, is_playing = excluded.is_playing,
    position_seconds = excluded.position_seconds, updated_at = excluded.updated_at,
    updated_by = excluded.updated_by, version = public.playback_states.version + 1,
    current_item_id = case when public.playback_states.video_url is distinct from excluded.video_url
                           then null else public.playback_states.current_item_id end
  returning version into v;
  return v;
end;
$$;

revoke execute on function public.set_playback(uuid, text, text, boolean, double precision) from public, anon;
revoke execute on function public.server_time() from public, anon;
grant execute on function public.set_playback(uuid, text, text, boolean, double precision) to authenticated;
grant execute on function public.server_time() to authenticated;

-- Send playback changes live to everyone in the room (Supabase Realtime).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'playback_states') then
    alter publication supabase_realtime add table public.playback_states;
  end if;
end
$$;


-- =====================================================================
-- SyncFlix database, part 4: chat, reactions, online status, host controls
-- =====================================================================

alter table public.rooms add column if not exists allow_member_control boolean not null default false;
alter table public.room_members add column if not exists last_seen timestamptz not null default now();

revoke update on public.rooms from authenticated;
grant update (name, description, is_public, max_members, allow_member_control) on public.rooms to authenticated;

-- Who may control playback: the host, or any member when the host allows it.
create or replace function public.can_control_room(p_room uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.rooms r
    where r.id = p_room and (r.host_id = auth.uid() or (r.allow_member_control and public.is_room_member(p_room)))
  );
$$;

create table if not exists public.chat_messages (
  id bigint generated always as identity primary key,
  room_id uuid not null references public.rooms (id) on delete cascade,
  user_id uuid references public.profiles (id) on delete set null,
  kind text not null default 'message' check (kind in ('message', 'reaction', 'system')),
  body text not null check (char_length(body) between 1 and 500 and char_length(trim(body)) >= 1),
  created_at timestamptz not null default now(),
  check (kind <> 'reaction' or body in ('👍', '😂', '😮', '😢', '🔥', '👏')),
  check (kind = 'system' or user_id is not null)
);

create index if not exists chat_messages_room_idx on public.chat_messages (room_id, id desc);

alter table public.chat_messages enable row level security;

drop policy if exists "Members read chat" on public.chat_messages;
create policy "Members read chat"
  on public.chat_messages for select to authenticated
  using (public.is_room_member(room_id));

-- Members may send messages and reactions as themselves. System lines come only from the triggers below.
drop policy if exists "Members send chat" on public.chat_messages;
create policy "Members send chat"
  on public.chat_messages for insert to authenticated
  with check (user_id = auth.uid() and kind in ('message', 'reaction') and public.is_room_member(room_id));

-- Rate limit: at most 8 messages or reactions per person per room in 10 seconds.
create or replace function public.chat_rate_limit()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.kind <> 'system' and (
       select count(*) from public.chat_messages
       where room_id = new.room_id and user_id = new.user_id and kind <> 'system'
         and created_at > now() - interval '10 seconds') >= 8 then
    raise exception 'You are sending messages too fast';
  end if;
  return new;
end;
$$;

drop trigger if exists chat_rate_limit_trg on public.chat_messages;
create trigger chat_rate_limit_trg before insert on public.chat_messages
  for each row execute function public.chat_rate_limit();

-- Join, leave and removal notices in the chat.
create or replace function public.room_member_notice()
returns trigger language plpgsql security definer set search_path = public as $$
declare uname text; the_room uuid; the_user uuid;
begin
  if tg_op = 'INSERT' then the_room := new.room_id; the_user := new.user_id;
  else the_room := old.room_id; the_user := old.user_id; end if;

  select username into uname from public.profiles where id = the_user;
  if uname is null or not exists (select 1 from public.rooms where id = the_room) then
    return coalesce(new, old);
  end if;

  insert into public.chat_messages (room_id, user_id, kind, body)
  values (the_room, the_user, 'system',
    case when tg_op = 'INSERT' then uname || ' joined the room'
         when auth.uid() is not null and auth.uid() <> the_user then uname || ' was removed by the host'
         else uname || ' left the room' end);
  return coalesce(new, old);
end;
$$;

drop trigger if exists room_member_notice_trg on public.room_members;
create trigger room_member_notice_trg after insert or delete on public.room_members
  for each row execute function public.room_member_notice();

-- Online status: each open room page pings every ~25 seconds.
create or replace function public.touch_presence(p_room uuid)
returns void language sql security definer set search_path = public as $$
  update public.room_members set last_seen = now() where room_id = p_room and user_id = auth.uid();
$$;

create or replace function public.room_roster(p_room uuid)
returns table (user_id uuid, username text, avatar_color text, is_host boolean, online boolean, joined_at timestamptz)
language sql security definer set search_path = public stable as $$
  select m.user_id, p.username, p.avatar_color, (m.user_id = r.host_id),
         (m.last_seen > now() - interval '70 seconds'), m.joined_at
  from public.room_members m
  join public.profiles p on p.id = m.user_id
  join public.rooms r on r.id = m.room_id
  where m.room_id = p_room and public.is_room_member(p_room)
  order by m.joined_at;
$$;

create or replace function public.transfer_host(p_room uuid, p_new_host uuid)
returns void language plpgsql security definer set search_path = public as $$
declare uname text;
begin
  if not public.is_room_host(p_room) then raise exception 'Only the host can do that'; end if;
  if not exists (select 1 from public.room_members where room_id = p_room and user_id = p_new_host) then
    raise exception 'That person is not in the room';
  end if;
  update public.rooms set host_id = p_new_host where id = p_room;
  select username into uname from public.profiles where id = p_new_host;
  insert into public.chat_messages (room_id, user_id, kind, body) values (p_room, p_new_host, 'system', uname || ' is now the host');
end;
$$;

revoke execute on function public.touch_presence(uuid) from public, anon;
revoke execute on function public.room_roster(uuid) from public, anon;
revoke execute on function public.transfer_host(uuid, uuid) from public, anon;
revoke execute on function public.can_control_room(uuid) from public, anon;
grant execute on function public.touch_presence(uuid) to authenticated;
grant execute on function public.room_roster(uuid) to authenticated;
grant execute on function public.transfer_host(uuid, uuid) to authenticated;
grant execute on function public.can_control_room(uuid) to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_messages') then
    alter publication supabase_realtime add table public.chat_messages;
  end if;
end
$$;


-- =====================================================================
-- SyncFlix database, part 5: playlist (one queue per room) and episodes
-- =====================================================================

create table if not exists public.playlist_items (
  id bigint generated always as identity primary key,
  room_id uuid not null references public.rooms (id) on delete cascade,
  video_url text not null check (char_length(video_url) <= 2000 and video_url ~* '^https://[^[:space:]]+$'),
  title text not null default '' check (char_length(title) <= 100),
  added_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists playlist_items_room_idx on public.playlist_items (room_id, id);

alter table public.playback_states
  add column if not exists current_item_id bigint references public.playlist_items (id) on delete set null;

alter table public.playlist_items enable row level security;

drop policy if exists "Members read queue" on public.playlist_items;
create policy "Members read queue"
  on public.playlist_items for select to authenticated
  using (public.is_room_member(room_id));

-- Any member can add to the queue. Only the functions below change it.
create or replace function public.queue_add(p_room uuid, p_url text, p_title text)
returns bigint language plpgsql security definer set search_path = public as $$
declare url text := trim(coalesce(p_url, '')); new_id bigint;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if not public.is_room_member(p_room) then raise exception 'You do not have permission to add videos here'; end if;
  if char_length(url) > 2000 or url !~* '^https://[^[:space:]]+$' then raise exception 'Video link must start with https://'; end if;
  if (select count(*) from public.playlist_items where room_id = p_room) >= 50 then raise exception 'The queue is full'; end if;
  insert into public.playlist_items (room_id, video_url, title, added_by)
  values (p_room, url, left(trim(coalesce(p_title, '')), 100), auth.uid())
  returning id into new_id;
  return new_id;
end;
$$;

-- Remove: the person who added it, or anyone allowed to control the room.
create or replace function public.queue_remove(p_item bigint)
returns void language plpgsql security definer set search_path = public as $$
declare it public.playlist_items;
begin
  select * into it from public.playlist_items where id = p_item;
  if not found then return; end if;
  if not (public.can_control_room(it.room_id) or (it.added_by = auth.uid() and public.is_room_member(it.room_id))) then
    raise exception 'You do not have permission to remove this video';
  end if;
  -- Bumping the version tells everyone's screen to refresh the queue.
  update public.playback_states
    set current_item_id = case when current_item_id = p_item then null else current_item_id end,
        version = version + 1
    where room_id = it.room_id;
  delete from public.playlist_items where id = p_item;
end;
$$;

-- Internal helper (not callable from the browser): start a queue item for everyone.
create or replace function public.start_playlist_item(p_room uuid, p_item bigint)
returns bigint language plpgsql security definer set search_path = public as $$
declare it public.playlist_items; v bigint;
begin
  select * into it from public.playlist_items where id = p_item and room_id = p_room;
  if not found then raise exception 'That video is not in the queue'; end if;
  insert into public.playback_states
    (room_id, video_url, title, is_playing, position_seconds, updated_at, updated_by, version, current_item_id)
  values (p_room, it.video_url, it.title, true, 0, clock_timestamp(), auth.uid(), 1, it.id)
  on conflict (room_id) do update set
    video_url = excluded.video_url, title = excluded.title, is_playing = true, position_seconds = 0,
    updated_at = excluded.updated_at, updated_by = excluded.updated_by,
    current_item_id = excluded.current_item_id, version = public.playback_states.version + 1
  returning version into v;
  return v;
end;
$$;

create or replace function public.play_item(p_room uuid, p_item bigint)
returns bigint language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if not public.can_control_room(p_room) then raise exception 'You do not have permission to control playback'; end if;
  return public.start_playlist_item(p_room, p_item);
end;
$$;

-- Called when a video ends. p_from is the queue item that just ended, so two screens
-- reporting the same ending cannot skip an episode. Answers: advanced, stale, or empty.
create or replace function public.play_next(p_room uuid, p_from bigint)
returns text language plpgsql security definer set search_path = public as $$
declare cur bigint; nxt bigint;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if not public.can_control_room(p_room) then raise exception 'You do not have permission to control playback'; end if;
  select current_item_id into cur from public.playback_states where room_id = p_room;
  if cur is distinct from p_from then return 'stale'; end if;
  if cur is null then
    select min(id) into nxt from public.playlist_items where room_id = p_room;
  else
    select min(id) into nxt from public.playlist_items where room_id = p_room and id > cur;
  end if;
  if nxt is null then return 'empty'; end if;
  perform public.start_playlist_item(p_room, nxt);
  return 'advanced';
end;
$$;

revoke execute on function public.queue_add(uuid, text, text) from public, anon;
revoke execute on function public.queue_remove(bigint) from public, anon;
revoke execute on function public.start_playlist_item(uuid, bigint) from public, anon, authenticated;
revoke execute on function public.play_item(uuid, bigint) from public, anon;
revoke execute on function public.play_next(uuid, bigint) from public, anon;
grant execute on function public.queue_add(uuid, text, text) to authenticated;
grant execute on function public.queue_remove(bigint) to authenticated;
grant execute on function public.play_item(uuid, bigint) to authenticated;
grant execute on function public.play_next(uuid, bigint) to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'playlist_items') then
    alter publication supabase_realtime add table public.playlist_items;
  end if;
end
$$;


-- =====================================================================
-- SyncFlix database, part 6: profile editing
-- =====================================================================

-- A person may change only their own username and avatar colour.
revoke update on public.profiles from authenticated;
grant update (username, avatar_color) on public.profiles to authenticated;

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists profiles_touch_updated_at on public.profiles;
create trigger profiles_touch_updated_at before update on public.profiles
  for each row execute function public.touch_updated_at();


-- =====================================================================
-- SyncFlix database, part 7: Google Drive video links
-- =====================================================================

-- One row per person who connected Google Drive. Tokens are stored encrypted by the server.
-- The browser can never read this table: no policies, and no table access for signed-in users.
create table if not exists public.drive_connections (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  refresh_token_enc text not null,
  access_token_enc text,
  access_expires_at timestamptz,
  scope text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.drive_connections enable row level security;
revoke all on public.drive_connections from anon, authenticated;

-- One row per generated SyncFlix video link. The random token IS the link: anyone holding it can watch.
create table if not exists public.drive_links (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  token text not null unique check (token ~ '^[A-Za-z0-9_-]{43}$'),
  source text not null check (source in ('public_link', 'oauth')),
  drive_file_id text not null check (drive_file_id ~ '^[A-Za-z0-9_-]{10,128}$'),
  title text not null default '' check (char_length(title) <= 300),
  mime_type text not null check (mime_type in ('video/mp4', 'video/webm')),
  size_bytes bigint not null check (size_bytes > 0),
  thumbnail_url text check (thumbnail_url is null or thumbnail_url ~ '^https://'),
  rights_confirmed boolean not null check (rights_confirmed),
  status text not null default 'active' check (status in ('active', 'revoked')),
  last_error text,
  created_at timestamptz not null default now()
);

create index if not exists drive_links_owner_idx on public.drive_links (owner_id, created_at desc);

alter table public.drive_links enable row level security;

-- A person sees and deletes only their own links. Links are created only by the server, after it has
-- checked the file with Google. Deleting a row stops the link working immediately.
drop policy if exists "Owner reads own drive links" on public.drive_links;
create policy "Owner reads own drive links"
  on public.drive_links for select to authenticated using (owner_id = auth.uid());

drop policy if exists "Owner deletes own drive links" on public.drive_links;
create policy "Owner deletes own drive links"
  on public.drive_links for delete to authenticated using (owner_id = auth.uid());

revoke insert, update on public.drive_links from anon, authenticated;
revoke all on public.drive_links from anon;

-- Rate limiting counters (used only by the server).
create table if not exists public.rate_limits (
  key text primary key,
  window_start timestamptz not null default now(),
  hits integer not null default 0
);

alter table public.rate_limits enable row level security;
revoke all on public.rate_limits from anon, authenticated;

-- Returns true when the request is allowed, false when the limit for the time window is used up.
create or replace function public.hit_rate_limit(p_key text, p_limit integer, p_window_seconds integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare h integer;
begin
  insert into public.rate_limits as r (key, window_start, hits)
  values (p_key, now(), 1)
  on conflict (key) do update set
    hits = case when r.window_start < now() - make_interval(secs => p_window_seconds) then 1 else r.hits + 1 end,
    window_start = case when r.window_start < now() - make_interval(secs => p_window_seconds) then now() else r.window_start end
  returning hits into h;

  if random() < 0.01 then
    delete from public.rate_limits where window_start < now() - interval '1 day';
  end if;
  return h <= p_limit;
end;
$$;

revoke execute on function public.hit_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.hit_rate_limit(text, integer, integer) to service_role;


-- =====================================================================
-- SyncFlix database, part 8: Community Reviews (movies, TV series, anime)
-- One permanent review page per title, one vote per person per title,
-- and a Community Final Verdict that the database calculates by itself.
-- =====================================================================

-- One row per title. Only the few fields needed for lists are kept; everything else
-- (cast, trailer, runtime ...) is fetched from TMDB when a page is opened.
create table if not exists public.review_titles (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'tmdb' check (provider = 'tmdb'),
  provider_id bigint not null check (provider_id > 0),
  media_type text not null check (media_type in ('movie', 'tv')),
  content_category text not null check (content_category in ('movie', 'tv_series', 'anime')),
  title text not null check (char_length(title) between 1 and 300),
  poster_path text check (poster_path is null or poster_path ~ '^/[A-Za-z0-9_.-]{1,100}$'),
  backdrop_path text check (backdrop_path is null or backdrop_path ~ '^/[A-Za-z0-9_.-]{1,100}$'),
  release_date date,
  overview text check (overview is null or char_length(overview) <= 1000),
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  metadata_refreshed_at timestamptz not null default now(),
  -- the same title can never get two pages, even if two people create it at the same moment
  unique (provider, provider_id, media_type),
  check ((media_type = 'movie' and content_category in ('movie', 'anime'))
      or (media_type = 'tv' and content_category in ('tv_series', 'anime')))
);

create index if not exists review_titles_recent_idx on public.review_titles (created_at desc);
create index if not exists review_titles_category_idx on public.review_titles (content_category, created_at desc);

create table if not exists public.review_votes (
  id uuid primary key default gen_random_uuid(),
  content_id uuid not null references public.review_titles (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  personal_rating smallint not null check (personal_rating between 1 and 10),
  tier smallint not null check (tier between 1 and 4),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (content_id, user_id)
);

create index if not exists review_votes_user_idx on public.review_votes (user_id, updated_at desc);
create index if not exists review_votes_tier_idx on public.review_votes (content_id, tier);

alter table public.review_titles enable row level security;
alter table public.review_votes enable row level security;

-- Everyone (even visitors) can read titles. Pages are created only by the server, which checks TMDB first.
drop policy if exists "Anyone reads review titles" on public.review_titles;
create policy "Anyone reads review titles" on public.review_titles for select to anon, authenticated using (true);
revoke insert, update, delete on public.review_titles from anon, authenticated;

-- Votes: a person can read only their own vote. Writing goes only through save_review_vote() below,
-- so nobody can write another person's vote, move a vote to another title, or skip the checks.
revoke all on public.review_votes from anon, authenticated;
grant select on public.review_votes to authenticated;

drop policy if exists "Read own vote" on public.review_votes;
create policy "Read own vote" on public.review_votes for select to authenticated using (user_id = auth.uid());
drop policy if exists "Insert own vote" on public.review_votes;
drop policy if exists "Update own vote" on public.review_votes;

drop trigger if exists review_votes_limit on public.review_votes;
drop function if exists public.review_vote_rate_limit();

drop trigger if exists review_votes_touch on public.review_votes;
create trigger review_votes_touch before update on public.review_votes
  for each row execute function public.touch_updated_at();

-- Save (or change) my vote. One vote per person per title: voting again updates it and never adds a second.
-- The person is always auth.uid(), never something the browser sends. At most 30 saves per minute.
create or replace function public.save_review_vote(p_content_id uuid, p_rating integer, p_tier integer)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if p_rating is null or p_rating < 1 or p_rating > 10 then raise exception 'Rating must be a whole number from 1 to 10'; end if;
  if p_tier is null or p_tier < 1 or p_tier > 4 then raise exception 'Choose one of the four tiers'; end if;
  if not public.hit_rate_limit('vote:' || auth.uid()::text, 30, 60) then raise exception 'You are voting too fast'; end if;
  if not exists (select 1 from public.review_titles where id = p_content_id) then raise exception 'Review page not found'; end if;
  insert into public.review_votes (content_id, user_id, personal_rating, tier)
  values (p_content_id, auth.uid(), p_rating, p_tier)
  on conflict (content_id, user_id) do update set personal_rating = excluded.personal_rating, tier = excluded.tier;
end;
$$;

-- Percentages that always add up to exactly 100 (largest remainder method).
create or replace function public.review_percentages(c int[])
returns int[] language sql immutable as $$
  with t as (select i, c[i] as n from generate_series(1, 4) i),
       s as (select sum(n) as total from t),
       b as (select t.i, (100 * t.n) / s.total as base, (100 * t.n) % s.total as rem
             from t, s where s.total > 0),
       r as (select b.*, row_number() over (order by rem desc, i) as rn,
                    100 - sum(base) over () as leftover from b)
  select case when (select total from s) > 0
              then array(select base + case when rn <= leftover then 1 else 0 end from r order by i)
              else array[0, 0, 0, 0] end;
$$;

-- The winning tier: most votes wins. On a tie, the tied tier whose voters gave the higher average
-- rating wins. If that is also equal, the higher tier wins. No votes means no verdict (no row).
create or replace function public.review_pick(c int[], a numeric[])
returns table (final_tier int, tie_status text) language sql immutable as $$
  with t as (select i as tier, c[i] as n, coalesce(a[i], 0) as avg_rating from generate_series(1, 4) i),
       top as (select t.* from t where t.n = (select max(n) from t) and (select max(n) from t) > 0)
  select (select tier from top order by avg_rating desc, tier desc limit 1),
         case when (select count(*) from top) = 1 then 'clear'
              when (select count(*) from top where avg_rating = (select max(avg_rating) from top)) = 1 then 'tie_broken_by_rating'
              else 'tie_broken_by_order' end
  where exists (select 1 from top);
$$;

-- Internal view: every title with its live statistics. Not readable directly by the browser.
create or replace view public.review_overview as
select t.id, t.provider, t.provider_id, t.media_type, t.content_category, t.title, t.poster_path,
       t.backdrop_path, t.release_date, t.overview, t.created_at,
       coalesce(s.total_votes, 0) as total_votes,
       s.average_rating,
       coalesce(s.c1, 0) as tier_1_count, coalesce(s.c2, 0) as tier_2_count,
       coalesce(s.c3, 0) as tier_3_count, coalesce(s.c4, 0) as tier_4_count,
       (public.review_percentages(array[coalesce(s.c1, 0), coalesce(s.c2, 0), coalesce(s.c3, 0), coalesce(s.c4, 0)]))[1] as tier_1_percentage,
       (public.review_percentages(array[coalesce(s.c1, 0), coalesce(s.c2, 0), coalesce(s.c3, 0), coalesce(s.c4, 0)]))[2] as tier_2_percentage,
       (public.review_percentages(array[coalesce(s.c1, 0), coalesce(s.c2, 0), coalesce(s.c3, 0), coalesce(s.c4, 0)]))[3] as tier_3_percentage,
       (public.review_percentages(array[coalesce(s.c1, 0), coalesce(s.c2, 0), coalesce(s.c3, 0), coalesce(s.c4, 0)]))[4] as tier_4_percentage,
       w.final_tier, w.tie_status
from public.review_titles t
left join lateral (
  select count(*)::int as total_votes, round(avg(v.personal_rating), 2) as average_rating,
         (count(*) filter (where v.tier = 1))::int as c1, (count(*) filter (where v.tier = 2))::int as c2,
         (count(*) filter (where v.tier = 3))::int as c3, (count(*) filter (where v.tier = 4))::int as c4,
         avg(v.personal_rating) filter (where v.tier = 1) as a1, avg(v.personal_rating) filter (where v.tier = 2) as a2,
         avg(v.personal_rating) filter (where v.tier = 3) as a3, avg(v.personal_rating) filter (where v.tier = 4) as a4
  from public.review_votes v where v.content_id = t.id
) s on true
left join lateral public.review_pick(
  array[coalesce(s.c1, 0), coalesce(s.c2, 0), coalesce(s.c3, 0), coalesce(s.c4, 0)],
  array[s.a1, s.a2, s.a3, s.a4]) w on true;

revoke all on public.review_overview from anon, authenticated;

-- Lists for the Reviews home page. sort: recent | most_voted | top_rated | must_watch
create or replace function public.review_list(
  p_category text default null, p_sort text default 'recent',
  p_limit integer default 12, p_offset integer default 0, p_min_votes integer default 3)
returns setof public.review_overview language plpgsql stable security definer set search_path = public as $$
begin
  if p_category is not null and p_category not in ('movie', 'tv_series', 'anime') then raise exception 'Invalid category'; end if;
  if p_sort not in ('recent', 'most_voted', 'top_rated', 'must_watch') then raise exception 'Invalid sort'; end if;
  p_limit := least(greatest(coalesce(p_limit, 12), 1), 50);
  p_offset := greatest(coalesce(p_offset, 0), 0);
  return query
    select o.* from public.review_overview o
    where (p_category is null or o.content_category = p_category)
      and case p_sort when 'top_rated' then o.total_votes >= greatest(coalesce(p_min_votes, 3), 1)
                      when 'must_watch' then o.final_tier >= 3
                      when 'most_voted' then o.total_votes > 0
                      else true end
    order by case when p_sort = 'recent' then o.created_at end desc,
             case when p_sort = 'most_voted' then o.total_votes end desc,
             case when p_sort = 'top_rated' then o.average_rating end desc,
             case when p_sort = 'must_watch' then o.total_votes end desc,
             o.total_votes desc, o.created_at desc
    limit p_limit offset p_offset;
end;
$$;

create or replace function public.review_get(p_media_type text, p_provider_id bigint)
returns setof public.review_overview language sql stable security definer set search_path = public as $$
  select o.* from public.review_overview o
  where o.provider = 'tmdb' and o.media_type = p_media_type and o.provider_id = p_provider_id;
$$;

-- For search results: which of these titles already have a page (up to 50 at a time)?
create or replace function public.review_lookup(p_media text[], p_ids bigint[])
returns setof public.review_overview language sql stable security definer set search_path = public as $$
  select o.* from public.review_overview o
  join (select * from unnest(p_media[1:50], p_ids[1:50]) as k(m, i)) k
    on o.media_type = k.m and o.provider_id = k.i and o.provider = 'tmdb';
$$;

-- "My reviews": the signed-in person's own votes, with the community verdict next to them.
create or replace function public.review_my(p_limit integer default 20, p_offset integer default 0)
returns table (id uuid, provider_id bigint, media_type text, content_category text, title text, poster_path text,
               release_date date, total_votes integer, average_rating numeric, final_tier integer,
               my_rating integer, my_tier integer, voted_at timestamptz)
language sql stable security definer set search_path = public as $$
  select o.id, o.provider_id, o.media_type, o.content_category, o.title, o.poster_path, o.release_date,
         o.total_votes, o.average_rating, o.final_tier, v.personal_rating::int, v.tier::int, v.updated_at
  from public.review_votes v join public.review_overview o on o.id = v.content_id
  where v.user_id = auth.uid()
  order by v.updated_at desc
  limit least(greatest(coalesce(p_limit, 20), 1), 50) offset greatest(coalesce(p_offset, 0), 0);
$$;

-- Server-only: create the page, or return the existing one if somebody else just created it.
create or replace function public.create_review_title(
  p_user uuid, p_provider_id bigint, p_media_type text, p_category text, p_title text,
  p_poster text, p_backdrop text, p_release date, p_overview text)
returns table (id uuid, created boolean) language plpgsql security definer set search_path = public as $$
declare v uuid;
begin
  insert into public.review_titles as r (provider, provider_id, media_type, content_category, title, poster_path,
                                          backdrop_path, release_date, overview, created_by)
  values ('tmdb', p_provider_id, p_media_type, p_category, left(trim(p_title), 300), p_poster, p_backdrop, p_release,
          left(p_overview, 1000), p_user)
  on conflict (provider, provider_id, media_type) do nothing
  returning r.id into v;
  if v is not null then return query select v, true; return; end if;
  return query select t.id, false from public.review_titles t
    where t.provider = 'tmdb' and t.provider_id = p_provider_id and t.media_type = p_media_type;
end;
$$;

-- Server-only: keep stored title details fresh (TMDB asks that cached data is not kept for over 6 months).
create or replace function public.refresh_review_title(
  p_media_type text, p_provider_id bigint, p_title text, p_poster text, p_backdrop text, p_release date, p_overview text)
returns boolean language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  update public.review_titles set title = left(trim(p_title), 300), poster_path = p_poster, backdrop_path = p_backdrop,
         release_date = p_release, overview = left(p_overview, 1000), metadata_refreshed_at = now()
  where provider = 'tmdb' and media_type = p_media_type and provider_id = p_provider_id
    and metadata_refreshed_at < now() - interval '90 days';
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

revoke execute on function public.save_review_vote(uuid, integer, integer) from public, anon, authenticated;
revoke execute on function public.review_list(text, text, integer, integer, integer) from public, anon, authenticated;
revoke execute on function public.review_get(text, bigint) from public, anon, authenticated;
revoke execute on function public.review_lookup(text[], bigint[]) from public, anon, authenticated;
revoke execute on function public.review_my(integer, integer) from public, anon, authenticated;
revoke execute on function public.create_review_title(uuid, bigint, text, text, text, text, text, date, text) from public, anon, authenticated;
revoke execute on function public.refresh_review_title(text, bigint, text, text, text, date, text) from public, anon, authenticated;
grant execute on function public.save_review_vote(uuid, integer, integer) to authenticated;
grant execute on function public.review_list(text, text, integer, integer, integer) to anon, authenticated;
grant execute on function public.review_get(text, bigint) to anon, authenticated;
grant execute on function public.review_lookup(text[], bigint[]) to anon, authenticated;
grant execute on function public.review_my(integer, integer) to authenticated;
grant execute on function public.create_review_title(uuid, bigint, text, text, text, text, text, date, text) to service_role;
grant execute on function public.refresh_review_title(text, bigint, text, text, text, date, text) to service_role;


-- =====================================================================
-- SyncFlix database, part 9: reports, admin moderation, watch progress
-- =====================================================================

-- Admin flag. People cannot change it themselves: the browser may update only username and avatar colour.
-- To make someone an admin, run in the SQL Editor:  update public.profiles set is_admin = true where username = 'your_username';
alter table public.profiles add column if not exists is_admin boolean not null default false;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select p.is_admin from public.profiles p where p.id = auth.uid()), false);
$$;

-- Reports about a video link (copyright, illegal content, broken video, other). Anyone can report;
-- only admins can read or act on them.
create table if not exists public.media_reports (
  id uuid primary key default gen_random_uuid(),
  link_id uuid references public.drive_links (id) on delete set null,
  link_title text not null default '' check (char_length(link_title) <= 300),
  reported_by uuid references public.profiles (id) on delete set null,
  reason text not null check (reason in ('copyright', 'illegal', 'broken', 'other')),
  description text not null default '' check (char_length(description) <= 1000),
  status text not null default 'open' check (status in ('open', 'actioned', 'dismissed')),
  created_at timestamptz not null default now(),
  resolved_by uuid references public.profiles (id) on delete set null,
  resolved_at timestamptz
);

create index if not exists media_reports_status_idx on public.media_reports (status, created_at desc);
create index if not exists media_reports_link_idx on public.media_reports (link_id);

alter table public.media_reports enable row level security;
revoke all on public.media_reports from anon, authenticated;

-- Server only: file a report for the link that owns this secret token.
create or replace function public.create_media_report(p_token text, p_reporter uuid, p_reason text, p_description text)
returns uuid language plpgsql security definer set search_path = public as $$
declare l public.drive_links; new_id uuid;
begin
  select * into l from public.drive_links where token = p_token and status = 'active';
  if not found then raise exception 'Video link not found'; end if;
  insert into public.media_reports (link_id, link_title, reported_by, reason, description)
  values (l.id, left(l.title, 300), p_reporter, p_reason, left(coalesce(p_description, ''), 1000))
  returning id into new_id;
  return new_id;
end;
$$;

create or replace function public.admin_list_reports(p_status text default 'open', p_limit integer default 50, p_offset integer default 0)
returns table (id uuid, link_id uuid, link_title text, owner_username text, link_status text, reason text,
               description text, status text, created_at timestamptz, reports_for_link bigint)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  return query
    select r.id, r.link_id, r.link_title, p.username, l.status, r.reason, r.description, r.status, r.created_at,
           (select count(*) from public.media_reports x where x.link_id = r.link_id and x.status = 'open')
    from public.media_reports r
    left join public.drive_links l on l.id = r.link_id
    left join public.profiles p on p.id = l.owner_id
    where r.status = p_status
    order by r.created_at desc
    limit least(greatest(coalesce(p_limit, 50), 1), 100) offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

-- action: 'remove' (stops the link working and closes every open report about it) or 'dismiss'
create or replace function public.admin_resolve_report(p_report uuid, p_action text)
returns void language plpgsql security definer set search_path = public as $$
declare r public.media_reports;
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  if p_action not in ('remove', 'dismiss') then raise exception 'Unknown action'; end if;
  select * into r from public.media_reports where id = p_report;
  if not found then raise exception 'Report not found'; end if;
  if p_action = 'remove' then
    if r.link_id is not null then
      update public.drive_links set status = 'revoked' where id = r.link_id;
      update public.media_reports set status = 'actioned', resolved_by = auth.uid(), resolved_at = now()
        where link_id = r.link_id and status = 'open';
    else
      update public.media_reports set status = 'actioned', resolved_by = auth.uid(), resolved_at = now() where id = p_report;
    end if;
  else
    update public.media_reports set status = 'dismissed', resolved_by = auth.uid(), resolved_at = now() where id = p_report;
  end if;
end;
$$;

create or replace function public.admin_list_links(p_limit integer default 50, p_offset integer default 0)
returns table (id uuid, owner_username text, title text, size_bytes bigint, source text, status text,
               created_at timestamptz, open_reports bigint)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  return query
    select l.id, p.username, l.title, l.size_bytes, l.source, l.status, l.created_at,
           (select count(*) from public.media_reports x where x.link_id = l.id and x.status = 'open')
    from public.drive_links l join public.profiles p on p.id = l.owner_id
    order by l.created_at desc
    limit least(greatest(coalesce(p_limit, 50), 1), 100) offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

-- Admin: switch any link off (revoked) or back on (active), or delete it completely.
create or replace function public.admin_set_link_status(p_link uuid, p_status text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  if p_status not in ('active', 'revoked') then raise exception 'Unknown status'; end if;
  update public.drive_links set status = p_status where id = p_link;
end;
$$;

create or replace function public.admin_delete_link(p_link uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  delete from public.drive_links where id = p_link;
end;
$$;

-- Where each signed-in person stopped watching (per device-independent key, e.g. "link:<id>").
create table if not exists public.watch_progress (
  user_id uuid not null references public.profiles (id) on delete cascade,
  source_key text not null check (char_length(source_key) between 1 and 200),
  position_seconds real not null check (position_seconds >= 0),
  duration_seconds real check (duration_seconds is null or duration_seconds >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, source_key)
);

alter table public.watch_progress enable row level security;
revoke all on public.watch_progress from anon, authenticated;
grant select on public.watch_progress to authenticated;

drop policy if exists "Read own progress" on public.watch_progress;
create policy "Read own progress" on public.watch_progress for select to authenticated using (user_id = auth.uid());

create or replace function public.save_watch_progress(p_key text, p_position real, p_duration real default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if p_key is null or char_length(p_key) not between 1 and 200 then raise exception 'Invalid key'; end if;
  if p_position is null or p_position < 0 or p_position > 1000000 then raise exception 'Invalid position'; end if;
  if not public.hit_rate_limit('progress:' || auth.uid()::text, 60, 60) then raise exception 'Saving too fast'; end if;
  insert into public.watch_progress (user_id, source_key, position_seconds, duration_seconds)
  values (auth.uid(), p_key, p_position, p_duration)
  on conflict (user_id, source_key) do update
    set position_seconds = excluded.position_seconds, duration_seconds = excluded.duration_seconds, updated_at = now();
end;
$$;

revoke execute on function public.is_admin() from public, anon;
revoke execute on function public.create_media_report(text, uuid, text, text) from public, anon, authenticated;
revoke execute on function public.admin_list_reports(text, integer, integer) from public, anon;
revoke execute on function public.admin_resolve_report(uuid, text) from public, anon;
revoke execute on function public.admin_list_links(integer, integer) from public, anon;
revoke execute on function public.admin_set_link_status(uuid, text) from public, anon;
revoke execute on function public.admin_delete_link(uuid) from public, anon;
revoke execute on function public.save_watch_progress(text, real, real) from public, anon;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.create_media_report(text, uuid, text, text) to service_role;
grant execute on function public.admin_list_reports(text, integer, integer) to authenticated;
grant execute on function public.admin_resolve_report(uuid, text) to authenticated;
grant execute on function public.admin_list_links(integer, integer) to authenticated;
grant execute on function public.admin_set_link_status(uuid, text) to authenticated;
grant execute on function public.admin_delete_link(uuid) to authenticated;
grant execute on function public.save_watch_progress(text, real, real) to authenticated;


-- Who may watch a video link: 'unlisted' = anyone who has the secret link (needed for watch rooms and sharing);
-- 'private' = only the owner, after logging in. Links made before this update stay 'unlisted'.
alter table public.drive_links add column if not exists visibility text not null default 'unlisted'
  check (visibility in ('unlisted', 'private'));

create or replace function public.set_link_visibility(p_link uuid, p_visibility text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if p_visibility not in ('unlisted', 'private') then raise exception 'Unknown visibility'; end if;
  update public.drive_links set visibility = p_visibility where id = p_link and owner_id = auth.uid();
  if not found then raise exception 'Link not found'; end if;
end;
$$;

revoke execute on function public.set_link_visibility(uuid, text) from public, anon;
grant execute on function public.set_link_visibility(uuid, text) to authenticated;

-- MKV videos can now be linked: allow the matroska type in the list of accepted video types.
alter table public.drive_links drop constraint if exists drive_links_mime_type_check;
alter table public.drive_links add constraint drive_links_mime_type_check
  check (mime_type in ('video/mp4', 'video/webm', 'video/x-matroska'));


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
