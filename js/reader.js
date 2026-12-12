// The reader: one chapter at a time, scroll to read, position saved as you go.
import { db } from './db.js';
import { openEpub, renderChapter } from './epub.js';
import { $, el, openSheet, closeSheet, toast, chapterLabel, overallPct, minutesLeftInChapter, today, glowColour } from './ui.js';
import { shareQuote } from './quotecard.js';
import { initListen, startListening, stopListening, chapterChanged, isListening } from './listen.js';
import { askSheet, previouslyOn } from './ask.js';
import { translateSheet, translateSelection, bookTr, chapterTr } from './translate.js';

const AWAY = 18 * 3600000; // "Previously on" shows when you come back after this long

let book = null;      // book record
let ep = null;        // parsed epub (zip etc.)
let idx = 0;          // spine index
let urls = [];        // blob urls for this chapter's images
let content = null;   // element holding the chapter
let saveTimer = null;
let lastActivity = 0;
let tickTimer = null;
let onExit = null;
let prefs = { theme: 'night', fs: 18, lh: 1.68 };

export async function initReader(exitCb) {
  onExit = exitCb;
  prefs = Object.assign(prefs, await db.getMeta('reading', {}));
  applyPrefs();
  $('rBack').onclick = () => close();
  $('rToc').onclick = showToc;
  $('rAa').onclick = showAa;
  $('nextChap').onclick = () => go(idx + 1, 0);
  $('rListen').onclick = () => (isListening() ? stopListening() : startListening());
  $('rAsk').onclick = () => book && askSheet(ctx());
  $('rTr').onclick = () => book && translateSheet(ctx());
  await initListen({ content: () => content, title: () => (book ? book.title : 'Shelf'), next: async () => { if (!book || idx >= book.spine.length - 1) return false; await go(idx + 1, 0); return true; } });
  window.addEventListener('scroll', onScroll, { passive: true });
  document.addEventListener('selectionchange', onSel);
  $('selbar').addEventListener('mousedown', e => e.preventDefault());
  $('selbar').addEventListener('click', onSelAction);
  $('page').addEventListener('click', onPageClick);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
}

function applyPrefs() {
  document.body.classList.remove('night', 'paper', 'day');
  document.body.classList.add(prefs.theme);
  const r = $('read');
  r.style.setProperty('--fs', prefs.fs + 'px');
  r.style.setProperty('--lh', String(prefs.lh));
}

export function isOpen() { return $('read').classList.contains('on'); }

export async function openBook(id, at) {
  book = await db.get('books', id);
  if (!book) { toast('That book is no longer on this phone.'); return; }
  const f = await db.get('files', id);
  ep = await openEpub(f.blob);
  const p = (await db.get('progress', id)) || { bookId: id, idx: firstTextIdx(), frac: 0, minutes: 0, days: {} };
  const before = { ...p };
  p.openedAt = Date.now();
  await db.put('progress', p);
  $('rTitle').textContent = book.title;
  $('home').classList.remove('on'); $('read').classList.add('on');
  document.querySelector('meta[name=theme-color]').content = getComputedStyle($('read')).getPropertyValue('--bg').trim() || '#1c1814';
  const target = at || p;
  await go(target.idx, target.frac, null, null, at && at.hl);
  if (!at && before.updatedAt && Date.now() - before.updatedAt > AWAY && (before.pct || 0) > 0.3 && (await db.getMeta('recapOn', true))) {
    setTimeout(() => { if (book && book.id === id) previouslyOn(ctx(), before, true); }, 350);
  }
  clearInterval(tickTimer);
  tickTimer = setInterval(tick, 30000);
  lastActivity = Date.now();
}

function firstTextIdx() {
  // skip cover/title pages: first spine item with a fair amount of text
  const i = book.lens.findIndex(n => n > 1200);
  const toc = (book.toc || []).filter(e => book.lens[e.idx] > 300);
  const t = toc.find(e => /^(chapter|prologue|part (one|1|i)\b|book (one|1|i)\b|one\b|1\b|i\b)/i.test(e.label)) || toc[0];
  return t ? t.idx : Math.max(0, i);
}

