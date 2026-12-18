// INWENTARYZACJA RM, protokoły w chmurze (od v37, 18.12.2026)
// Po wygenerowaniu PDF plik idzie do bazy biura (Supabase, to samo konto co Zadania RM).
// Bez internetu PDF czeka w telefonie (osobna baza IndexedDB) i wysyła się sam, gdy wróci zasięg.
// Menedżer (Rafał) widzi na ekranie startowym protokoły całego zespołu i pobiera PDF.
// Bez logowania aplikacja działa jak wcześniej, tylko lokalnie.
(function () {
  const BUCKET = 'inwentaryzacja-pdf';
  const cfg = window.RM_CONFIG || {};
  const el = (id) => document.getElementById(id);
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dataPL = (iso) => { if (!iso) return ''; const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}.${m}.${y}`; };
  const kiedy = (ts) => { const d = new Date(ts); return d.toLocaleDateString('pl-PL') + ' ' + d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' }); };
  const info = (t) => { if (typeof toast === 'function') toast(t); };

  const dostepna = !!(cfg.supabaseUrl && window.supabase && window.supabase.createClient);
  const sb = dostepna ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'inw-rm-auth' }
  }) : null;

  let user = null;
  let profil = null;     // { id, imie, rola }
  let lista = [];
  let kanal = null;

  // ---------- kolejka do wysłania (osobna baza, żeby nie ruszać protokołów) ----------
  let kdb = null;
  function kolejkaDb() {
    if (kdb) return Promise.resolve(kdb);
    return new Promise((res, rej) => {
      const r = indexedDB.open('inwentaryzacja-rm-kolejka', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('pdf', { keyPath: 'protokol_id' });
      r.onsuccess = () => { kdb = r.result; res(kdb); };
      r.onerror = () => rej(r.error);
    });
  }
  async function kolejka(tryb, fn) {
    const d = await kolejkaDb();
    return new Promise((res, rej) => {
      const tx = d.transaction('pdf', tryb);
      const wynik = fn(tx.objectStore('pdf'));
      tx.oncomplete = () => res(wynik && 'result' in wynik ? wynik.result : undefined);
      tx.onerror = () => rej(tx.error);
    });
  }
  const doKolejki = (w) => kolejka('readwrite', s => s.put(w));
  const zKolejki = (id) => kolejka('readwrite', s => s.delete(id));
  const calaKolejka = () => kolejka('readonly', s => s.getAll());

  // ---------- logowanie ----------
  async function wczytajProfil() {
    try {
      const { data, error } = await sb.from('profile').select('id, imie, rola, aktywny').eq('id', user.id).maybeSingle();
      if (error) throw error;
      if (!data || !data.aktywny) throw new Error('To konto nie jest aktywne w zespole RM.');
      profil = data;
      localStorage.setItem('inw-rm-profil', JSON.stringify(data));
    } catch (e) {
      // bez internetu bierzemy ostatnio zapamiętany profil
      const z = JSON.parse(localStorage.getItem('inw-rm-profil') || 'null');
      if (z && z.id === user.id) profil = z; else throw e;
    }
  }

  async function init() {
    if (!dostepna) { el('chmura-card').hidden = true; return; }
    try {
      const { data } = await sb.auth.getSession();
      user = data.session?.user || null;
      if (user) await wczytajProfil();
    } catch (e) { console.warn('chmura init', e); user = null; profil = null; }
    render();
    if (user) { wyslijZaleglosci(); odswiez(); nasluchuj(); }
    window.addEventListener('online', () => { if (user) { wyslijZaleglosci(); odswiez(); } });
  }

  async function zaloguj(email, haslo) {
    const { data, error } = await sb.auth.signInWithPassword({ email: email.trim().toLowerCase(), password: haslo });
    if (error) throw new Error(/invalid/i.test(error.message) ? 'Zły e-mail albo hasło' : error.message);
    user = data.user;
    await wczytajProfil();
    render(); wyslijZaleglosci(); odswiez(); nasluchuj();
  }

  async function wyloguj() {
    if (!confirm('Wylogować? Protokoły w telefonie zostają, tylko przestaną iść do biura.')) return;
    try { await sb.auth.signOut(); } catch (e) {}
    if (kanal) { sb.removeChannel(kanal); kanal = null; }
    user = null; profil = null; lista = [];
    localStorage.removeItem('inw-rm-profil');
    render();
  }

  // ---------- wysyłka ----------
  async function wyslijJeden(w) {
    const sciezka = `${user.id}/${w.protokol_id}.pdf`;
    const { error: eUp } = await sb.storage.from(BUCKET).upload(sciezka, w.blob, { contentType: 'application/pdf', upsert: true });
    if (eUp) throw eUp;
    const wiersz = {
      protokol_id: w.protokol_id, osoba: user.id, typ: w.typ, adres: w.adres || '', data: w.data || null,
      najemca: w.najemca || '', plik: sciezka, nazwa_pliku: w.nazwa_pliku, rozmiar: w.blob.size,
      zmieniono: new Date().toISOString()
    };
    const { error: eDb } = await sb.from('inwentaryzacje').upsert(wiersz, { onConflict: 'protokol_id' });
    if (eDb) throw eDb;
  }

  let wysylam = false;
  async function wyslijZaleglosci() {
    if (!user || wysylam) return;
    wysylam = true;
    try {
      const wszystkie = await calaKolejka();
      for (const w of wszystkie) {
        try { await wyslijJeden(w); await zKolejki(w.protokol_id); }
        catch (e) { console.warn('wysyłka później', e); break; }
      }
    } finally { wysylam = false; renderKolejka(); }
  }

  // wołane z app.js po wygenerowaniu PDF; zwraca tekst statusu do okienka „PDF gotowy”
  async function wyslij(blob, nazwa, inv) {
    if (!dostepna) return '';
    if (!user) return 'Nie jesteś zalogowana/y, PDF nie poszedł do biura. Zaloguj się na ekranie startowym.';
    const najemcy = (inv.najemcy || []).map(n => n.imie || n.nazwa || '').filter(Boolean).join(', ');
    const w = { protokol_id: inv.id, typ: inv.typ, adres: inv.adres, data: inv.data, najemca: najemcy, nazwa_pliku: nazwa, blob, dodano: Date.now() };
    await doKolejki(w);
    try {
      await wyslijJeden(w);
      await zKolejki(w.protokol_id);
      renderKolejka(); odswiez();
      return '☁️ Wysłane do biura, Rafał widzi protokół u siebie.';
    } catch (e) {
      console.warn(e);
      renderKolejka();
      return '⏳ Brak połączenia z biurem, PDF czeka w telefonie i wyśle się sam, gdy wróci internet.';
    }
  }

  // ---------- lista i pobieranie ----------
  async function odswiez() {
    if (!user) return;
    try {
      const { data, error } = await sb.from('inwentaryzacje')
        .select('id, protokol_id, osoba, typ, adres, data, najemca, plik, nazwa_pliku, rozmiar, zmieniono, profile:osoba(imie)')
        .order('zmieniono', { ascending: false }).limit(200);
      if (error) throw error;
      lista = data || [];
      renderLista();
    } catch (e) {
      console.warn(e);
      el('chmura-lista').innerHTML = `<div class="chmura-pusto">Nie udało się wczytać listy (${esc(e.message || e)}). Sprawdź internet.</div>`;
    }
  }

  async function pobierz(id) {
    const p = lista.find(x => x.id === id); if (!p) return;
    info('Pobieram PDF…');
    try {
      const { data, error } = await sb.storage.from(BUCKET).download(p.plik);
      if (error) throw error;
      const url = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url; a.download = p.nazwa_pliku || 'Protokol.pdf';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      info('Nie udało się pobrać: ' + (e.message || e));
    }
  }

  async function usun(id) {
    const p = lista.find(x => x.id === id); if (!p) return;
    if (!confirm(`Usunąć z chmury protokół ${p.typ}, ${p.adres || 'bez adresu'}? W telefonie osoby, która go robiła, zostaje.`)) return;
    try {
      const { error: e1 } = await sb.storage.from(BUCKET).remove([p.plik]); if (e1) throw e1;
      const { error: e2 } = await sb.from('inwentaryzacje').delete().eq('id', id); if (e2) throw e2;
      info('Usunięto z chmury'); odswiez();
    } catch (e) { info('Nie udało się usunąć: ' + (e.message || e)); }
  }

  function nasluchuj() {
    if (kanal || !sb) return;
    try {
      kanal = sb.channel('inwentaryzacje-zmiany')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'inwentaryzacje' }, () => odswiez())
        .subscribe();
    } catch (e) { console.warn('realtime', e); }
  }

  // ---------- ekran ----------
  function render() {
    const zal = !!(user && profil);
    el('chmura-wylogowany').hidden = zal;
    el('chmura-zalogowany').hidden = !zal;
    if (zal) {
      const admin = profil.rola === 'admin';
      el('chmura-kto').textContent = profil.imie || user.email;
      el('chmura-opis').textContent = admin
        ? 'Widzisz protokoły całego zespołu. Kliknij „Pobierz”, żeby mieć PDF u siebie.'
        : 'Każdy wygenerowany PDF idzie sam do biura. Tu widzisz, co już doszło.';
      renderKolejka();
      if (!lista.length) el('chmura-lista').innerHTML = '<div class="chmura-pusto">Wczytuję…</div>';
    }
  }

  async function renderKolejka() {
    const box = el('chmura-kolejka'); if (!box) return;
    let n = 0;
    try { n = (await calaKolejka()).length; } catch (e) {}
    box.hidden = !n;
    box.innerHTML = n ? `⏳ ${n} ${n === 1 ? 'protokół czeka' : 'protokoły czekają'} na wysłanie <button class="btn btn-sm btn-secondary" type="button" id="chmura-ponow">Wyślij teraz</button>` : '';
    const b = el('chmura-ponow'); if (b) b.onclick = () => wyslijZaleglosci();
  }

  function renderLista() {
    const wrap = el('chmura-lista');
    const admin = profil && profil.rola === 'admin';
    el('chmura-licznik').textContent = lista.length;
    if (!lista.length) {
      wrap.innerHTML = `<div class="chmura-pusto">${admin ? 'Jeszcze nikt nie wysłał protokołu.' : 'Jeszcze nic nie wysłano. PDF idzie do biura sam po wygenerowaniu.'}</div>`;
      return;
    }
    wrap.innerHTML = lista.map(p => {
      const kto = p.profile?.imie || '';
      const mb = p.rozmiar ? ` • ${(p.rozmiar / 1048576).toFixed(1).replace('.', ',')} MB` : '';
      return `
      <div class="list-item">
        <div style="flex:1; min-width:0">
          <div class="adres">${esc(p.adres || '(brak adresu)')}</div>
          <div class="meta">${p.data ? dataPL(p.data) + ' • ' : ''}${p.najemca ? esc(p.najemca) + ' • ' : ''}${admin && kto ? 'robił(a): ' + esc(kto) + ' • ' : ''}wysłane ${kiedy(p.zmieniono)}${mb}</div>
        </div>
        <span class="badge ${p.typ === 'WPIS' ? 'wpis' : 'wypis'}">${p.typ}</span>
        <button class="btn btn-sm btn-primary" type="button" data-pobierz="${p.id}">⬇ Pobierz</button>
        ${admin ? `<button class="delete-archive" type="button" title="Usuń z chmury" data-usun="${p.id}">🗑️</button>` : ''}
      </div>`;
    }).join('');
    wrap.querySelectorAll('[data-pobierz]').forEach(b => b.onclick = () => pobierz(b.dataset.pobierz));
    wrap.querySelectorAll('[data-usun]').forEach(b => b.onclick = () => usun(b.dataset.usun));
  }

  function podepnij() {
    el('chmura-btn-zaloguj').onclick = () => { el('chmura-login-blad').textContent = ''; el('chmura-login').showModal(); };
    el('chmura-login-anuluj').onclick = () => el('chmura-login').close();
    el('chmura-login-form').onsubmit = async (e) => {
      e.preventDefault();
      const btn = el('chmura-login-ok'); btn.disabled = true; btn.textContent = 'Loguję…';
      try {
        await zaloguj(el('chmura-email').value, el('chmura-haslo').value);
        el('chmura-login').close(); el('chmura-haslo').value = '';
        info('Zalogowano, protokoły będą szły do biura');
      } catch (err) { el('chmura-login-blad').textContent = err.message || String(err); }
      finally { btn.disabled = false; btn.textContent = 'Zaloguj'; }
    };
    el('chmura-btn-wyloguj').onclick = wyloguj;
    el('chmura-btn-odswiez').onclick = () => { odswiez(); wyslijZaleglosci(); };
  }

  window.Chmura = {
    wyslij,
    naStart() { if (user) { odswiez(); wyslijZaleglosci(); } }  // wołane przy powrocie na ekran startowy
  };

  let wystartowala = false;
  function start() { if (wystartowala) return; wystartowala = true; podepnij(); init(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
