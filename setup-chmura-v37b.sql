-- INWENTARYZACJA RM, v37b (18.12.2026): menedżer i asystentka widzą WSZYSTKIE protokoły biura
-- (Rafał widzi Anety, Aneta widzi Rafała). Doradca (Natalia) dalej nie widzi. Zmieniać i usuwać dalej: autor albo menedżer.
-- Uruchom RAZ po setup-chmura.sql: Supabase > SQL Editor > New query > wklej całość > Run.

create policy inwentaryzacje_odczyt_zespol on public.inwentaryzacje for select to authenticated
  using (public.moja_rola() in ('admin', 'asystentka'));

create policy inw_pdf_odczyt_zespol on storage.objects for select to authenticated
  using (bucket_id = 'inwentaryzacja-pdf' and public.moja_rola() in ('admin', 'asystentka'));
