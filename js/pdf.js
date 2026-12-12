// PDF books: turned into a reflowable EPUB on this phone (no server, no tokens), plus a simple viewer for the original.
// Text pages become paragraphs and chapters; picture pages (art, maps, scans) are kept as page images.
/* global JSZip */

const BASE = new URL('../vendor/pdfjs/', import.meta.url).href;
let lib = null;

export async function pdfjs() {
  if (lib) return lib;
  lib = await import('../vendor/pdfjs/pdf.min.mjs');
  lib.GlobalWorkerOptions.workerSrc = BASE + 'pdf.worker.min.mjs';
  return lib;
}

export async function openPdf(data) {
  const L = await pdfjs();
  const task = L.getDocument({
    data, isEvalSupported: false, enableXfa: false, enableScripting: false,
    standardFontDataUrl: BASE + 'standard_fonts/', cMapUrl: BASE + 'cmaps/', cMapPacked: true, wasmUrl: BASE + 'wasm/'
  });
  const doc = await task.promise;
  doc.close = () => task.destroy();
  return doc;
}

// ---------- page analysis ----------
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];

// Boxes (in PDF units) of every image drawn on the page, from the operator list.
async function imageBoxes(page, OPS) {
  const ops = await page.getOperatorList();
  const boxes = []; const stack = []; let ctm = [1, 0, 0, 1, 0, 0]; let paths = 0;
  const IMG = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup, OPS.paintImageMaskXObject]);
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i]; const a = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform) ctm = mul(ctm, a);
    else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (a && a[0]) ctm = mul(ctm, a[0]); }
    else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.constructPath) paths++;
    else if (IMG.has(fn)) {
      const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]);
      const xs = pts.map(p => p[0]); const ys = pts.map(p => p[1]);
      boxes.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
    }
  }
  boxes.paths = paths;
  return boxes;
}

function fontStyle(page, fontName) {
  try {
    const f = page.commonObjs.has(fontName) ? page.commonObjs.get(fontName) : null;
    const n = (f && (f.name || f.loadedName)) || '';
    return { i: /italic|oblique|-it\b|\bit$/i.test(n), b: /bold|black|heavy|semibold|demi/i.test(n) };
  } catch (e) { return { i: false, b: false }; }
}

// Text items -> lines (x, y, size, text runs with italic/bold).
function toLines(items, page) {
  const lines = []; let cur = null;
  for (const it of items) {
    if (!it.str && !it.hasEOL) continue;
    const t = it.transform; const size = Math.hypot(t[2], t[3]) || Math.hypot(t[0], t[1]) || 10;
    const x = t[4]; const y = t[5];
    if (it.str && it.str.trim()) {
      if (!cur || Math.abs(y - cur.y) > size * 0.45 || x < cur.x1 - size * 2) {
        cur = { x0: x, x1: x, y, size, runs: [], chars: 0 }; lines.push(cur);
      }
      const gap = x - cur.x1;
      const prev = cur.runs[cur.runs.length - 1];
      let s = it.str;
      if (prev && gap > size * 0.15 && !/\s$/.test(prev.s) && !/^\s/.test(s)) s = ' ' + s;
      const st = fontStyle(page, it.fontName);
      if (prev && prev.i === st.i && prev.b === st.b) prev.s += s; else cur.runs.push({ s, i: st.i, b: st.b });
      cur.x1 = Math.max(cur.x1, x + (it.width || 0));
      cur.size = Math.max(cur.size, size);
      cur.chars += it.str.length;
    }
    if (it.hasEOL) cur = null;
  }
  lines.forEach(l => { l.text = l.runs.map(r => r.s).join('').replace(/\s+/g, ' ').trim(); });
  return lines.filter(l => l.text);
}

const mode = arr => { const m = new Map(); let best = null, n = 0; for (const v of arr) { const c = (m.get(v) || 0) + 1; m.set(v, c); if (c > n) { n = c; best = v; } } return best; };
const sig = s => s.toLowerCase().replace(/\d+/g, '#').replace(/[ivxlc]+$/, '#').replace(/\s+/g, ' ').trim();

