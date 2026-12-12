// Shared bits: sheets, toasts, covers, small helpers.
import { houseColour } from './library.js';

export const $ = id => document.getElementById(id);
export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

let closeHook = null;
export function openSheet(build, onClose) {
  const body = $('sheetBody');
  body.replaceChildren();
  build(body);
  $('scrim').hidden = false; $('sheet').hidden = false;
  $('sheet').scrollTop = 0;
  closeHook = onClose || null;
}
export function closeSheet() {
  $('scrim').hidden = true; $('sheet').hidden = true;
  $('sheetBody').replaceChildren();
  const h = closeHook; closeHook = null; if (h) h();
}

let toastTimer = null;
export function toast(msg, ms = 2600, action) {
  const t = $('toast');
  t.replaceChildren(document.createTextNode(msg));
  if (action) {
    const b = el('button', null, ' ' + action.label);
    b.style.color = '#d8b77a'; b.style.marginLeft = '8px';
    b.onclick = action.run; t.appendChild(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
export function hideToast() { $('toast').hidden = true; }

const coverUrls = new Map();
export function coverURL(book) {
  if (!book.cover) return book.coverUrl || null;
  const k = book.id + ':' + book.cover.size;
  if (!coverUrls.has(k)) coverUrls.set(k, URL.createObjectURL(book.cover));
  return coverUrls.get(k);
}
export function coverEl(book, big) {
  const c = el('div', 'cover' + (big ? ' big' : ''));
  const url = coverURL(book);
  if (url) {
    const img = el('img'); img.alt = ''; img.src = url; img.referrerPolicy = 'no-referrer';
    img.onerror = () => { img.remove(); house(c, book); };
    c.appendChild(img);
  } else house(c, book);
  return c;
}
function house(c, book) {
  const col = houseColour(book);
  c.classList.add('house');
  c.style.background = `linear-gradient(160deg,${col.top},${col.bottom})`;
  c.append(el('div', 'orb'), el('div', 'band'), el('div', 't', book.title), el('div', 'a', book.author || ''));
}
export function glowColour(book) { return book.colour || houseColour(book).glow; }

const NUM = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen', 'Twenty'];
export function numWord(n) { return n <= 20 ? NUM[n] : String(n); }

export function ago(ts) {
  const d = (Date.now() - ts) / 86400000;
  if (d < 1) return 'today';
  if (d < 2) return 'yesterday';
  if (d < 7) return `${Math.floor(d)} days ago`;
  if (d < 31) { const w = Math.floor(d / 7); return w === 1 ? 'last week' : `${numWord(w).toLowerCase()} weeks ago`; }
  const m = Math.floor(d / 30.4);
  if (m < 12) return m === 1 ? 'a month ago' : `${numWord(m).toLowerCase()} months ago`;
  return 'over a year ago';
}

// Reading speed: ~230 words a minute, ~5.7 characters a word.
export const CHARS_PER_MIN = 230 * 5.7;
export function chapterLabel(book, idx) {
  let lab = '';
  for (const t of book.toc || []) { if (t.idx <= idx) lab = t.label; else break; }
  return lab || book.heads[idx] || `Part ${idx + 1}`;
}
export function overallPct(book, idx, frac) {
  if (!book.chars) return 0;
  let before = 0; for (let i = 0; i < idx; i++) before += book.lens[i] || 0;
  return Math.min(100, ((before + (book.lens[idx] || 0) * frac) / book.chars) * 100);
}
export function minutesLeftInChapter(book, idx, frac) {
  // count until the next table-of-contents entry, so split chapters read as one
  let end = book.spine.length;
  for (const t of book.toc || []) if (t.idx > idx) { end = t.idx; break; }
  let chars = (book.lens[idx] || 0) * (1 - frac);
  for (let i = idx + 1; i < end; i++) chars += book.lens[i] || 0;
  return Math.max(1, Math.round(chars / CHARS_PER_MIN));
}
export function today() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