export function ctx() { return { book, ep, idx, content, goTo: (i, para) => { closeSheet(); go(i, 0, null, para); }, reload: () => go(idx, currentFrac()) }; }
export function recapNow() { if (book) db.get('progress', book.id).then(p => previouslyOn(ctx(), p, false)); }

async function close() {
  stopListening();
  await saveNow();
  clearInterval(tickTimer);
  urls.forEach(u => URL.revokeObjectURL(u)); urls = [];
  $('selbar').hidden = true;
  $('read').classList.remove('on'); $('home').classList.add('on');
  document.body.classList.remove('paper', 'day'); document.body.classList.add('night');
  document.querySelector('meta[name=theme-color]').content = '#0f0d0c';
  book = null; ep = null;
  window.scrollTo(0, 0);
  onExit && onExit();
}

async function go(i, frac, anchor, para, hlId) {
  if (!book) return;
  if (i < 0 || i >= book.spine.length) return;
  idx = i;
  $('selbar').hidden = true;
  const old = urls; urls = [];
  const frag = await renderChapter(ep, idx, urls);
  old.forEach(u => URL.revokeObjectURL(u));
  const page = $('page');
  page.replaceChildren();
  const isStart = (book.toc || []).some(t => t.idx === idx);
  const firstHead = frag.querySelector('h1,h2,h3');
  const label = chapterLabel(book, idx);
  let kicker = label;
  if (firstHead && label) {
    const ht = firstHead.textContent.trim();
    if (norm(ht) === norm(label)) kicker = '';
    else if (ht && label.toLowerCase().includes(ht.toLowerCase())) kicker = label.slice(0, label.toLowerCase().indexOf(ht.toLowerCase())).replace(/[\s:.\-–—]+$/, '');
  }
  if (isStart && kicker) page.appendChild(el('div', 'chap', kicker));
  content = el('div'); content.id = 'content';
  content.appendChild(frag);
  const tr = await chapterTr(book, idx);
  let trView = false;
  if (tr) {
    const t = await bookTr(book);
    trView = t.view === 'en';
    if (trView) content.replaceChildren(...tr.paras.map(trPara));
    const tg = el('button', 'tr-toggle', trView ? 'English · show original' : 'Original · show English');
    tg.onclick = async () => { const t2 = await bookTr(book); t2.view = trView ? 'orig' : 'en'; await db.setMeta('tr:book:' + book.id, t2); go(idx, currentFrac()); };
    page.appendChild(tg);
  }
  page.appendChild(content);
  if (isStart) {
    const p = Array.from(content.querySelectorAll('p')).find(x => x.textContent.trim().length > 80);
    if (p) p.classList.add('drop');
  }
  if (!trView) await applyHighlights();
  $('chapEnd').hidden = idx >= book.spine.length - 1;
  $('nextChap').textContent = idx >= book.spine.length - 1 ? 'The end' : 'Next chapter';
  requestAnimationFrame(() => {
    if (hlId) {
      const m = content.querySelector(`mark[data-h="${CSS.escape(hlId)}"]`);
      if (m) { m.scrollIntoView({ block: 'center' }); m.classList.add('flash'); updateFooter(); return; }
    }
    if (para != null) {
      const leaves = Array.from(content.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,dt,dd,div')).filter(b => !b.querySelector('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,dt,dd,div') && b.textContent.trim());
      const t = leaves[Math.min(para, leaves.length - 1)];
      if (t) { t.scrollIntoView({ block: 'start' }); window.scrollBy(0, -70); t.classList.add('flash'); updateFooter(); return; }
    }
    if (anchor) {
      const t = document.getElementById('b-' + anchor);
      if (t) { t.scrollIntoView(); updateFooter(); return; }
    }
    const max = scrollMax();
    window.scrollTo(0, Math.round(max * (frac || 0)));
    updateFooter();
  });
  scheduleSave();
  setTimeout(chapterChanged, 60);
}
// A translated paragraph: *asterisks* mark inner/telepathic speech, shown in italics.
function trPara(text) {
  const p = el('p');
  text.split(/\*([^*\n]+)\*/).forEach((part, i) => { if (!part) return; p.appendChild(i % 2 ? el('em', null, part) : document.createTextNode(part)); });
  return p;
}
function norm(s) { return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }

function scrollMax() { return Math.max(1, document.documentElement.scrollHeight - window.innerHeight); }
function currentFrac() { return Math.min(1, Math.max(0, window.scrollY / scrollMax())); }

function onScroll() {
  if (!book || !isOpen()) return;
  lastActivity = Date.now();
  updateFooter();
  scheduleSave();
}

function updateFooter() {
  const frac = currentFrac();
  const pct = overallPct(book, idx, frac);
  const left = minutesLeftInChapter(book, idx, frac);
  $('rLeft').textContent = `${left} min left`;
  $('rPct').textContent = `${Math.floor(pct)}%`;
  $('rProg').style.width = pct + '%';
}

function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 700); }
async function saveNow() {
  if (!book) return;
  clearTimeout(saveTimer);
  const p = (await db.get('progress', book.id)) || { bookId: book.id, minutes: 0, days: {} };
  p.idx = idx; p.frac = currentFrac(); p.pct = overallPct(book, idx, p.frac); p.updatedAt = Date.now();
  if (idx >= book.spine.length - 1 && p.frac > 0.95 && !p.finishedAt) { p.finishedAt = Date.now(); toast(`Finished ${book.title}.`); }
  await db.put('progress', p);
}

