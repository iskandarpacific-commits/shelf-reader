// Home screen, book sheet, search, settings, import and backup.
import { db } from './db.js';
import { SHELVES, importFiles, enrichMissing, shortAuthor } from './library.js';
import { $, el, openSheet, closeSheet, toast, hideToast, coverEl, glowColour, numWord, ago, chapterLabel, minutesLeftInChapter } from './ui.js';
import { initReader, openBook, isOpen } from './reader.js';
import { showOriginal } from './pdf.js';
import { reviewDue, startReview, highlightsSheet } from './review.js';
import { claudeSettings } from './ask.js';
import { voiceSheet } from './listen.js';

export const VERSION = '1.3.0';
let books = [];
let progress = new Map();

async function load() {
  books = await db.all('books');
  progress = new Map((await db.all('progress')).map(p => [p.bookId, p]));
}

function partOfDay(h) { return h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 22 ? 'evening' : 'night'; }

function currentBook() {
  const open = books.map(b => ({ b, p: progress.get(b.id) })).filter(x => x.p && x.p.openedAt && !x.p.finishedAt);
  open.sort((a, c) => (c.p.updatedAt || c.p.openedAt) - (a.p.updatedAt || a.p.openedAt));
  return open[0] || null;
}

export async function renderHome() {
  await load();
  const name = await db.getMeta('name', 'Irsyad');
  const now = new Date();
  const pod = partOfDay(now.getHours());
  $('greet').textContent = `${now.toLocaleDateString('en-GB', { weekday: 'long' })} ${pod === 'afternoon' ? 'afternoon' : pod}`;
  const cur = currentBook();
  const hello = $('hello'); hello.replaceChildren(document.createTextNode(`Good ${pod === 'night' ? 'evening' : pod}, ${name}.`), el('br'));
  $('empty').hidden = books.length > 0;
  $('hero').hidden = !cur;
  if (cur) {
    const { b, p } = cur;
    const left = minutesLeftInChapter(b, p.idx, p.frac || 0);
    hello.appendChild(document.createTextNode(`${numWord(left)} minute${left === 1 ? '' : 's'} of ${shortAuthor(b.author) || b.title}?`));
    $('heroCover').replaceChildren(coverEl(b, true));
    $('heroCover').firstChild.onclick = () => openBook(b.id);
    $('glow').style.background = glowColour(b);
    $('home').style.setProperty('--home-glow', mix(glowColour(b)));
    $('heroLine').textContent = `${chapterLabel(b, p.idx)} · ${left} min left in chapter`;
    $('heroBar').style.width = (p.pct || 0) + '%';
    $('heroGo').onclick = () => openBook(b.id);
  } else {
    hello.appendChild(document.createTextNode(books.length ? 'What shall we read?' : 'Let’s build your shelves.'));
    $('home').style.removeProperty('--home-glow');
  }
  await renderQuote();
  const due = await reviewDue();
  $('reviewCta').hidden = !due;
  if (due) { $('reviewCta').replaceChildren(el('b', null, 'Your five minutes'), el('span', null, `${due} highlights to revisit this week`)); $('reviewCta').onclick = () => startReview(openBook, renderHome); }
  renderShelves(cur && cur.b.id);
  const year = now.getFullYear();
  const done = Array.from(progress.values()).filter(p => p.finishedAt && new Date(p.finishedAt).getFullYear() === year).length;
  $('yearCount').textContent = `${year} · ${done} book${done === 1 ? '' : 's'}`;
}
function mix(colour) { return `color-mix(in srgb, ${colour} 42%, #0f0d0c)`; }

async function renderQuote() {
  const hs = (await db.all('highlights')).filter(h => !h.faded);
  const q = $('quote');
  if (!hs.length) { q.hidden = true; return; }
  const older = hs.filter(h => Date.now() - h.createdAt > 86400000);
  const pool = older.length ? older : hs;
  const day = Math.floor(Date.now() / 86400000);
  const h = pool[day % pool.length]; // a different one each day
  const b = books.find(x => x.id === h.bookId);
  $('quoteText').textContent = `“${h.text.length > 280 ? h.text.slice(0, 277) + '…' : h.text}”`;
  $('quoteWhen').textContent = `You highlighted this ${ago(h.createdAt)}${b ? ' · ' + b.title : ''}`;
  q.hidden = false;
  q.onclick = () => b && openBook(b.id, { idx: h.idx, frac: 0, hl: h.id });
}

