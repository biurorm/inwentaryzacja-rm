-- INWENTARYZACJA RM, v39 (18.12.2026): JEDEN WSPÓLNY PROTOKÓŁ
-- Rafał i Aneta poprawiają ten sam protokół (zmiany wracają do biura), plik zostaje w folderze autora.
-- Zapamiętujemy, kto zmienił ostatni (ostrzeżenie, gdy dwie osoby edytują naraz). Doradca dalej nic nie widzi.
-- Uruchom RAZ: Supabase > SQL Editor > New query > wklej całość > Run.

alter table public.inwentaryzacje add column if not exists zmienil uuid;
alter table public.inwentaryzacje add column if not exists zmienil_imie text not null default '';

create policy inwentaryzacje_zmiana_zespol on public.inwentaryzacje for update to authenticated
  using (public.moja_rola() in ('admin', 'asystentka'))
  with check (public.moja_rola() in ('admin', 'asystentka'));

create policy inw_pdf_dodanie_zespol on storage.objects for insert to authenticated
  with check (bucket_id = 'inwentaryzacja-pdf' and public.moja_rola() in ('admin', 'asystentka'));

create policy inw_pdf_zmiana_zespol on storage.objects for update to authenticated
  using (bucket_id = 'inwentaryzacja-pdf' and public.moja_rola() in ('admin', 'asystentka'));