async function tick() {
  if (!book || document.hidden || Date.now() - lastActivity > 120000) return;
  const p = await db.get('progress', book.id); if (!p) return;
  p.minutes = (p.minutes || 0) + 0.5;
  p.days = p.days || {}; p.days[today()] = (p.days[today()] || 0) + 0.5;
  await db.put('progress', p);
}

// ---------- contents + settings ----------
function showToc() {
  openSheet(b => {
    b.appendChild(el('h2', null, 'Contents'));
    const list = el('div', 'toc');
    const entries = (book.toc && book.toc.length) ? book.toc : book.heads.map((h, i) => ({ label: h || `Part ${i + 1}`, idx: i })).filter(e => book.lens[e.idx] > 200);
    let curIdx = -1; entries.forEach((e, k) => { if (e.idx <= idx) curIdx = k; });
    entries.forEach((e, k) => {
      const a = el('a', k === curIdx ? 'cur' : '', e.label); a.href = '#';
      a.onclick = ev => { ev.preventDefault(); closeSheet(); go(e.idx, 0); };
      list.appendChild(a);
    });
    b.appendChild(list);
    setTimeout(() => { const c = list.querySelector('.cur'); if (c) c.scrollIntoView({ block: 'center' }); }, 30);
  });
}

function showAa() {
  openSheet(b => {
    b.appendChild(el('h2', null, 'Reading'));
    b.appendChild(el('h3', null, 'Theme'));
    const themes = el('div', 'pills');
    [['night', 'Night'], ['paper', 'Paper'], ['day', 'Day']].forEach(([k, n]) => {
      const p = el('button', 'pill' + (prefs.theme === k ? ' on' : ''), n);
      p.onclick = () => { prefs.theme = k; savePrefs(); themes.querySelectorAll('.pill').forEach(x => x.classList.toggle('on', x === p)); };
      themes.appendChild(p);
    });
    b.appendChild(themes);
    b.appendChild(el('h3', null, 'Text size'));
    const sz = el('div', 'pills');
    const lab = el('span', 'pill', prefs.fs + ' px');
    const minus = el('button', 'pill', 'A−'); const plus = el('button', 'pill', 'A+');
    minus.onclick = () => { prefs.fs = Math.max(14, prefs.fs - 1); lab.textContent = prefs.fs + ' px'; savePrefs(true); };
    plus.onclick = () => { prefs.fs = Math.min(28, prefs.fs + 1); lab.textContent = prefs.fs + ' px'; savePrefs(true); };
    sz.append(minus, lab, plus); b.appendChild(sz);
    b.appendChild(el('h3', null, 'Line spacing'));
    const lh = el('div', 'pills');
    [[1.5, 'Snug'], [1.68, 'Book'], [1.85, 'Airy']].forEach(([v, n]) => {
      const p = el('button', 'pill' + (prefs.lh === v ? ' on' : ''), n);
      p.onclick = () => { prefs.lh = v; savePrefs(true); lh.querySelectorAll('.pill').forEach(x => x.classList.toggle('on', x === p)); };
      lh.appendChild(p);
    });
    b.appendChild(lh);
    b.appendChild(el('h3', null, 'Coming back to a book'));
    const rc = el('div', 'pills');
    const tog = el('button', 'pill', '…');
    db.getMeta('recapOn', true).then(v => { tog.textContent = v ? '“Previously on” after a day away: on' : '“Previously on” after a day away: off'; tog.classList.toggle('on', v); });
    tog.onclick = async () => { const v = !(await db.getMeta('recapOn', true)); await db.setMeta('recapOn', v); tog.textContent = v ? '“Previously on” after a day away: on' : '“Previously on” after a day away: off'; tog.classList.toggle('on', v); };
    const now = el('button', 'pill', 'Recap now'); now.onclick = () => { closeSheet(); recapNow(); };
    rc.append(tog, now); b.appendChild(rc);
  });
}
function savePrefs(keepPlace) {
  const f = currentFrac();
  applyPrefs();
  db.setMeta('reading', prefs);
  document.querySelector('meta[name=theme-color]').content = getComputedStyle($('read')).getPropertyValue('--bg').trim();
  if (keepPlace) requestAnimationFrame(() => window.scrollTo(0, Math.round(scrollMax() * f)));
}