function renderShelves(skipId) {
  const wrap = $('shelves'); wrap.replaceChildren();
  for (const s of SHELVES) {
    const list = books.filter(b => b.shelf === s.id);
    if (!list.length) continue;
    list.sort((a, c) => ((progress.get(c.id) || {}).updatedAt || c.addedAt) - ((progress.get(a.id) || {}).updatedAt || a.addedAt));
    const head = el('div', 'shelfh');
    head.appendChild(el('b', null, s.name));
    const series = new Set(list.map(b => b.series).filter(Boolean));
    head.appendChild(el('span', null, s.id === 'ln' && series.size ? `${series.size} series` : `${list.length} book${list.length === 1 ? '' : 's'}`));
    const row = el('div', 'row');
    list.forEach(b => {
      const c = coverEl(b);
      const p = progress.get(b.id);
      if (p && p.pct && !p.finishedAt) { const bar = el('i', 'pbar'); bar.style.width = p.pct + '%'; c.appendChild(bar); }
      c.setAttribute('role', 'button'); c.setAttribute('aria-label', b.title);
      c.onclick = () => bookSheet(b);
      row.appendChild(c);
    });
    wrap.append(head, row, el('div', 'ledge'));
  }
}

function bookSheet(b) {
  const p = progress.get(b.id);
  openSheet(body => {
    const head = el('div', 'bookhead');
    head.appendChild(coverEl(b));
    const t = el('div');
    t.append(el('h2', null, b.title), el('div', 'sub', b.author || 'Unknown author'));
    const st = p ? (p.finishedAt ? `Finished ${ago(p.finishedAt)}` : p.pct ? `${Math.floor(p.pct)}% read · ${chapterLabel(b, p.idx)}` : 'Not started') : 'Not started';
    t.appendChild(el('div', 'small', st)); t.lastChild.style.marginTop = '8px';
    head.appendChild(t); body.appendChild(head);
    if (b.format === 'pdf') {
      const orig = el('button', 'pill small-pill', 'Original PDF');
      orig.onclick = async () => {
        const f = await db.get('files', b.id + '.pdf');
        if (!f) { toast('The original PDF is not on this phone'); return; }
        closeSheet(); showOriginal(f.blob, b.title);
      };
      const row = el('div', 'orig'); row.appendChild(orig);
      if (b.pdf && b.pdf.picturePages) row.appendChild(el('span', 'small', `${b.pdf.picturePages} picture page${b.pdf.picturePages === 1 ? '' : 's'} kept as images`));
      body.appendChild(row);
    }
    const acts = el('div', 'actions');
    const read = el('button', 'go', p && p.pct && !p.finishedAt ? 'Continue reading' : p && p.finishedAt ? 'Read again' : 'Start reading');
    read.onclick = async () => {
      closeSheet();
      if (p && p.finishedAt) { p.finishedAt = null; p.idx = 0; p.frac = 0; await db.put('progress', p); }
      openBook(b.id);
    };
    acts.appendChild(read);
    if (p && p.pct && !p.finishedAt) {
      const fin = el('button', 'pill', 'Mark finished');
      fin.onclick = async () => { p.finishedAt = Date.now(); await db.put('progress', p); closeSheet(); renderHome(); toast('Marked finished'); };
      acts.appendChild(fin);
    }
    body.appendChild(acts);
    db.byIndex('highlights', 'bookId', b.id).then(hs => {
      if (!hs.length) return;
      const hb = el('button', 'pill small-pill', `Your highlights (${hs.length})`); hb.onclick = () => highlightsSheet(openBook, b.id);
      const row = el('div', 'orig'); row.appendChild(hb); acts.after(row);
    });
    if (b.description) { body.appendChild(el('h3', null, 'About')); body.appendChild(el('p', 'sub', b.description)); }
    body.appendChild(el('h3', null, 'Shelf'));
    const pills = el('div', 'pills');
    SHELVES.forEach(s => {
      const pl = el('button', 'pill' + (b.shelf === s.id ? ' on' : ''), s.name);
      pl.onclick = async () => { b.shelf = s.id; b.shelfSetByHand = true; await db.put('books', b); pills.querySelectorAll('.pill').forEach(x => x.classList.toggle('on', x === pl)); renderHome(); };
      pills.appendChild(pl);
    });
    body.appendChild(pills);
    body.appendChild(el('h3', null, 'On this phone'));
    const rm = el('button', 'pill warn', 'Remove from library');
    let armed = false;
    rm.onclick = async () => {
      if (!armed) { armed = true; rm.textContent = 'Tap again to remove (highlights go too)'; return; }
      await db.removeBook(b.id); closeSheet(); renderHome(); toast(`Removed ${b.title}`);
    };
    body.appendChild(rm);
    body.appendChild(el('p', 'small', `${(b.size / 1048576).toFixed(1)} MB · added ${ago(b.addedAt)} · from ${b.fileName}`)).style.marginTop = '10px';
  });
}

