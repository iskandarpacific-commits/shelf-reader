// Plain text of what has been read so far, cut into passages, plus a tiny on-phone search (BM25).
// Spoiler rule: nothing after the reader's position ever leaves this file.
import { chapterLabel } from './ui.js';

const BLOCKS = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,dt,dd,div';

// Paragraph texts of one chapter, straight from the EPUB (no images, no rendering).
export async function chapterParas(ep, i) {
  const f = ep.zip.file(ep.spine[i]) || ep.zip.file(Object.keys(ep.zip.files).find(n => n.toLowerCase() === ep.spine[i].toLowerCase()));
  if (!f) return [];
  const doc = new DOMParser().parseFromString(await f.async('string'), 'text/html');
  return parasOf(doc.body);
}

// Paragraph texts of a rendered element; with `until` (a y position), only blocks that start above it.
export function parasOf(root, until) {
  if (!root) return [];
  const out = [];
  const leaves = Array.from(root.querySelectorAll(BLOCKS)).filter(b => !b.querySelector(BLOCKS) && !b.closest('script,style'));
  for (const b of leaves) {
    if (until != null && b.getBoundingClientRect().top > until) break;
    const t = b.textContent.replace(/\s+/g, ' ').trim();
    if (t) out.push(t);
  }
  if (!leaves.length) { const t = (root.textContent || '').replace(/\s+/g, ' ').trim(); if (t) out.push(t); }
  return out;
}

// Book chapters before the current one are cached per session (opening a 1,000-page book once is enough).
const cache = new Map(); // bookId -> Map(idx -> paras)
export async function readSoFar(book, ep, idx, currentParas) {
  let m = cache.get(book.id);
  if (!m) { m = new Map(); cache.set(book.id, m); }
  const chapters = [];
  for (let i = 0; i < idx; i++) {
    if (!m.has(i)) m.set(i, await chapterParas(ep, i));
    if (m.get(i).length) chapters.push({ idx: i, label: chapterLabel(book, i), paras: m.get(i) });
  }
  if (currentParas.length) chapters.push({ idx, label: chapterLabel(book, idx), paras: currentParas, current: true });
  return chapters;
}

// ~900-character passages, never crossing a chapter.
export function passages(chapters, size = 900) {
  const out = [];
  for (const c of chapters) {
    let buf = ''; let start = 0; let k = 0;
    c.paras.forEach((p, j) => {
      if (!buf) start = j;
      buf += (buf ? '\n' : '') + p;
      if (buf.length >= size) { out.push({ idx: c.idx, label: c.label, para: start, text: buf, n: k++ }); buf = ''; }
    });
    if (buf) out.push({ idx: c.idx, label: c.label, para: start, text: buf, n: k++ });
  }
  out.forEach((p, i) => { p.order = i; });
  return out;
}

const STOP = new Set('a an and are as at be but by did do does for from had has have he her him his how i if in into is it its me my of on or our she so that the their them then there they this to was we were what when where which who whom why will with would you your about after again also any been before being both can could each just more most not now only other over same should some such than these those through under until very while'.split(' '));
function terms(s) { return (s.toLowerCase().match(/[a-z0-9À-ɏ']+/g) || []).map(w => w.replace(/'s$/, '').replace(/'/g, '')).filter(w => w.length > 1 && !STOP.has(w)); }

// Top passages for a question. Names and rare words count most; a slight lean towards recent pages.
export function search(ps, question, k = 6) {
  const q = Array.from(new Set(terms(question)));
  if (!q.length || !ps.length) return [];
  const docs = ps.map(p => terms(p.text));
  const avg = docs.reduce((a, d) => a + d.length, 0) / docs.length || 1;
  const df = new Map(q.map(t => [t, docs.filter(d => d.includes(t)).length]));
  const N = docs.length;
  const scored = ps.map((p, i) => {
    const d = docs[i]; let s = 0;
    for (const t of q) {
      const n = df.get(t); if (!n) continue;
      const tf = d.filter(x => x === t).length; if (!tf) continue;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      s += idf * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * d.length / avg));
    }
    return { p, s: s ? s * (1 + 0.15 * (i / N)) : 0 };
  }).filter(x => x.s > 0);
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, k).map(x => x.p);
}

// The last `chars` characters read, as whole paragraphs.
export function tail(chapters, chars) {
  const out = []; let n = 0;
  for (let c = chapters.length - 1; c >= 0 && n < chars; c--) {
    const ch = chapters[c]; const paras = [];
    for (let j = ch.paras.length - 1; j >= 0 && n < chars; j--) { paras.unshift(ch.paras[j]); n += ch.paras[j].length; }
    out.unshift({ label: ch.label, idx: ch.idx, text: paras.join('\n') });
  }
  return out;
}
