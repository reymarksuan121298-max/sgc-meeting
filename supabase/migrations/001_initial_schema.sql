-- ZoomAlt Initial Schema
-- Creates `rooms` and `room_messages` tables with Row Level Security (RLS).

create extension if not exists pgcrypto;

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  title text not null,
  host_id text not null,
  passcode_hash text,
  is_locked boolean not null default false,
  ended_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_rooms_code on public.rooms (code);

create table if not exists public.room_messages (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  sender_id text not null,
  sender_name text not null,
  content text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_room_messages_room_created
  on public.room_messages (room_id, created_at asc);

alter table public.rooms enable row level security;
alter table public.room_messages enable row level security;

-- Demo-mode policies allowing anonymous clients to create, inspect, update, and chat in rooms.
-- Production hardening note:
--   In production, bind `host_id` / `sender_id` to `auth.uid()::text`, restrict `rooms` UPDATE
--   to `auth.uid()::text = host_id`, and validate room membership & passcode checks via an Edge
--   Function or Postgres RPC rather than exposing `passcode_hash` over direct SELECT.

drop policy if exists "rooms_demo_select" on public.rooms;
create policy "rooms_demo_select"
  on public.rooms for select
  to anon, authenticated
  using (true);

drop policy if exists "rooms_demo_insert" on public.rooms;
create policy "rooms_demo_insert"
  on public.rooms for insert
  to anon, authenticated
  with check (true);

drop policy if exists "rooms_demo_update" on public.rooms;
create policy "rooms_demo_update"
  on public.rooms for update
  to anon, authenticated
  using (true)
  with check (true);

drop policy if exists "room_messages_demo_select" on public.room_messages;
create policy "room_messages_demo_select"
  on public.room_messages for select
  to anon, authenticated
  using (true);

drop policy if exists "room_messages_demo_insert" on public.room_messages;
create policy "room_messages_demo_insert"
  on public.room_messages for insert
  to anon, authenticated
  with check (true);
