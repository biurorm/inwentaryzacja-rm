// INWENTARYZACJA RM, protokoły w biurze (v37 18.12.2026, v39: jeden wspólny protokół)
// Po zalogowaniu (to samo konto co Zadania RM) KAŻDY protokół z telefonu idzie do bazy biura:
// dane ze zdjęciami jako .json (także w trakcie wypełniania), a po wygenerowaniu także PDF.
// Rafał i Aneta widzą wszystkie protokoły biura i poprawiają TEN SAM protokół: zmiany wracają do biura,
// plik zostaje w folderze autora. Liczy się ostatni zapis; gdy ktoś zmienił protokół w biurze, a ja mam
// niewysłane zmiany, aplikacja NIE nadpisuje, tylko pyta (wczytać jego wersję albo wysłać moją).
// Bez internetu nic nie ginie: dane czekają w telefonie, PDF w kolejce. Bez logowania działa jak dawniej.
(function () {
  const BUCKET = 'inwentaryzacja-pdf';
  const SYNC_CO_MS = 120000;           // w trakcie wypełniania wysyłka zmian najwyżej co 2 minuty
  const CZESC = 6 * 1024 * 1024;       // duże protokoły (dużo zdjęć) idą w częściach po 6 MB: limit pliku i słaby zasięg
  const cfg = window.RM_CONFIG || {};
  const el = (id) => document.getElementById(id);
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dataPL = (iso) => { if (!iso) return ''; const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}.${m}.${y}`; };
  const kiedy = (ts) => { const d = new Date(ts); return d.toLocaleDateString('pl-PL') + ' ' + d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' }); };
  const godzina = (ts) => new Date(ts).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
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

  // ---------- pamięć w telefonie (localStorage) ----------
  const mapa = (k) => { try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch (e) { return {}; } };
  const ustaw = (k, id, v) => { const m = mapa(k); if (v === undefined) delete m[id]; else m[id] = v; localStorage.setItem(k, JSON.stringify(m)); };
  // wyslane: { id: updatedAt wysłanej wersji }   wersje: { id: zmieniono w biurze, które znam }
  // autorzy: { id: { osoba, imie } } dla protokołów otwartych z biura   konflikty: { id: { imie, kiedy, adres } }
  const K = { bledy: 'inw-rm-bledy', wyslane: 'inw-rm-wyslane', wersje: 'inw-rm-wersje', autorzy: 'inw-rm-autorzy', konflikty: 'inw-rm-konflikty', status: 'inw-rm-status' };
  const brudny = (inv) => (mapa(K.wyslane)[inv.id] || -1) < (inv.updatedAt || 0);
  const autor = (inv) => {
    const a = mapa(K.autorzy)[inv.id] || (inv._zBiura ? { osoba: inv._zBiura.osoba, imie: inv._zBiura.imie } : null);  // _zBiura: kopie z v37-v38
    return a && a.osoba ? a : { osoba: user.id, imie: profil?.imie || '' };
  };
  function status(t, blad) { localStorage.setItem(K.status, JSON.stringify({ t, blad: !!blad, kiedy: Date.now() })); renderStatus(); }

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

  function poZalogowaniu() { render(); synchronizuj(); nasluchuj(); }

  async function init() {
    if (!dostepna) { el('chmura-card').hidden = true; return; }
    try {
      const { data } = await sb.auth.getSession();
      user = data.session?.user || null;
      if (user) await wczytajProfil();
    } catch (e) { console.warn('chmura init', e); user = null; profil = null; }
    render();
    if (user) poZalogowaniu();
    window.addEventListener('online', () => { if (user) synchronizuj(); });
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
    Object.values(K).concat('inw-rm-profil').forEach(k => localStorage.removeItem(k));
    render();
  }

  // ---------- wysyłka ----------
  // zapis wiersza: własny protokół = upsert (pierwszy raz tworzy), cudzy = update (autor zostaje)
  async function zapiszWiersz(inv, dodatki) {
    const a = autor(inv);
    const teraz = new Date().toISOString();
    const wiersz = {
      typ: inv.typ === 'WYPIS' ? 'WYPIS' : 'WPIS', adres: inv.adres || '', data: inv.data || null,
      najemca: najemcyTxt(inv), pozycji: pozycji(inv), zmieniono: teraz,
      zmienil: user.id, zmienil_imie: profil?.imie || '', ...dodatki
    };
    let error;
    if (a.osoba === user.id) ({ error } = await sb.from('inwentaryzacje').upsert({ protokol_id: inv.id, osoba: user.id, ...wiersz }, { onConflict: 'protokol_id' }));
    else ({ error } = await sb.from('inwentaryzacje').update(wiersz).eq('protokol_id', inv.id));
    if (error) throw error;
    ustaw(K.wersje, inv.id, teraz);
  }

  // czy ktoś inny zmienił protokół w biurze, odkąd znam jego wersję
  async function ktosZmienil(inv) {
    const { data, error } = await sb.from('inwentaryzacje').select('zmieniono, zmienil, zmienil_imie, adres').eq('protokol_id', inv.id).maybeSingle();
    if (error) throw error;
    if (!data) return null;
    const znam = mapa(K.wersje)[inv.id];
    if (data.zmienil && data.zmienil !== user.id && (!znam || new Date(data.zmieniono) > new Date(znam))) return data;
    return null;
  }

  // cały protokół (ze zdjęciami) jako .json, w folderze autora
  async function wyslijDane(inv, mimoKonfliktu) {
    if (!mimoKonfliktu) {
      const inny = await ktosZmienil(inv);
      if (inny) {
        ustaw(K.konflikty, inv.id, { imie: inny.zmienil_imie || 'ktoś z zespołu', kiedy: inny.zmieniono, adres: inv.adres || inny.adres || '' });
        return false;
      }
    }
    const sciezka = `${autor(inv).osoba}/${inv.id}.json`;
    const tekst = JSON.stringify(inv);
    let plikDane = sciezka;
    if (tekst.length <= CZESC) {
      const { error } = await sb.storage.from(BUCKET).upload(sciezka, new Blob([tekst], { type: 'application/json' }), { contentType: 'application/json', upsert: true });
      if (error) throw error;
    } else {
      const n = Math.ceil(tekst.length / CZESC);
      for (let i = 0; i < n; i++) {
        const { error } = await sb.storage.from(BUCKET).upload(`${sciezka}.${i}`, new Blob([tekst.slice(i * CZESC, (i + 1) * CZESC)], { type: 'application/json' }), { contentType: 'application/json', upsert: true });
        if (error) throw error;
      }
      plikDane = `${sciezka}|${n}`;          // „ścieżka|liczba części”
    }
    await zapiszWiersz(inv, { plik_dane: plikDane });
    ustaw(K.bledy, inv.id);
    ustaw(K.wyslane, inv.id, inv.updatedAt || 0);
    ustaw(K.konflikty, inv.id);
    return true;
  }

  async function wyslijPdf(w) {
    const sciezka = `${autor(w.inv).osoba}/${w.protokol_id}.pdf`;
    const { error } = await sb.storage.from(BUCKET).upload(sciezka, w.blob, { contentType: 'application/pdf', upsert: true });
    if (error) throw error;
    await zapiszWiersz(w.inv, { plik: sciezka, nazwa_pliku: w.nazwa_pliku, rozmiar: w.blob.size, pdf_kiedy: new Date().toISOString() });
    ustaw(K.bledy, 'pdf-' + w.protokol_id);
  }

  // pobiera wersję z biura do telefonu (zastępuje lokalną)
  const plikiDanych = (pd) => { if (!pd) return []; const [s, n] = pd.split('|'); return n ? Array.from({ length: +n }, (_, i) => `${s}.${i}`) : [s]; };
  async function wczytajZBiura(p) {
    let tekst = '';
    for (const f of plikiDanych(p.plik_dane)) {
      const { data, error } = await sb.storage.from(BUCKET).download(f);
      if (error) throw error;
      tekst += await data.text();
    }
    const inv = JSON.parse(tekst);
    delete inv._zBiura;
    if (p.osoba !== user.id) ustaw(K.autorzy, inv.id, { osoba: p.osoba, imie: p.profile?.imie || '' });
    await dbPut(inv);
    ustaw(K.wyslane, inv.id, inv.updatedAt || 0);
    ustaw(K.wersje, inv.id, p.zmieniono);
    ustaw(K.konflikty, inv.id);
    return inv;
  }

  // wysyła wszystko, co w telefonie zmieniło się od ostatniej wysyłki, plus PDF z kolejki; potem odświeża listę
  let wysylam = false;
  async function synchronizuj() {
    if (!user) return;
    if (wysylam) return;
    if (!navigator.onLine) { renderKolejka(); return; }
    wysylam = true; renderKolejka();
    let poszlo = 0, blad = null, wstrzymane = 0;
    try {
      if (typeof currentScreen !== 'undefined' && currentScreen === 'form' && typeof saveState === 'function') await saveState();
      const konfl = mapa(K.konflikty);
      let nieposzly = 0;
      for (const inv of (await dbGetAll()).filter(brudny)) {
        if (konfl[inv.id]) { wstrzymane++; continue; }
        try { if (await wyslijDane(inv)) poszlo++; else wstrzymane++; }
        catch (e) {
          console.warn('protokół', inv.adres, e);
          ustaw(K.bledy, inv.id, { adres: inv.adres || '(bez adresu)', blad: String(e.message || e).slice(0, 120), mb: Math.round(JSON.stringify(inv).length / 1048576) });
          nieposzly++;
          if (!navigator.onLine) break;
        }
      }
      if (nieposzly) blad = new Error(`${nieposzly} ${nieposzly === 1 ? 'protokół nie poszedł' : 'protokoły nie poszły'}, szczegóły niżej`);
      for (const p of await calaKolejka()) {
        try { await wyslijPdf(p); await zKolejki(p.protokol_id); poszlo++; }
        catch (e) { console.warn('PDF', e); ustaw(K.bledy, 'pdf-' + p.protokol_id, { adres: 'PDF ' + (p.inv?.adres || ''), blad: String(e.message || e).slice(0, 120), mb: Math.round(p.blob.size / 1048576) }); blad = blad || e; }
      }
    } catch (e) { blad = e; }
    finally { wysylam = false; }
    if (blad) { console.warn('synchronizacja', blad); status('błąd wysyłki: ' + (blad.message || blad), true); }
    else if (poszlo) status(`wysłano ${poszlo} ${poszlo === 1 ? 'zmianę' : 'zmiany'}`);
    else if (!mapa(K.status).kiedy) status('wszystko aktualne');
    else renderStatus();
    if (wstrzymane) info('⚠️ Ktoś zmienił protokół w biurze, sprawdź żółtą ramkę na ekranie startowym');
    renderKolejka();
    await odswiez();
  }

  // wołane z app.js po wygenerowaniu PDF; zwraca tekst statusu do okienka „PDF gotowy”
  async function wyslij(blob, nazwa, inv) {
    if (!dostepna) return '';
    if (!user) return 'Nie jesteś zalogowana/y, PDF nie poszedł do biura. Zaloguj się na ekranie startowym.';
    const kopia = JSON.parse(JSON.stringify(inv));
    await doKolejki({ protokol_id: inv.id, inv: kopia, nazwa_pliku: nazwa, blob, dodano: Date.now() });
    try {
      if (!(await wyslijDane(kopia))) {
        renderKolejka();
        const k = mapa(K.konflikty)[inv.id];
        return `⚠️ ${k?.imie || 'Ktoś'} zmienił(a) ten protokół w biurze o ${godzina(k?.kiedy || Date.now())}. PDF czeka; wybierz wersję w żółtej ramce na ekranie startowym.`;
      }
      await wyslijPdf({ protokol_id: inv.id, inv: kopia, nazwa_pliku: nazwa, blob });
      await zKolejki(inv.id);
      status('wysłano PDF'); renderKolejka(); odswiez();
      return '☁️ Wysłane do biura, protokół i PDF widać u całego zespołu.';
    } catch (e) {
      console.warn(e);
      status('błąd wysyłki: ' + (e.message || e), true); renderKolejka();
      return '⏳ Brak połączenia z biurem, PDF czeka w telefonie i wyśle się sam, gdy wróci internet.';
    }
  }

  // ---------- lista, otwieranie, pobieranie ----------
  async function odswiez() {
    if (!user) return;
    try {
      const { data, error } = await sb.from('inwentaryzacje')
        .select('id, protokol_id, osoba, typ, adres, data, najemca, pozycji, plik_dane, plik, nazwa_pliku, rozmiar, pdf_kiedy, zmieniono, zmienil, zmienil_imie, profile:osoba(imie)')
        .order('zmieniono', { ascending: false }).limit(300);
      if (error) throw error;
      lista = data || [];
      renderLista();
      await dociagnijZmiany();
    } catch (e) {
      console.warn(e);
      el('chmura-lista').innerHTML = `<div class="chmura-pusto">Nie udało się wczytać listy (${esc(e.message || e)}). Sprawdź internet.</div>`;
    }
  }

  // protokoły, które mam w telefonie, a ktoś je poprawił w biurze: podmieniam, jeśli nie mam niewysłanych zmian
  async function dociagnijZmiany() {
    const wersje = mapa(K.wersje);
    const otwarty = (typeof currentScreen !== 'undefined' && currentScreen !== 'home' && typeof state !== 'undefined' && state) ? state.id : null;
    let zmiany = 0;
    for (const p of lista) {
      if (!p.plik_dane || !p.zmienil || p.zmienil === user.id || p.protokol_id === otwarty) continue;
      if (wersje[p.protokol_id] && new Date(p.zmieniono) <= new Date(wersje[p.protokol_id])) continue;
      const lokalny = await dbGet(p.protokol_id);
      if (!lokalny) continue;
      if (brudny(lokalny)) { ustaw(K.konflikty, p.protokol_id, { imie: p.zmienil_imie || 'ktoś z zespołu', kiedy: p.zmieniono, adres: p.adres }); continue; }
      try { await wczytajZBiura(p); zmiany++; } catch (e) { console.warn('dociąganie', e); }
    }
    if (zmiany && typeof renderArchive === 'function' && currentScreen === 'home') renderArchive();
    renderKolejka();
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

  // otwiera protokół do edycji; zmiany wracają do biura jako ten sam protokół
  async function otworz(id) {
    const p = lista.find(x => x.id === id); if (!p || !p.plik_dane) return;
    const lokalny = await dbGet(p.protokol_id);
    const znam = mapa(K.wersje)[p.protokol_id];
    const nowszyWBiurze = !znam || new Date(p.zmieniono) > new Date(znam);
    if (lokalny && (!nowszyWBiurze || p.zmienil === user.id)) { loadInventory(p.protokol_id); return; }
    if (lokalny && brudny(lokalny) && !confirm(`${p.zmienil_imie || 'Ktoś'} zmienił(a) ten protokół o ${kiedy(p.zmieniono)}, a Ty masz w telefonie niewysłane poprawki.\n\nOK = wczytaj wersję z biura (Twoje poprawki przepadną)\nAnuluj = otwórz swoją wersję`)) {
      loadInventory(p.protokol_id); return;
    }
    info('Otwieram protokół…');
    try {
      const inv = await wczytajZBiura(p);
      loadInventory(inv.id);
      if (p.osoba !== user.id) info(`Protokół od: ${p.profile?.imie || 'zespołu'}. Twoje poprawki pójdą do biura.`);
    } catch (e) { info('Nie udało się otworzyć: ' + (e.message || e)); }
  }

  async function rozwiaz(id, moja) {
    if (moja) {
      if (!confirm('Wysłać Twoją wersję? Zmiany drugiej osoby z biura zostaną nadpisane.')) return;
      const inv = await dbGet(id); if (!inv) return;
      try { await wyslijDane(inv, true); status('wysłano Twoją wersję'); info('Wysłano Twoją wersję'); }
      catch (e) { info('Nie udało się: ' + (e.message || e)); }
      synchronizuj();
    } else {
      let p = lista.find(x => x.protokol_id === id);
      if (!p) { await odswiez(); p = lista.find(x => x.protokol_id === id); }
      if (!p) { info('Nie ma tego protokołu w biurze'); ustaw(K.konflikty, id); renderKolejka(); return; }
      try {
        await wczytajZBiura(p);
        const pdfCzeka = (await calaKolejka()).find(x => x.protokol_id === id);
        if (pdfCzeka) await zKolejki(id);   // PDF był z mojej starej wersji
        info('Wczytano wersję z biura'); renderArchive();
      } catch (e) { info('Nie udało się: ' + (e.message || e)); }
      renderKolejka();
    }
  }

  async function usun(id) {
    const p = lista.find(x => x.id === id); if (!p) return;
    if (!confirm(`Usunąć z biura protokół ${p.typ}, ${p.adres || 'bez adresu'}? W telefonach, gdzie jest zapisany, zostaje.`)) return;
    try {
      const pliki = [p.plik, ...plikiDanych(p.plik_dane)].filter(Boolean);
      if (pliki.length) { const { error: e1 } = await sb.storage.from(BUCKET).remove(pliki); if (e1) throw e1; }
      const { error: e2 } = await sb.from('inwentaryzacje').delete().eq('id', id); if (e2) throw e2;
      info('Usunięto z biura'); odswiez();
    } catch (e) { info('Nie udało się usunąć: ' + (e.message || e)); }
  }

  let odswiezT = null;
  function nasluchuj() {
    if (kanal || !sb) return;
    try {
      kanal = sb.channel('inwentaryzacje-zmiany')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'inwentaryzacje' }, () => { clearTimeout(odswiezT); odswiezT = setTimeout(odswiez, 1500); })
        .subscribe();
    } catch (e) { console.warn('realtime', e); }
  }

  // ---------- ekran ----------
  function render() {
    const zal = !!(user && profil);
    el('chmura-wylogowany').hidden = zal;
    el('chmura-zalogowany').hidden = !zal;
    if (zal) {
      el('chmura-kto').textContent = profil.imie || user.email;
      el('chmura-opis').textContent = 'Wspólne protokoły biura, także w trakcie. „Otwórz” = edycja tego samego protokołu, poprawki wracają do biura. „PDF” pobiera gotowy plik.';
      renderKolejka(); renderStatus();
      if (!lista.length) el('chmura-lista').innerHTML = '<div class="chmura-pusto">Wczytuję…</div>';
    }
  }

  function renderStatus() {
    const box = el('chmura-status-wysylki'); if (!box) return;
    const s = mapa(K.status);
    box.hidden = !s.kiedy || !user;
    if (s.kiedy) { box.textContent = `Ostatnia wysyłka ${kiedy(s.kiedy)}: ${s.t}`; box.classList.toggle('blad', !!s.blad); }
    const bl = Object.values(mapa(K.bledy));
    if (bl.length && user) {
      box.hidden = false; box.classList.add('blad');
      box.innerHTML = esc(box.textContent) + bl.map(b => `<div class="chmura-blad-poz">• ${esc(b.adres)} (${b.mb} MB): ${esc(b.blad)}</div>`).join('');
    }
  }

  async function renderKolejka() {
    const box = el('chmura-kolejka'); if (!box || !user) return;
    let n = 0;
    try {
      const konfl = mapa(K.konflikty);
      n = (await dbGetAll()).filter(inv => brudny(inv) && !konfl[inv.id]).length;
      n = Math.max(n, new Set((await calaKolejka()).map(p => p.protokol_id)).size);
    } catch (e) {}
    box.hidden = !n;
    box.innerHTML = n ? `⏳ ${n} ${n === 1 ? 'protokół czeka' : (n < 5 ? 'protokoły czekają' : 'protokołów czeka')} na wysłanie <button class="btn btn-sm btn-secondary" type="button" id="chmura-ponow">${wysylam ? 'Wysyłam…' : 'Wyślij teraz'}</button>` : '';
    const b = el('chmura-ponow'); if (b) b.onclick = () => synchronizuj();

    const kb = el('chmura-konflikty'); if (!kb) return;
    const konfl = Object.entries(mapa(K.konflikty));
    kb.hidden = !konfl.length;
    kb.innerHTML = konfl.map(([id, k]) => `
      <div class="chmura-konflikt">
        <div>⚠️ <b>${esc(k.adres || 'Protokół')}</b>: ${esc(k.imie)} zmienił(a) go w biurze ${kiedy(k.kiedy)}, a Ty masz w telefonie niewysłane poprawki.</div>
        <div class="chmura-przyciski">
          <button class="btn btn-sm btn-secondary" type="button" data-wczytaj="${esc(id)}">Wczytaj wersję z biura</button>
          <button class="btn btn-sm btn-primary" type="button" data-moja="${esc(id)}">Wyślij moją</button>
        </div>
      </div>`).join('');
    kb.querySelectorAll('[data-wczytaj]').forEach(b => b.onclick = () => rozwiaz(b.dataset.wczytaj, false));
    kb.querySelectorAll('[data-moja]').forEach(b => b.onclick = () => rozwiaz(b.dataset.moja, true));
  }

  function renderLista() {
    const wrap = el('chmura-lista');
    const admin = profil && profil.rola === 'admin';
    el('chmura-licznik').textContent = lista.length;
    if (!lista.length) {
      wrap.innerHTML = '<div class="chmura-pusto">Jeszcze nic nie doszło. Protokoły z zalogowanych telefonów wyślą się same.</div>';
      return;
    }
    wrap.innerHTML = lista.map(p => {
      const kto = p.profile?.imie || '';
      const poprawil = p.zmienil_imie && p.zmienil_imie !== kto ? ` • poprawił(a): ${esc(p.zmienil_imie)}` : '';
      const st = p.plik ? `<span class="chmura-st gotowy">PDF ${p.pdf_kiedy ? dataPL(p.pdf_kiedy.slice(0, 10)) : ''}</span>` : '<span class="chmura-st trakcie">w trakcie</span>';
      return `
      <div class="list-item chmura-item">
        <div class="chmura-gora">
          <div style="flex:1; min-width:0">
            <div class="adres">${esc(p.adres || '(brak adresu)')}</div>
            <div class="meta">${p.data ? dataPL(p.data) + ' • ' : ''}${p.pozycji || 0} pozycji${p.najemca ? ' • ' + esc(p.najemca) : ''}</div>
            <div class="meta">${kto ? esc(kto) + ' • ' : ''}${st} • zmiana ${kiedy(p.zmieniono)}${poprawil}</div>
          </div>
          <span class="badge ${p.typ === 'WPIS' ? 'wpis' : 'wypis'}">${p.typ}</span>
        </div>
        <div class="chmura-przyciski">
          ${p.plik_dane ? `<button class="btn btn-sm btn-secondary" type="button" data-otworz="${p.id}">✏️ Otwórz</button>` : ''}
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
    el('chmura-btn-odswiez').onclick = () => synchronizuj();
  }

  window.Chmura = {
    wyslij,
    naStart() { if (user) synchronizuj(); },   // wołane przy powrocie na ekran startowy
    // dopisek w „Zapisanych wpisach” przy protokole kogoś innego
    etykieta(inv) {
      if (!user) return '';
      const a = mapa(K.autorzy)[inv.id] || inv._zBiura;
      return a && a.osoba && a.osoba !== user.id ? ` • <span class="z-biura">☁️ od: ${esc(a.imie || 'zespołu')}</span>` : '';
    }
  };

  let wystartowala = false;
  function start() { if (wystartowala) return; wystartowala = true; podepnij(); init(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
