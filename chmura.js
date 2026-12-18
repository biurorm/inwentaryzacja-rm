// INWENTARYZACJA RM, protokoły w biurze (od v37, 18.12.2026)
// Po zalogowaniu (to samo konto co Zadania RM) KAŻDY protokół z telefonu idzie do bazy biura:
// dane ze zdjęciami jako plik .json (także w trakcie wypełniania), a po wygenerowaniu także PDF.
// Bez internetu nic nie ginie: dane czekają w telefonie, PDF w kolejce, i wysyłają się same, gdy wróci zasięg.
// Menedżer (Rafał) widzi na ekranie startowym protokoły całego zespołu: otwiera je u siebie i pobiera PDF.
// Kopia otwarta u menedżera nie wraca do biura (nie nadpisze pracy Anety).
// Bez logowania aplikacja działa jak wcześniej, tylko lokalnie.
(function () {
  const BUCKET = 'inwentaryzacja-pdf';
  const SYNC_CO_MS = 120000;           // w trakcie wypełniania wysyłka zmian najwyżej co 2 minuty
  const cfg = window.RM_CONFIG || {};
  const el = (id) => document.getElementById(id);
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dataPL = (iso) => { if (!iso) return ''; const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}.${m}.${y}`; };
  const kiedy = (ts) => { const d = new Date(ts); return d.toLocaleDateString('pl-PL') + ' ' + d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' }); };
  const info = (t) => { if (typeof toast === 'function') toast(t); };
  const najemcyTxt = (inv) => (inv.najemcy || []).map(n => n.imie || n.nazwa || '').filter(Boolean).join(', ');
  const pozycji = (inv) => { try { return countFilled(inv); } catch (e) { return 0; } };

  const dostepna = !!(cfg.supabaseUrl && window.supabase && window.supabase.createClient);
  const sb = dostepna ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'inw-rm-auth' }
  }) : null;

  let user = null;
  let profil = null;     // { id, imie, rola }
  let lista = [];
  let kanal = null;

  // co już poszło do biura: { id protokołu: updatedAt }
  const wyslane = () => { try { return JSON.parse(localStorage.getItem('inw-rm-wyslane') || '{}'); } catch (e) { return {}; } };
  const oznaczWyslane = (id, ts) => { const w = wyslane(); w[id] = ts; localStorage.setItem('inw-rm-wyslane', JSON.stringify(w)); };

  // ---------- kolejka PDF (osobna baza, żeby nie ruszać protokołów) ----------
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
      const z = JSON.parse(localStorage.getItem('inw-rm-profil') || 'null');   // bez internetu: ostatni profil
      if (z && z.id === user.id) profil = z; else throw e;
    }
  }

  function poZalogowaniu() {
    render(); synchronizuj(); odswiez(); nasluchuj();
  }

  async function init() {
    if (!dostepna) { el('chmura-card').hidden = true; return; }
    try {
      const { data } = await sb.auth.getSession();
      user = data.session?.user || null;
      if (user) await wczytajProfil();
    } catch (e) { console.warn('chmura init', e); user = null; profil = null; }
    render();
    if (user) poZalogowaniu();
    window.addEventListener('online', () => { if (user) { synchronizuj(); odswiez(); } });
    setInterval(() => { if (user) synchronizuj(); }, SYNC_CO_MS);
  }

  async function zaloguj(email, haslo) {
    const { data, error } = await sb.auth.signInWithPassword({ email: email.trim().toLowerCase(), password: haslo });
    if (error) throw new Error(/invalid/i.test(error.message) ? 'Zły e-mail albo hasło' : error.message);
    user = data.user;
    await wczytajProfil();
    poZalogowaniu();
  }

  async function wyloguj() {
    if (!confirm('Wylogować? Protokoły w telefonie zostają, tylko przestaną iść do biura.')) return;
    try { await sb.auth.signOut(); } catch (e) {}
    if (kanal) { sb.removeChannel(kanal); kanal = null; }
    user = null; profil = null; lista = [];
    localStorage.removeItem('inw-rm-profil');
    localStorage.removeItem('inw-rm-wyslane');
    render();
  }

  // ---------- wysyłka ----------
  async function zapiszWiersz(inv, dodatki) {
    const wiersz = {
      protokol_id: inv.id, osoba: user.id, typ: inv.typ === 'WYPIS' ? 'WYPIS' : 'WPIS', adres: inv.adres || '',
      data: inv.data || null, najemca: najemcyTxt(inv), pozycji: pozycji(inv),
      zmieniono: new Date().toISOString(), ...dodatki
    };
    const { error } = await sb.from('inwentaryzacje').upsert(wiersz, { onConflict: 'protokol_id' });
    if (error) throw error;
  }

  // cały protokół (ze zdjęciami) jako .json
  async function wyslijDane(inv) {
    const sciezka = `${user.id}/${inv.id}.json`;
    const blob = new Blob([JSON.stringify(inv)], { type: 'application/json' });
    const { error } = await sb.storage.from(BUCKET).upload(sciezka, blob, { contentType: 'application/json', upsert: true });
    if (error) throw error;
    await zapiszWiersz(inv, { plik_dane: sciezka });
    oznaczWyslane(inv.id, inv.updatedAt || 0);
  }

  async function wyslijPdf(w) {
    const sciezka = `${user.id}/${w.protokol_id}.pdf`;
    const { error } = await sb.storage.from(BUCKET).upload(sciezka, w.blob, { contentType: 'application/pdf', upsert: true });
    if (error) throw error;
    await zapiszWiersz(w.inv, { plik: sciezka, nazwa_pliku: w.nazwa_pliku, rozmiar: w.blob.size, pdf_kiedy: new Date().toISOString() });
  }

  // wysyła wszystko, co w telefonie zmieniło się od ostatniej wysyłki, plus PDF z kolejki
  let wysylam = false;
  async function synchronizuj() {
    if (!user || wysylam || !navigator.onLine) { renderKolejka(); return; }
    wysylam = true;
    let poszlo = 0;
    try {
      if (typeof state !== 'undefined' && state && typeof saveState === 'function' && currentScreen === 'form') await saveState();
      const w = wyslane();
      const doWyslania = (await dbGetAll()).filter(inv => !inv._zBiura && (w[inv.id] || -1) < (inv.updatedAt || 0));
      for (const inv of doWyslania) {
        try { await wyslijDane(inv); poszlo++; } catch (e) { console.warn('dane później', e); break; }
      }
      for (const p of await calaKolejka()) {
        try { await wyslijPdf(p); await zKolejki(p.protokol_id); poszlo++; } catch (e) { console.warn('PDF później', e); break; }
      }
    } catch (e) { console.warn('synchronizacja', e); }
    finally { wysylam = false; renderKolejka(); if (poszlo) odswiez(); }
  }

  // wołane z app.js po wygenerowaniu PDF; zwraca tekst statusu do okienka „PDF gotowy”
  async function wyslij(blob, nazwa, inv) {
    if (!dostepna) return '';
    if (inv._zBiura) return '';      // kopia otwarta u menedżera, oryginał jest u autora
    if (!user) return 'Nie jesteś zalogowana/y, PDF nie poszedł do biura. Zaloguj się na ekranie startowym.';
    const kopia = JSON.parse(JSON.stringify(inv));
    await doKolejki({ protokol_id: inv.id, inv: kopia, nazwa_pliku: nazwa, blob, dodano: Date.now() });
    try {
      await wyslijDane(kopia);
      await wyslijPdf({ protokol_id: inv.id, inv: kopia, nazwa_pliku: nazwa, blob });
      await zKolejki(inv.id);
      renderKolejka(); odswiez();
      return '☁️ Wysłane do biura, Rafał widzi protokół i PDF u siebie.';
    } catch (e) {
      console.warn(e);
      renderKolejka();
      return '⏳ Brak połączenia z biurem, PDF czeka w telefonie i wyśle się sam, gdy wróci internet.';
    }
  }

  // ---------- lista, otwieranie, pobieranie ----------
  async function odswiez() {
    if (!user) return;
    try {
      const { data, error } = await sb.from('inwentaryzacje')
        .select('id, protokol_id, osoba, typ, adres, data, najemca, pozycji, plik_dane, plik, nazwa_pliku, rozmiar, pdf_kiedy, zmieniono, profile:osoba(imie)')
        .order('zmieniono', { ascending: false }).limit(300);
      if (error) throw error;
      lista = data || [];
      renderLista();
    } catch (e) {
      console.warn(e);
      el('chmura-lista').innerHTML = `<div class="chmura-pusto">Nie udało się wczytać listy (${esc(e.message || e)}). Sprawdź internet.</div>`;
    }
  }

  async function pobierzPdf(id) {
    const p = lista.find(x => x.id === id); if (!p || !p.plik) return;
    info('Pobieram PDF…');
    try {
      const { data, error } = await sb.storage.from(BUCKET).download(p.plik);
      if (error) throw error;
      const url = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url; a.download = p.nazwa_pliku || 'Protokol.pdf';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { info('Nie udało się pobrać: ' + (e.message || e)); }
  }

  // otwiera protokół z biura w tej aplikacji (podgląd, zdjęcia, własny PDF)
  async function otworz(id) {
    const p = lista.find(x => x.id === id); if (!p || !p.plik_dane) return;
    const moj = p.osoba === user.id;
    if (moj) {
      const lokalny = await dbGet(p.protokol_id);
      if (lokalny) { loadInventory(p.protokol_id); return; }
    }
    info('Otwieram protokół…');
    try {
      const { data, error } = await sb.storage.from(BUCKET).download(p.plik_dane);
      if (error) throw error;
      const inv = JSON.parse(await data.text());
      if (!moj) inv._zBiura = { osoba: p.osoba, imie: p.profile?.imie || '', pobrano: Date.now() };
      await dbPut(inv);
      if (moj) oznaczWyslane(inv.id, inv.updatedAt || 0);
      loadInventory(inv.id);
      if (!moj) info(`Kopia od: ${p.profile?.imie || 'zespołu'}. Zmiany zostają u Ciebie, oryginał się nie zmieni.`);
    } catch (e) { info('Nie udało się otworzyć: ' + (e.message || e)); }
  }

  async function usun(id) {
    const p = lista.find(x => x.id === id); if (!p) return;
    if (!confirm(`Usunąć z biura protokół ${p.typ}, ${p.adres || 'bez adresu'}? W telefonie osoby, która go robiła, zostaje.`)) return;
    try {
      const pliki = [p.plik, p.plik_dane].filter(Boolean);
      if (pliki.length) { const { error: e1 } = await sb.storage.from(BUCKET).remove(pliki); if (e1) throw e1; }
      const { error: e2 } = await sb.from('inwentaryzacje').delete().eq('id', id); if (e2) throw e2;
      info('Usunięto z biura'); odswiez();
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
        ? 'Wszystkie protokoły zespołu, także w trakcie. „Otwórz” pokazuje całość ze zdjęciami, „PDF” pobiera gotowy plik.'
        : 'Każdy protokół z tego telefonu idzie sam do biura, także w trakcie wypełniania. Tu widzisz, co już doszło.';
      renderKolejka();
      if (!lista.length) el('chmura-lista').innerHTML = '<div class="chmura-pusto">Wczytuję…</div>';
    }
  }

  async function renderKolejka() {
    const box = el('chmura-kolejka'); if (!box || !user) return;
    let n = 0;
    try {
      const w = wyslane();
      n = (await dbGetAll()).filter(inv => !inv._zBiura && (w[inv.id] || -1) < (inv.updatedAt || 0)).length;
      const pdfy = (await calaKolejka()).map(p => p.protokol_id);
      n = Math.max(n, new Set(pdfy).size);
    } catch (e) {}
    box.hidden = !n;
    box.innerHTML = n ? `⏳ ${n} ${n === 1 ? 'protokół czeka' : (n < 5 ? 'protokoły czekają' : 'protokołów czeka')} na wysłanie <button class="btn btn-sm btn-secondary" type="button" id="chmura-ponow">${wysylam ? 'Wysyłam…' : 'Wyślij teraz'}</button>` : '';
    const b = el('chmura-ponow'); if (b) b.onclick = () => synchronizuj();
  }

  function renderLista() {
    const wrap = el('chmura-lista');
    const admin = profil && profil.rola === 'admin';
    el('chmura-licznik').textContent = lista.length;
    if (!lista.length) {
      wrap.innerHTML = `<div class="chmura-pusto">${admin ? 'Jeszcze nic nie doszło.' : 'Jeszcze nic nie doszło. Protokoły z telefonu wyślą się same.'}</div>`;
      return;
    }
    wrap.innerHTML = lista.map(p => {
      const kto = p.profile?.imie || '';
      const status = p.plik ? `<span class="chmura-st gotowy">PDF ${p.pdf_kiedy ? dataPL(p.pdf_kiedy.slice(0, 10)) : ''}</span>` : '<span class="chmura-st trakcie">w trakcie</span>';
      return `
      <div class="list-item chmura-item">
        <div class="chmura-gora">
          <div style="flex:1; min-width:0">
            <div class="adres">${esc(p.adres || '(brak adresu)')}</div>
            <div class="meta">${p.data ? dataPL(p.data) + ' • ' : ''}${p.pozycji || 0} pozycji${p.najemca ? ' • ' + esc(p.najemca) : ''}</div>
            <div class="meta">${admin && kto ? esc(kto) + ' • ' : ''}${status} • zmiana ${kiedy(p.zmieniono)}</div>
          </div>
          <span class="badge ${p.typ === 'WPIS' ? 'wpis' : 'wypis'}">${p.typ}</span>
        </div>
        <div class="chmura-przyciski">
          ${p.plik_dane ? `<button class="btn btn-sm btn-secondary" type="button" data-otworz="${p.id}">📂 Otwórz</button>` : ''}
          ${p.plik ? `<button class="btn btn-sm btn-primary" type="button" data-pdf="${p.id}">⬇ PDF</button>` : ''}
          ${admin ? `<button class="delete-archive" type="button" title="Usuń z biura" data-usun="${p.id}">🗑️</button>` : ''}
        </div>
      </div>`;
    }).join('');
    wrap.querySelectorAll('[data-otworz]').forEach(b => b.onclick = () => otworz(b.dataset.otworz));
    wrap.querySelectorAll('[data-pdf]').forEach(b => b.onclick = () => pobierzPdf(b.dataset.pdf));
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
        info('Zalogowano, protokoły z telefonu idą do biura');
      } catch (err) { el('chmura-login-blad').textContent = err.message || String(err); }
      finally { btn.disabled = false; btn.textContent = 'Zaloguj'; }
    };
    el('chmura-btn-wyloguj').onclick = wyloguj;
    el('chmura-btn-odswiez').onclick = () => { synchronizuj(); odswiez(); };
  }

  window.Chmura = {
    wyslij,
    naStart() { if (user) { synchronizuj(); odswiez(); } }   // wołane przy powrocie na ekran startowy
  };

  let wystartowala = false;
  function start() { if (wystartowala) return; wystartowala = true; podepnij(); init(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