function searchSheet() {
  openSheet(body => {
    const inp = el('input'); inp.type = 'search'; inp.placeholder = 'Title or author'; inp.setAttribute('aria-label', 'Search books');
    const res = el('div');
    body.append(inp, res);
    const run = () => {
      const q = inp.value.trim().toLowerCase();
      res.replaceChildren();
      books.filter(b => !q || (b.title + ' ' + (b.author || '')).toLowerCase().includes(q)).slice(0, 40).forEach(b => {
        const it = el('button', 'list-item');
        const tx = el('div'); tx.append(el('div', null, b.title), el('div', 'small', b.author || ''));
        it.append(coverEl(b), tx);
        it.onclick = () => { closeSheet(); bookSheet(b); };
        res.appendChild(it);
      });
    };
    inp.oninput = run; run();
    setTimeout(() => inp.focus(), 50);
  });
}

async function settingsSheet() {
  const name = await db.getMeta('name', 'Irsyad');
  let est = null; try { est = navigator.storage && await navigator.storage.estimate(); } catch (e) { /* ignore */ }
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false;
  openSheet(async body => {
    body.appendChild(el('h2', null, 'Settings'));
    body.appendChild(el('h3', null, 'Your name'));
    const inp = el('input'); inp.type = 'text'; inp.value = name; inp.onchange = async () => { await db.setMeta('name', inp.value.trim() || 'Irsyad'); renderHome(); };
    body.appendChild(inp);
    body.appendChild(el('h3', null, 'Backup'));
    body.appendChild(el('p', 'sub', 'Saves your places, highlights and shelves (not the books). Choose Drive in the share sheet to keep it safe.'));
    const acts = el('div', 'actions');
    const exp = el('button', 'go', 'Save backup'); exp.onclick = exportBackup;
    const imp = el('button', 'pill', 'Restore from backup'); imp.onclick = () => pickBackup();
    acts.append(exp, imp); body.appendChild(acts);
    body.appendChild(el('h3', null, 'Read aloud'));
    const vrow = el('div', 'actions'); const vb = el('button', 'pill', 'Choose voice'); vb.onclick = () => voiceSheet(); vrow.appendChild(vb); vrow.style.marginTop = '0'; body.appendChild(vrow);
    body.appendChild(el('p', 'small', 'For Microsoft’s Ryan voice on your phone (and reading on with the screen off), add an Azure Speech key: free tier, about half a million characters a month. Kept on this phone only.')).style.marginTop = '8px';
    const az = el('div', 'azure');
    const ak = el('input'); ak.type = 'password'; ak.autocomplete = 'off'; ak.placeholder = 'Azure Speech key'; ak.setAttribute('aria-label', 'Azure Speech key');
    const ar = el('input'); ar.type = 'text'; ar.placeholder = 'Region, e.g. southeastasia'; ar.setAttribute('aria-label', 'Azure region');
    db.getMeta('azure', null).then(a => { if (a && a.key) { ak.placeholder = 'Key saved on this phone'; ar.value = a.region; } });
    const arow = el('div', 'actions');
    const asv = el('button', 'pill', 'Save Azure key');
    asv.onclick = async () => { const cur = await db.getMeta('azure', null); const key = ak.value.trim() || (cur && cur.key); const region = ar.value.trim().toLowerCase(); if (!key || !/^[a-z0-9]+$/.test(region)) { toast('Add the key and a region like southeastasia'); return; } await db.setMeta('azure', { key, region, voice: 'en-GB-RyanNeural' }); await db.setMeta('voice', { engine: 'azure', name: '' }); ak.value = ''; ak.placeholder = 'Key saved on this phone'; toast('Ryan is now your reading voice'); };
    const arm = el('button', 'pill warn', 'Remove'); arm.onclick = async () => { await db.setMeta('azure', null); await db.setMeta('voice', { engine: 'system', name: '' }); ak.placeholder = 'Azure Speech key'; ar.value = ''; toast('Azure key removed'); };
    arow.append(asv, arm); az.append(ak, ar, arow); body.appendChild(az);
    await claudeSettings(body);
    body.appendChild(el('h3', null, 'Covers'));
    const cov = el('button', 'pill', 'Look for missing covers now');
    cov.onclick = async () => { const all = await db.all('books'); for (const b of all) if (!b.cover && !b.coverUrl) { b.coverChecked = false; await db.put('books', b); } closeSheet(); toast('Looking for covers…'); await enrichMissing(); renderHome(); toast('Covers updated'); };
    body.appendChild(cov);
    body.appendChild(el('h3', null, 'Storage'));
    const used = est ? `${(est.usage / 1048576).toFixed(0)} MB used of ${(est.quota / 1073741824).toFixed(1)} GB available` : 'Unknown';
    body.appendChild(el('p', 'sub', `${books.length} books · ${used} · ${persisted ? 'kept safe from automatic clean-up' : 'not yet protected from clean-up (install the app to fix)'}`));
    body.appendChild(el('p', 'small', `Shelf ${VERSION}. Books stay on this phone; only a title and author go to Google Books when a cover is missing, a single word to the dictionary when you tap Define, and (only when you ask) the pages you have already read to Claude, or a paragraph at a time to Azure when Ryan reads aloud.`)).style.marginTop = '18px';
  });
}