// ---------- selection: highlight / define / share / copy ----------
function selectionInPage() {
  const s = window.getSelection();
  if (!s || s.isCollapsed || !s.rangeCount || !content) return null;
  const r = s.getRangeAt(0);
  if (!content.contains(r.commonAncestorContainer)) return null;
  const text = s.toString().replace(/\s+/g, ' ').trim();
  return text.length > 1 ? { s, r, text } : null;
}
function onSel() { if (isOpen()) $('selbar').hidden = !selectionInPage(); }

async function onSelAction(e) {
  const act = e.target.closest('button') && e.target.closest('button').dataset.act;
  const sel = selectionInPage();
  if (!act || !sel) return;
  if (act === 'hl') {
    const start = offsetOf(sel.r.startContainer, sel.r.startOffset);
    const h = { id: crypto.randomUUID(), bookId: book.id, idx, start, text: sel.text, createdAt: Date.now() };
    await db.put('highlights', h);
    markRange(sel.r, h.id);
    toast('Highlighted');
  } else if (act === 'ask') {
    askSheet(ctx(), `About “${sel.text.length > 160 ? sel.text.slice(0, 157) + '…' : sel.text}”: what does this mean, and who or what is it about?`);
  } else if (act === 'tr') {
    translateSelection(ctx(), sel.text);
  } else if (act === 'def') {
    define(sel.text);
  } else if (act === 'share') {
    shareQuote(sel.text, book, glowColour(book));
  } else if (act === 'copy') {
    try { await navigator.clipboard.writeText(`“${sel.text}” (${book.title}${book.author ? ', ' + book.author : ''})`); toast('Copied'); } catch (err) { toast('Copy blocked by the browser'); }
  }
  sel.s.removeAllRanges();
  $('selbar').hidden = true;
}

function textNodes(root) {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const out = []; let n; while ((n = w.nextNode())) out.push(n); return out;
}
function offsetOf(node, off) {
  let total = 0;
  for (const t of textNodes(content)) {
    if (t === node) return total + off;
    total += t.nodeValue.length;
  }
  return total;
}
function rangeAt(start, len) {
  let pos = 0; const r = document.createRange(); let started = false;
  for (const t of textNodes(content)) {
    const l = t.nodeValue.length;
    if (!started && start < pos + l) { r.setStart(t, start - pos); started = true; }
    if (started && start + len <= pos + l) { r.setEnd(t, start + len - pos); return r; }
    pos += l;
  }
  return null;
}
function markRange(range, id) {
  const nodes = textNodes(content).filter(t => range.intersectsNode(t));
  nodes.forEach(t => {
    let s = 0, e = t.nodeValue.length;
    if (t === range.startContainer) s = range.startOffset;
    if (t === range.endContainer) e = range.endOffset;
    if (e <= s || !t.nodeValue.slice(s, e).trim()) return;
    let mid = t;
    if (s > 0) mid = t.splitText(s);
    if (e - s < mid.nodeValue.length) mid.splitText(e - s);
    const m = document.createElement('mark'); m.dataset.h = id;
    mid.parentNode.insertBefore(m, mid); m.appendChild(mid);
  });
}
async function applyHighlights() {
  const hs = (await db.byIndex('highlights', 'bookId', book.id)).filter(h => h.idx === idx);
  if (!hs.length) return;
  const full = textNodes(content).map(t => t.nodeValue).join('');
  const flat = full.replace(/\s/g, ' ');
  for (const h of hs) {
    // stored text has collapsed spaces; search in a space-normalised copy near the saved offset
    const want = h.text;
    let at = findLoose(flat, want, Math.max(0, h.start - 300));
    if (at.i < 0) at = findLoose(flat, want, 0);
    if (at.i < 0) continue;
    const r = rangeAt(at.i, at.len);
    if (r) markRange(r, h.id);
  }
}
function findLoose(hay, needle, from) {
  // match ignoring runs of whitespace
  const pat = needle.split(' ').map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const re = new RegExp(pat, 'g'); re.lastIndex = from;
  const m = re.exec(hay);
  return m ? { i: m.index, len: m[0].length } : { i: -1, len: 0 };
}

