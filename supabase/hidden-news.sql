-- Pantoufa: admin-hidden News posts.
-- The admin can hide any MAL news post from the in-app News feed for EVERY
-- user (unwanted / 18+ content the automatic filter missed).
-- Everyone may read the list (the app filters it out); only the admin email may
-- add or remove rows. Keep the email in sync with ADMIN_EMAILS in lib/presence.ts.

begin;

create table if not exists public.hidden_news (
  post_id bigint primary key,           -- MAL news post id
  title text,                           -- headline at hide time (for reference)
  hidden_at timestamptz not null default now()
);

alter table public.hidden_news enable row level security;

drop policy if exists "hidden_news readable by all" on public.hidden_news;
create policy "hidden_news readable by all" on public.hidden_news
  for select to anon, authenticated using (true);

drop policy if exists "hidden_news admin insert" on public.hidden_news;
create policy "hidden_news admin insert" on public.hidden_news
  for insert to authenticated
  with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'zlabia66@gmail.com');

drop policy if exists "hidden_news admin delete" on public.hidden_news;
create policy "hidden_news admin delete" on public.hidden_news
  for delete to authenticated
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'zlabia66@gmail.com');

grant select on public.hidden_news to anon, authenticated;
grant insert, delete on public.hidden_news to authenticated;

commit;
