-- Pantoufa: anime content filter (hide unwanted / 18+ anime).
--  • user_hidden_anime — each user's personal hidden list (RLS: own rows only).
--  • hidden_anime      — admin-hidden anime, hidden for EVERY user. Everyone
--    reads it; only the admin email may write. Keep the email in sync with
--    ADMIN_EMAILS in lib/presence.ts.
-- Keys are lib/history animeTitleKey(title). App side: lib/contentFilter.ts.

begin;

create table if not exists public.user_hidden_anime (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title_key text not null,
  title text,
  image text,
  hidden_at timestamptz not null default now(),
  primary key (user_id, title_key)
);

alter table public.user_hidden_anime enable row level security;

drop policy if exists "user_hidden_anime own select" on public.user_hidden_anime;
create policy "user_hidden_anime own select" on public.user_hidden_anime
  for select to authenticated using (user_id = auth.uid());
drop policy if exists "user_hidden_anime own insert" on public.user_hidden_anime;
create policy "user_hidden_anime own insert" on public.user_hidden_anime
  for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "user_hidden_anime own update" on public.user_hidden_anime;
create policy "user_hidden_anime own update" on public.user_hidden_anime
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "user_hidden_anime own delete" on public.user_hidden_anime;
create policy "user_hidden_anime own delete" on public.user_hidden_anime
  for delete to authenticated using (user_id = auth.uid());

grant select, insert, update, delete on public.user_hidden_anime to authenticated;

create table if not exists public.hidden_anime (
  title_key text primary key,
  title text,
  image text,
  hidden_at timestamptz not null default now()
);

alter table public.hidden_anime enable row level security;

drop policy if exists "hidden_anime readable by all" on public.hidden_anime;
create policy "hidden_anime readable by all" on public.hidden_anime
  for select to anon, authenticated using (true);
drop policy if exists "hidden_anime admin insert" on public.hidden_anime;
create policy "hidden_anime admin insert" on public.hidden_anime
  for insert to authenticated
  with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'zlabia66@gmail.com');
drop policy if exists "hidden_anime admin delete" on public.hidden_anime;
create policy "hidden_anime admin delete" on public.hidden_anime
  for delete to authenticated
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'zlabia66@gmail.com');

grant select on public.hidden_anime to anon, authenticated;
grant insert, delete on public.hidden_anime to authenticated;

commit;