async function onPageClick(e) {
  const a = e.target.closest('a[data-href]');
  if (a) {
    e.preventDefault();
    const [path, frag] = a.dataset.href.split('#');
    const i = book.spine.indexOf(path);
    if (i >= 0) go(i, 0, frag); else if (frag) { const t = document.getElementById('b-' + frag); if (t) t.scrollIntoView(); }
    return;
  }
  if (isListening() && window.getSelection().isCollapsed && !e.target.closest('mark[data-h]')) {
    const leaf = e.target.closest('p,h1,h2,h3,h4,h5,h6,li,blockquote,dt,dd,div');
    if (leaf && content.contains(leaf)) { startListening(leaf); return; }
  }
  const m = e.target.closest('mark[data-h]');
  if (m && window.getSelection().isCollapsed) {
    const h = await db.get('highlights', m.dataset.h);
    if (!h) return;
    openSheet(b => {
      b.appendChild(el('h2', null, 'Highlight'));
      const q = el('p', null, `“${h.text}”`); q.style.fontFamily = 'var(--serif)'; q.style.fontStyle = 'italic'; q.style.fontSize = '17px'; q.style.marginTop = '8px';
      b.appendChild(q);
      const acts = el('div', 'actions');
      const share = el('button', 'go', 'Share as card'); share.onclick = () => { closeSheet(); shareQuote(h.text, book, glowColour(book)); };
      const rm = el('button', 'pill warn', 'Remove highlight');
      rm.onclick = async () => {
        await db.del('highlights', h.id);
        content.querySelectorAll(`mark[data-h="${h.id}"]`).forEach(x => x.replaceWith(...x.childNodes));
        content.normalize(); closeSheet(); toast('Highlight removed');
      };
      acts.append(share, rm); b.appendChild(acts);
    });
  }
}

async function define(text) {
  const word = (text.match(/[A-Za-z][A-Za-z'-]*/) || [''])[0].toLowerCase();
  if (!word) return;
  openSheet(b => { b.appendChild(el('div', 'def-word', word)); b.appendChild(el('p', 'sub', 'Looking it up…')); });
  if (!navigator.onLine) { fill(word, null, 'Definitions need a connection. Highlight it and look later.'); return; }
  try {
    const r = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word), { referrerPolicy: 'no-referrer' });
    if (!r.ok) { fill(word, null, 'No definition found.'); return; }
    fill(word, await r.json());
  } catch (e) { fill(word, null, 'Could not reach the dictionary.'); }
}
function fill(word, data, msg) {
  const b = $('sheetBody'); if ($('sheet').hidden) return;
  b.replaceChildren(el('div', 'def-word', word));
  if (!data) { b.appendChild(el('p', 'sub', msg)); return; }
  const e = data[0];
  if (e.phonetic) b.appendChild(el('div', 'small', e.phonetic));
  (e.meanings || []).slice(0, 3).forEach(m => {
    b.appendChild(el('div', 'def-pos', m.partOfSpeech));
    (m.definitions || []).slice(0, 2).forEach(d => b.appendChild(el('p', null, d.definition)));
  });
}
