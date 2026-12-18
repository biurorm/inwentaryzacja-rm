-- INWENTARYZACJA RM, protokoły w chmurze (v37, 18.12.2026)
-- Ta sama baza i te same konta co Zadania RM (projekt Supabase zadania-rm).
-- Uruchom RAZ: Supabase > SQL Editor > New query > wklej całość > Run.
-- Korzysta z funkcji w_zespole() i czy_admin() z setup.sql Zadań.
-- Zasada: każdy widzi swoje protokoły, menedżer (admin, Rafał) widzi wszystkie, otwiera je i pobiera PDF.
-- Do biura idzie każdy zapisany protokół (dane ze zdjęciami jako plik .json), a po wygenerowaniu także PDF.

create table if not exists public.inwentaryzacje (
  id uuid primary key default gen_random_uuid(),
  protokol_id text not null unique,            -- id protokołu z telefonu; nowy PDF tego samego protokołu nadpisuje stary
  osoba uuid not null default auth.uid() references public.profile(id) on delete cascade,
  typ text not null check (typ in ('WPIS', 'WYPIS')),
  adres text not null default '',
  data date,
  najemca text not null default '',
  pozycji integer not null default 0,
  plik_dane text,                              -- cały protokół ze zdjęciami: <osoba>/<protokol_id>.json
  plik text,                                   -- PDF, gdy wygenerowany: <osoba>/<protokol_id>.pdf
  nazwa_pliku text not null default 'Protokol.pdf',
  rozmiar integer,                             -- rozmiar PDF w bajtach
  pdf_kiedy timestamptz,
  utworzono timestamptz not null default now(),
  zmieniono timestamptz not null default now()
);
create index if not exists inwentaryzacje_zmieniono on public.inwentaryzacje (zmieniono desc);

alter table public.inwentaryzacje enable row level security;

create policy inwentaryzacje_wszystko on public.inwentaryzacje for all to authenticated
  using (public.w_zespole() and (osoba = auth.uid() or public.czy_admin()))
  with check (public.w_zespole() and (osoba = auth.uid() or public.czy_admin()));

-- projekt ma wyłączone "Automatically expose new tables", więc uprawnienia jawnie
grant select, insert, update, delete on public.inwentaryzacje to authenticated;

-- ===== PLIKI PROTOKOŁÓW: dane .json i PDF (prywatny schowek, tylko po zalogowaniu) =====
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('inwentaryzacja-pdf', 'inwentaryzacja-pdf', false, 52428800, array['application/pdf', 'application/json'])
on conflict (id) do nothing;

-- folder = id osoby, która wysłała; menedżer czyta i usuwa wszystko
create policy inw_pdf_odczyt on storage.objects for select to authenticated
  using (bucket_id = 'inwentaryzacja-pdf' and public.w_zespole()
         and ((storage.foldername(name))[1] = auth.uid()::text or public.czy_admin()));
create policy inw_pdf_dodanie on storage.objects for insert to authenticated
  with check (bucket_id = 'inwentaryzacja-pdf' and public.w_zespole()
              and (storage.foldername(name))[1] = auth.uid()::text);
create policy inw_pdf_zmiana on storage.objects for update to authenticated
  using (bucket_id = 'inwentaryzacja-pdf' and public.w_zespole()
         and (storage.foldername(name))[1] = auth.uid()::text);
create policy inw_pdf_usuniecie on storage.objects for delete to authenticated
  using (bucket_id = 'inwentaryzacja-pdf' and public.w_zespole()
         and ((storage.foldername(name))[1] = auth.uid()::text or public.czy_admin()));

-- zmiany na żywo (Aneta wyśle protokół, u Rafała lista odświeża się sama)
do $$ begin
  alter publication supabase_realtime add table public.inwentaryzacje;
exception when others then null; end $$;
