// Import, dedupe, covers and shelves.
import { db } from './db.js';
import { openEpub, readCover, measureSpine } from './epub.js';
import { pdfToEpub } from './pdf.js';

export const SHELVES = [
  { id: 'ideas', name: 'Ideas & history', hue: 28 },
  { id: 'worlds', name: 'Worlds', hue: 210 },
  { id: 'stories', name: 'Stories', hue: 340 },
  { id: 'ln', name: 'Light novels', hue: 300 },
  { id: 'craft', name: 'Craft', hue: 150 }
];

const AUTHORS = {
  ideas: ['pinker', 'kahneman', 'dennett', 'dennet', 'kissinger', 'meacham', 'harari', 'diamond', 'fukuyama', 'acemoglu', 'gladwell', 'sapolsky', 'dawkins', 'taleb'],
  worlds: ['martin', 'tolkien', 'rothfuss', 'pratchett', 'gaiman', 'riordan', 'sanderson', 'le guin', 'herbert', 'asimov', 'connolly', 'golden', 'denning', 'jordan', 'abercrombie'],
  craft: ['lukeman', 'king', 'zinsser', 'strunk', 'lamott']
};

export function normalise(s) {
  return (s || '').toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/--.*$/, ' ')
    .replace(/[:_].*$/, ' ')
    .replace(/^(the|a|an)\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
function surname(author) {
  const a = (author || '').trim();
  if (!a) return '';
  if (a.includes(',')) return a.split(',')[0].trim();
  const parts = a.split(/\s+/);
  return parts[parts.length - 1];
}
export function shortAuthor(author) { return surname(author); }

export function classify(meta, extraCats = []) {
  const subj = (meta.subjects || []).concat(extraCats).join(' ').toLowerCase();
  const a = (meta.author || '').toLowerCase();
  const t = (meta.title || '').toLowerCase();
  const pub = (meta.publisher || '').toLowerCase();
  if (/light novel/.test(subj) || /j-novel|yen press|seven seas|cross infinite/.test(pub) || /^ja/.test(meta.language || '')) return 'ln';
  if (/authorship|writing|creative writing|language arts/.test(subj) || /first five pages|characters and viewpoint/.test(t)) return 'craft';
  if (AUTHORS.craft.some(n => a.includes(n)) && /writ/.test(t)) return 'craft';
  if (/star wars/.test(t) || AUTHORS.worlds.some(n => a.includes(n))) return 'worlds';
  if (/ender/.test(t) && /card/.test(a)) return 'worlds';
  if (/characters and viewpoint/.test(t)) return 'craft';
  if (AUTHORS.ideas.some(n => a.includes(n))) return 'ideas';
  if (/fantasy|science fiction|dragons|magic/.test(subj)) return 'worlds';
  if (/history|politic|psychology|philosoph|science|biograph|econom|social|business|nonfiction|non-fiction/.test(subj) && !/fiction(?!al)/.test(subj.replace(/non-?fiction/g, ''))) return 'ideas';
  return 'stories';
}

async function sha256(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Average colour of the cover's centre, darkened a touch for the glow.
export async function coverColour(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas'); c.width = 24; c.height = 36;
    const x = c.getContext('2d'); x.drawImage(bmp, 0, 0, 24, 36);
    const d = x.getImageData(0, 0, 24, 36).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const s = Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
      const w = 1 + s / 32; // favour saturated pixels so the glow has character
      r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; n += w;
    }
    return `rgb(${Math.round(r / n)},${Math.round(g / n)},${Math.round(b / n)})`;
  } catch (e) { return null; }
}

function hashHue(s) { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0; return Math.abs(h); }
export function houseColour(book) {
  const shelf = SHELVES.find(s => s.id === book.shelf) || SHELVES[2];
  const hue = (shelf.hue + (hashHue(book.title) % 40) - 20 + 360) % 360;
  return { top: `hsl(${hue} 45% 34%)`, bottom: `hsl(${hue} 50% 14%)`, glow: `hsl(${hue} 55% 38%)` };
}

