create table public.quayline_notes (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  note text not null check (char_length(note) between 1 and 500)
);
alter table public.quayline_notes enable row level security;
revoke all on public.quayline_notes from anon, public, authenticated;
grant select, insert, update, delete on public.quayline_notes to authenticated;
create policy own_notes on public.quayline_notes for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