// ---------- conversion ----------
// onStep(i, n) reports progress per page. Returns { epub: Blob, meta, lens, heads, toc, spine, cover: Blob|null }.
export async function pdfToEpub(data, fileName, onStep) {
  const L = await pdfjs();
  const doc = await openPdf(data);
  const n = doc.numPages;
  const info = (await doc.getMetadata().catch(() => null)) || {};
  const pages = [];
  for (let p = 1; p <= n; p++) {
    onStep && onStep(p, n, 'read');
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const boxes = await imageBoxes(page, L.OPS); // also loads fonts, so styles below are known
    const tc = await page.getTextContent();
    const lines = toLines(tc.items, page);
    const area = vp.width * vp.height;
    const imgArea = boxes.reduce((s, b) => s + Math.max(0, Math.min(b.x1, vp.viewBox[2]) - Math.max(b.x0, vp.viewBox[0])) * Math.max(0, Math.min(b.y1, vp.viewBox[3]) - Math.max(b.y0, vp.viewBox[1])), 0) / area;
    const chars = lines.reduce((s, l) => s + l.text.length, 0);
    pages.push({ p, w: vp.width, h: vp.height, lines, chars, imgArea, boxes });
    page.cleanup();
  }

  // Body text size and left margin, from the whole book.
  const sizes = []; const lefts = [];
  pages.forEach(pg => pg.lines.forEach(l => { for (let k = 0; k < Math.min(8, l.text.length / 20); k++) sizes.push(Math.round(l.size * 2) / 2); lefts.push(Math.round(l.x0)); }));
  const body = mode(sizes) || 10;
  const scanned = pages.filter(pg => pg.chars < 20).length > n * 0.8;

  // Running headers/footers and page numbers: the top/bottom line repeated on many pages.
  const edgeCount = new Map();
  pages.forEach(pg => {
    const ls = pg.lines.slice().sort((a, b) => b.y - a.y);
    [ls[0], ls[1], ls[ls.length - 1], ls[ls.length - 2]].filter(Boolean).forEach(l => { const k = sig(l.text); edgeCount.set(k, (edgeCount.get(k) || 0) + 1); });
  });
  const repeatMin = Math.max(3, n * 0.15);
  pages.forEach(pg => {
    const ls = pg.lines.slice().sort((a, b) => b.y - a.y);
    const edge = new Set([ls[0], ls[1], ls[ls.length - 1], ls[ls.length - 2]].filter(Boolean));
    pg.lines = pg.lines.filter(l => !(edge.has(l) && l.size < body * 1.2 && (edgeCount.get(sig(l.text)) >= repeatMin || /^[-–\s]*(\d{1,4}|[ivxlc]{1,7})[-–\s]*$/i.test(l.text))));
    pg.chars = pg.lines.reduce((s, l) => s + l.text.length, 0);
  });

  // Which pages are kept as pictures: scans, art pages, and pages that are mostly picture.
  pages.forEach(pg => {
    // whole page kept: scans, full-page art, and drawn (vector) art pages with no text
    pg.picture = scanned || pg.imgArea > 0.45 || (pg.chars < 40 && (pg.imgArea > 0.25 || pg.boxes.paths > 30));
    // smaller pictures on a text page are cut out and placed with the text
    pg.figures = pg.picture ? [] : pg.boxes.filter(b => (b.x1 - b.x0) * (b.y1 - b.y0) / (pg.w * pg.h) > 0.04);
  });

  // Chapter starts: PDF bookmarks if it has them, else big headings; very long stretches are split.
  const starts = new Map(); // page -> label
  try {
    const outline = await doc.getOutline();
    if (outline && outline.length >= 2) {
      const flat = []; const walk = (items, depth) => items.forEach(o => { flat.push({ o, depth }); if (o.items && depth < 1) walk(o.items, depth + 1); });
      walk(outline, 0);
      // use the top level, unless it has only one or two entries (then go one deeper)
      const top = flat.filter(f => f.depth === 0);
      const use = top.length >= 3 ? top : flat;
      for (const { o } of use) {
        let dest = o.dest;
        if (typeof dest === 'string') dest = await doc.getDestination(dest);
        if (!Array.isArray(dest) || dest[0] == null) continue;
        const pi = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
        if (!starts.has(pi + 1)) starts.set(pi + 1, (o.title || '').replace(/\s+/g, ' ').trim());
      }
    }
  } catch (e) { /* no outline */ }
  const useHeadings = starts.size < 2;

  // Build chapter HTML.
  const zip = new JSZip();
  const chapters = []; // { title, html[], chars, pics: [] }
  let ch = null;
  const newChapter = title => { ch = { title: title || '', parts: [], chars: 0, pics: 0 }; chapters.push(ch); };
  let para = null; // open paragraph: { runs, short }
  let figs = []; // figures wait for the end of the paragraph they interrupt
  const flush = () => { if (para && para.runs.length) { ch.parts.push('<p>' + runsHtml(para.runs) + '</p>'); } para = null; if (figs.length) { ch.parts.push(...figs); ch.pics += figs.length; figs = []; } };
  const imgJobs = []; // { name, page, box|null }

  for (const pg of pages) {
    onStep && onStep(pg.p, n, 'shape');
    if (starts.has(pg.p)) { flush(); newChapter(starts.get(pg.p)); }
    if (!ch) newChapter(starts.size ? 'Front matter' : '');
    if (ch.chars > 60000) { flush(); newChapter(''); } // keep very long stretches light to open
    if (pg.picture) {
      flush();
      const name = `images/p${pg.p}.jpg`;
      imgJobs.push({ name, page: pg.p, box: null });
      ch.parts.push(`<p class="pdf-page"><img epub:type="pdf-page" src="../${name}" alt="Page ${pg.p}"/></p>`);
      ch.pics++;
      continue;
    }
    // figures on a text page go in after the paragraph that is running when the page starts
    pg.figures.forEach((b, k) => {
      const name = `images/p${pg.p}-${k + 1}.jpg`;
      imgJobs.push({ name, page: pg.p, box: b });
      figs.push(`<p><img src="../${name}" alt="Figure"/></p>`);
    });
    if (!para) flush();
    // Keep the order the PDF draws its lines in (this reads two-column pages correctly), unless that order
    // jumps up and down a lot, in which case go top to bottom.
    let ls = pg.lines;
    const ups = ls.filter((l, k) => k && l.y > ls[k - 1].y + l.size && Math.abs(l.x0 - ls[k - 1].x0) < l.size * 4).length;
    if (ups > ls.length * 0.2) ls = ls.slice().sort((a, b) => b.y - a.y || a.x0 - b.x0);
    if (!ls.length) continue;
    const left = mode(ls.map(l => Math.round(l.x0))) || ls[0].x0;
    const right = Math.max(...ls.map(l => l.x1));
    const gaps = []; for (let k = 1; k < ls.length; k++) gaps.push(Math.round((ls[k - 1].y - ls[k].y) * 2) / 2); // jumps to a new column come out negative and are ignored
    const lead = mode(gaps.filter(g => g > 0)) || body * 1.2;
    for (let k = 0; k < ls.length; k++) {
      const l = ls[k];
      const big = l.size >= body * 1.2;
      const chapterWord = /^(chapter|prologue|epilogue|part|book|interlude|afterword|foreword|introduction|preface|contents)\b/i.test(l.text) && l.text.length < 60;
      const gapAbove = k ? ls[k - 1].y - l.y : Infinity;
      const isolated = gapAbove > lead * 1.8 && (k === ls.length - 1 || l.y - ls[k + 1].y > lead * 1.4);
      if ((big || (chapterWord && isolated)) && l.text.length < 120) {
        flush();
        const level = big && l.size >= body * 1.5 || chapterWord ? 2 : 3;
        const last = ch.parts[ch.parts.length - 1];
        if (last && /^<h[23]>/.test(last) && gapAbove < lead * 2.5) {
          // two heading lines close together ("Chapter 1" / "The Boy") make one heading
          ch.parts[ch.parts.length - 1] = last.replace(/<\/h([23])>$/, '<br/>' + esc(l.text) + '</h$1>');
          if (useHeadings && ch.parts.length === 1) ch.title = ch.title ? `${ch.title}: ${l.text}` : l.text;
        } else {
          if (useHeadings && level === 2 && (ch.chars > 1500 || ch.pics > 0)) newChapter(l.text);
          else if (useHeadings && !ch.title) ch.title = l.text;
          ch.parts.push(`<h${level}>${esc(l.text)}</h${level}>`);
        }
        ch.chars += l.text.length;
        continue;
      }
      const indented = l.x0 > left + body * 0.8 && l.x0 < left + body * 6;
      const centred = l.x0 > left + body * 6 && Math.abs((l.x0 + l.x1) / 2 - (left + right) / 2) < body * 2;
      const breakAbove = k > 0 && gapAbove > lead * 1.45 && gapAbove < lead * 12;
      if (para && (indented || breakAbove || para.short || centred || para.centred)) flush();
      if (!para) para = { runs: [], short: false, centred };
      appendRuns(para.runs, l.runs);
      para.short = l.x1 < right - body * 3 && /[.!?”"’):;]$/.test(l.text);
      if (centred) para.short = true;
      ch.chars += l.text.length;
    }
  }
  flush();

  // Render picture pages and figures to JPEG.
  const done = new Map();
  for (let k = 0; k < imgJobs.length; k++) {
    const j = imgJobs[k];
    onStep && onStep(k + 1, imgJobs.length, 'pictures');
    const blob = await renderJpeg(doc, j.page, j.box, done);
    if (blob) zip.file('OEBPS/' + j.name, blob);
    else chapters.forEach(c => { c.parts = c.parts.filter(x => !x.includes(`../${j.name}"`)); });
  }

  // Cover: page 1 if it is a picture page, else nothing (Google Books / house cover take over).
  let cover = null;
  const p1 = pages[0];
  if (p1 && (p1.picture || p1.imgArea > 0.35)) cover = await renderJpeg(doc, 1, null, done, 900);

  // Metadata: PDF info, else "Author - Title" file names, else the file name.
  const base = fileName.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').trim();
  let title = (info.info && info.info.Title || '').trim();
  let author = (info.info && info.info.Author || '').trim();
  if (/^(anonymous|unknown|user|admin|owner|author)$/i.test(author) || /^ARRAY\(/.test(author)) author = '';
  const junkTitle = t => !t || /^(untitled|microsoft word|document\d*|\d+)$/i.test(t) || /\.(docx?|pdf|indd|qxd)$/i.test(t);
  if (junkTitle(title)) {
    const m = base.match(/^(.+?)\s+-\s+(.+)$/);
    if (m) { if (!author) author = m[1]; title = m[2]; } else title = base;
  }
  title = title.replace(/\s+/g, ' ');
  const meta = { title, author: author.replace(/\s+/g, ' '), language: (info.info && info.info.Language) || '', publisher: '', subjects: [], description: '', isbn: '', series: '', seriesIndex: null };

  // Write the EPUB (kept to the same shape the reader already knows).
  const kept = chapters.filter(c => c.parts.length);
  const spine = []; const lens = []; const heads = []; const toc = [];
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  kept.forEach((c, i) => {
    const href = `OEBPS/text/c${i + 1}.xhtml`;
    zip.file(href, `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${esc(c.title || title)}</title></head><body>${c.parts.join('\n')}</body></html>`);
    spine.push(href);
    lens.push(c.chars + c.pics * 400); // a picture page counts as a short page of reading time
    heads.push(c.title.slice(0, 80));
    if (c.title) toc.push({ label: c.title.slice(0, 80), idx: i });
  });
  const items = spine.map((h, i) => `<item id="c${i + 1}" href="text/c${i + 1}.xhtml" media-type="application/xhtml+xml"/>`).join('')
    + imgJobs.filter(j => zip.file('OEBPS/' + j.name)).map((j, i) => `<item id="i${i}" href="${j.name}" media-type="image/jpeg"/>`).join('');
  zip.file('OEBPS/content.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">shelf-pdf</dc:identifier><dc:title>${esc(title)}</dc:title>${meta.author ? `<dc:creator>${esc(meta.author)}</dc:creator>` : ''}<dc:language>${esc(meta.language || 'en')}</dc:language></metadata><manifest>${items}</manifest><spine>${spine.map((h, i) => `<itemref idref="c${i + 1}"/>`).join('')}</spine></package>`);
  const epub = await zip.generateAsync({ type: 'blob', mimeType: 'application/epub+zip' });
  const stats = { pages: n, picturePages: pages.filter(p => p.picture).length, figures: imgJobs.length - pages.filter(p => p.picture).length, scanned };
  await doc.close();
  return { epub, meta, lens, heads, toc, spine, cover, stats };
}

function appendRuns(runs, add) {
  const last = runs[runs.length - 1];
  add = add.map(r => ({ ...r }));
  if (last) {
    // join lines: drop a soft hyphen at a line end when the next word goes on in lower case
    if (/[A-Za-z]-$/.test(last.s.trimEnd()) && /^[a-z]/.test(add[0].s.trimStart())) { last.s = last.s.trimEnd().slice(0, -1); add[0].s = add[0].s.trimStart(); }
    else if (!/\s$/.test(last.s)) add[0].s = ' ' + add[0].s.trimStart();
  }
  for (const r of add) {
    const l = runs[runs.length - 1];
    if (l && l.i === r.i && l.b === r.b) l.s += r.s; else runs.push(r);
  }
}
function runsHtml(runs) {
  return runs.map(r => { let s = esc(r.s.replace(/\s+/g, ' ')); if (r.b) s = `<strong>${s}</strong>`; if (r.i) s = `<em>${s}</em>`; return s; }).join('').trim();
}

// Render a page (or a box on it) to a JPEG, about phone-screen width x2.
async function renderJpeg(doc, pageNo, box, cache, width = 1200) {
  try {
    const page = await doc.getPage(pageNo);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(3, width / vp1.width * (box ? Math.max(1, vp1.width / Math.max(1, box.x1 - box.x0)) : 1));
    const vp = page.getViewport({ scale: Math.min(scale, 4000 / Math.max(vp1.width, vp1.height)) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
    let out = canvas;
    if (box) {
      const [ax, ay] = vp.convertToViewportPoint(box.x0, box.y1);
      const [bx, by] = vp.convertToViewportPoint(box.x1, box.y0);
      const x = Math.max(0, Math.floor(Math.min(ax, bx))); const y = Math.max(0, Math.floor(Math.min(ay, by)));
      const w = Math.min(canvas.width - x, Math.ceil(Math.abs(bx - ax))); const h = Math.min(canvas.height - y, Math.ceil(Math.abs(by - ay)));
      if (w < 40 || h < 40) { page.cleanup(); return null; }
      out = document.createElement('canvas'); out.width = w; out.height = h;
      out.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h);
    }
    const blob = await new Promise(r => out.toBlob(r, 'image/jpeg', 0.82));
    canvas.width = canvas.height = 0; if (out !== canvas) out.width = out.height = 0;
    page.cleanup();
    return blob;
  } catch (e) { return null; }
}

// ---------- the "Original PDF" viewer ----------
export async function showOriginal(blob, title, onClose) {
  const wrap = document.createElement('div'); wrap.className = 'pdfview'; wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-label', 'Original PDF');
  const bar = document.createElement('header'); bar.className = 'rtop';
  const back = document.createElement('button'); back.textContent = '‹ Back'; back.setAttribute('aria-label', 'Close the original PDF');
  const t = document.createElement('span'); t.textContent = title;
  const count = document.createElement('span'); count.className = 'small';
  bar.append(back, t, count);
  const pagesEl = document.createElement('div'); pagesEl.className = 'pdfpages';
  wrap.append(bar, pagesEl);
  document.body.appendChild(wrap);
  document.body.classList.add('pdf-open');
  let doc = null; let io = null;
  back.onclick = () => { if (io) io.disconnect(); if (doc) doc.close(); wrap.remove(); document.body.classList.remove('pdf-open'); onClose && onClose(); };
  try { doc = await openPdf(await blob.arrayBuffer()); } catch (e) { count.textContent = 'Could not open this PDF'; return; }
  count.textContent = `${doc.numPages} pages`;
  const width = Math.min(window.innerWidth, 900);
  const slots = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const s = document.createElement('div'); s.className = 'pdfpage'; s.dataset.p = p;
    s.style.aspectRatio = '0.7'; s.textContent = p;
    pagesEl.appendChild(s); slots.push(s);
  }
  const rendering = new Set();
  io = new IntersectionObserver(entries => entries.forEach(async e => {
    const s = e.target; const p = +s.dataset.p;
    if (!e.isIntersecting || s.dataset.done || rendering.has(p)) return;
    rendering.add(p);
    try {
      const page = await doc.getPage(p);
      const vp1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: width * Math.min(2, window.devicePixelRatio || 1) / vp1.width });
      const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      await page.render({ canvasContext: c.getContext('2d'), canvas: c, viewport: vp }).promise;
      s.style.aspectRatio = `${vp1.width} / ${vp1.height}`;
      s.replaceChildren(c); s.dataset.done = '1';
      page.cleanup();
    } catch (err) { s.textContent = `Page ${p} could not be shown`; }
    rendering.delete(p);
  }), { rootMargin: '600px 0px' });
  slots.forEach(s => io.observe(s));
}