// Google Books lookup: cover + categories. Only title/author leave the phone.
export async function lookupOnline(book) {
  if (!navigator.onLine) return null;
  const q = book.isbn ? `isbn:${book.isbn}` : `intitle:${normalise(book.title)}${book.author ? '+inauthor:' + surname(book.author) : ''}`;
  try {
    const r = await fetch(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=1&printType=books`, { referrerPolicy: 'no-referrer' });
    if (!r.ok) return null;
    const j = await r.json();
    const v = j.items && j.items[0] && j.items[0].volumeInfo;
    if (!v) return null;
    let img = v.imageLinks && (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail);
    if (img) img = img.replace(/^http:/, 'https:').replace('&edge=curl', '');
    return { cover: img || null, categories: v.categories || [] };
  } catch (e) { return null; }
}

async function fetchImageBlob(url) {
  try {
    const r = await fetch(url, { mode: 'cors', referrerPolicy: 'no-referrer' });
    if (!r.ok) return null;
    const b = await r.blob();
    return b.size > 1500 && /^image\//.test(b.type) ? b : null; // Google's "no image" placeholder is tiny
  } catch (e) { return null; }
}

// Import a list of File objects. Calls onStep(i, n, name). Returns a summary.
export async function importFiles(files, onStep) {
  const existing = await db.all('books');
  const byHash = new Set(existing.map(b => b.hash));
  const byKey = new Map(existing.map(b => [b.key, b]));
  const summary = { added: [], dupes: [], failed: [] };
  // A .zip of EPUBs (e.g. a Google Drive multi-file download) is unpacked first.
  const list = [];
  for (const f of Array.from(files)) {
    if (!/\.zip$/i.test(f.name)) { list.push(f); continue; }
    try {
      const z = await JSZip.loadAsync(f); // eslint-disable-line no-undef
      for (const name of Object.keys(z.files)) {
        if (z.files[name].dir || !/\.(epub|pdf)$/i.test(name)) continue;
        const pdf = /\.pdf$/i.test(name);
        list.push(new File([await z.files[name].async('blob')], name.split('/').pop(), { type: pdf ? 'application/pdf' : 'application/epub+zip' }));
      }
    } catch (e) { summary.failed.push({ name: f.name, why: 'Could not open the zip' }); }
  }
  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    onStep && onStep(i + 1, list.length, file.name);
    try {
      const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
      if (!isPdf && !/\.epub$/i.test(file.name) && file.type !== 'application/epub+zip') { summary.failed.push({ name: file.name, why: 'Not an EPUB or PDF' }); continue; }
      const buf = await file.arrayBuffer();
      const hash = await sha256(buf);
      if (byHash.has(hash)) { summary.dupes.push(file.name); continue; }
      if (isPdf) {
        const book = await addPdf(file, buf, hash, byKey, (p, n, stage) => onStep && onStep(i + 1, list.length, file.name, stage === 'pictures' ? `pictures ${p} of ${n}` : `page ${p} of ${n}`));
        if (!book) { summary.dupes.push(file.name); continue; }
        byHash.add(hash); byKey.set(book.key, book);
        summary.added.push(book);
        continue;
      }
      const ep = await openEpub(buf);
      const title = ep.meta.title || file.name.replace(/\.epub$/i, '').replace(/[_]+/g, ' ');
      const key = normalise(title) + '|' + normalise(surname(ep.meta.author));
      if (byKey.has(key)) { summary.dupes.push(file.name); continue; }
      const { lens, heads } = await measureSpine(ep);
      const book = {
        id: hash.slice(0, 16), hash, key, title, author: ep.meta.author, language: ep.meta.language,
        publisher: ep.meta.publisher, subjects: ep.meta.subjects, description: ep.meta.description, isbn: ep.meta.isbn,
        series: ep.meta.series, seriesIndex: ep.meta.seriesIndex,
        spine: ep.spine, lens, heads, toc: ep.toc, chars: lens.reduce((a, b) => a + b, 0),
        size: buf.byteLength, fileName: file.name, addedAt: Date.now(), shelf: classify(ep.meta), shelfSetByHand: false,
        cover: null, coverUrl: null, colour: null, coverChecked: false
      };
      const cover = await readCover(ep);
      if (cover && cover.size > 2000) { book.cover = cover; book.colour = await coverColour(cover); }
      await db.put('files', { id: book.id, blob: new Blob([buf], { type: 'application/epub+zip' }) });
      await db.put('books', book);
      byHash.add(hash); byKey.set(key, book);
      summary.added.push(book);
    } catch (e) {
      summary.failed.push({ name: file.name, why: e.message || 'Could not read' });
    }
  }
  return summary;
}

// A PDF is turned into a reflowable book on the phone; the original is kept for the "Original PDF" button.
async function addPdf(file, buf, hash, byKey, onPage) {
  const r = await pdfToEpub(buf.slice(0), file.name, onPage);
  const key = normalise(r.meta.title) + '|' + normalise(surname(r.meta.author));
  if (byKey.has(key)) return null; // same book already here (e.g. as an EPUB)
  const book = {
    id: hash.slice(0, 16), hash, key, title: r.meta.title, author: r.meta.author, language: r.meta.language,
    publisher: '', subjects: [], description: '', isbn: '', series: '', seriesIndex: null,
    spine: r.spine, lens: r.lens, heads: r.heads, toc: r.toc, chars: r.lens.reduce((a, b) => a + b, 0),
    size: buf.byteLength, fileName: file.name, addedAt: Date.now(), shelf: classify(r.meta), shelfSetByHand: false,
    cover: null, coverUrl: null, colour: null, coverChecked: false, format: 'pdf', pdf: r.stats
  };
  if (r.cover && r.cover.size > 2000) { book.cover = r.cover; book.colour = await coverColour(r.cover); }
  await db.put('files', { id: book.id + '.pdf', blob: new Blob([buf], { type: 'application/pdf' }) });
  await db.put('files', { id: book.id, blob: r.epub });
  await db.put('books', book);
  return book;
}

// Fill missing covers and refine shelves when online. Safe to call any time.
export async function enrichMissing(onChange) {
  if (!navigator.onLine) return;
  const books = await db.all('books');
  for (const b of books) {
    if (b.coverChecked) continue;
    const found = await lookupOnline(b);
    if (found) {
      if (!b.cover && found.cover) {
        const blob = await fetchImageBlob(found.cover);
        if (blob) { b.cover = blob; b.colour = await coverColour(blob); }
        else b.coverUrl = found.cover; // shown via <img>; the service worker keeps a copy for offline
      }
      if (!b.shelfSetByHand && found.categories.length) b.shelf = classify(b, found.categories);
    }
    b.coverChecked = true;
    await db.put('books', b);
    onChange && onChange(b);
  }
}