async function exportBackup() {
  const data = { app: 'shelf', version: 1, exportedAt: new Date().toISOString(), books: (await db.all('books')).map(b => ({ id: b.id, key: b.key, title: b.title, author: b.author, shelf: b.shelf, shelfSetByHand: b.shelfSetByHand })), progress: await db.all('progress'), highlights: await db.all('highlights') };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const fname = `shelf-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([blob], fname, { type: 'application/json' });
  try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: 'Shelf backup' }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fname; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function pickBackup() {
  const i = document.createElement('input'); i.type = 'file'; i.accept = '.json,application/json';
  i.onchange = async () => {
    try {
      const d = JSON.parse(await i.files[0].text());
      if (d.app !== 'shelf') throw new Error('Not a Shelf backup');
      const mine = await db.all('books');
      const idFor = x => (mine.find(b => b.id === x.id) || mine.find(b => b.key === x.key) || {}).id;
      let n = 0;
      for (const sb of d.books || []) { const id = idFor(sb); const b = mine.find(m => m.id === id); if (b && sb.shelfSetByHand) { b.shelf = sb.shelf; b.shelfSetByHand = true; await db.put('books', b); } }
      let hn = 0;
      for (const p of d.progress || []) {
        const id = idFor({ id: p.bookId, key: ((d.books || []).find(x => x.id === p.bookId) || {}).key });
        if (!id) continue;
        const cur = await db.get('progress', id);
        if (!cur || (p.updatedAt || 0) > (cur.updatedAt || 0)) { await db.put('progress', sanitizeProgress({ ...p, bookId: id })); n++; }
      }
      for (const h of d.highlights || []) {
        if (typeof h.id !== 'string' || typeof h.text !== 'string') continue;
        const id = idFor({ id: h.bookId, key: ((d.books || []).find(x => x.id === h.bookId) || {}).key });
        if (!id) continue;
        await db.put('highlights', { id: h.id, bookId: id, idx: +h.idx || 0, start: +h.start || 0, text: h.text.slice(0, 2000), createdAt: +h.createdAt || Date.now(), reviewedAt: +h.reviewedAt || 0, reviews: +h.reviews || 0, starred: h.starred === true, faded: h.faded === true }); hn++;
      }
      closeSheet(); renderHome(); toast(`Restored ${n} reading places and ${hn} highlights${mine.length ? '' : '. Add the books first, then restore again.'}`);
    } catch (e) { toast('That file could not be restored'); }
  };
  i.click();
}
function sanitizeProgress(p) {
  return { bookId: String(p.bookId), idx: +p.idx || 0, frac: Math.min(1, Math.max(0, +p.frac || 0)), pct: +p.pct || 0, updatedAt: +p.updatedAt || 0, openedAt: +p.openedAt || 0, finishedAt: p.finishedAt ? +p.finishedAt : null, minutes: +p.minutes || 0, days: typeof p.days === 'object' && p.days ? p.days : {} };
}

async function onPick(e) {
  const files = e.target.files;
  if (!files || !files.length) return;
  await runImport(files);
  e.target.value = '';
}

async function runImport(files) {
  toast(`Opening ${files.length} file${files.length === 1 ? '' : 's'}…`, 0);
  const s = await importFiles(files, (i, n, name, detail) => toast(detail ? `Turning ${name.replace(/\.pdf$/i, '')} into a book: ${detail}` + (n > 1 ? ` (book ${i} of ${n})` : '') : `Adding ${i} of ${n}…`, 0));
  hideToast();
  await renderHome();
  openSheet(b => {
    b.appendChild(el('h2', null, s.added.length ? `Added ${s.added.length} book${s.added.length === 1 ? '' : 's'}` : 'Nothing new to add'));
    if (s.dupes.length) b.appendChild(el('p', 'sub', `Skipped ${s.dupes.length} duplicate${s.dupes.length === 1 ? '' : 's'}.`));
    if (s.failed.length) {
      b.appendChild(el('h3', null, 'Could not add'));
      s.failed.forEach(f => b.appendChild(el('p', 'small', `${f.name}: ${f.why}`)));
    }
    const missing = s.added.filter(x => !x.cover).length;
    if (missing) b.appendChild(el('p', 'small', `${missing} without a built-in cover: looking them up now; any still missing get a house cover.`)).style.marginTop = '12px';
  });
  enrichMissing(() => {}).then(() => { if (!isOpen()) renderHome(); });
}

async function boot() {
  $('btnAdd').onclick = () => $('filePick').click();
  $('emptyAdd').onclick = () => $('filePick').click();
  $('filePick').onchange = onPick;
  $('btnSearch').onclick = searchSheet;
  $('btnSettings').onclick = settingsSheet;
  $('btnHl').onclick = () => highlightsSheet(openBook, null, renderHome);
  $('scrim').onclick = closeSheet;
  await initReader(() => renderHome());
  await renderHome();
  await takeShared();
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* ignore */ }
  enrichMissing().then(() => { if (!isOpen()) renderHome(); });
  window.addEventListener('online', () => enrichMissing().then(() => { if (!isOpen()) renderHome(); }));
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      if (isOpen()) toast('Shelf updated. It will refresh when you go back to the library.', 4000);
      else toast('Shelf updated', 2500, { label: 'Refresh', run: () => location.reload() });
    });
  }
}

// Books shared to Shelf from another app (Drive: Share > Shelf). The service worker parks them in a cache.
async function takeShared() {
  if (!/[?&]shared=1/.test(location.search) || !('caches' in window)) return;
  history.replaceState(null, '', location.pathname);
  try {
    const c = await caches.open('shelf-inbox');
    const files = [];
    for (const req of await c.keys()) {
      const r = await c.match(req);
      const name = decodeURIComponent(new URL(req.url).pathname.split('/').pop());
      files.push(new File([await r.blob()], name, { type: r.headers.get('content-type') || '' }));
      await c.delete(req);
    }
    if (files.length) await runImport(files);
  } catch (e) { toast('Could not open the shared files'); }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
