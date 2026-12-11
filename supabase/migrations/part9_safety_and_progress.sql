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
