// EPUB parsing and safe chapter rendering (no third-party reader, no scripts from books ever run).
/* global JSZip */

const XHTML = 'application/xhtml+xml';

function dirOf(path) { const i = path.lastIndexOf('/'); return i < 0 ? '' : path.slice(0, i + 1); }

export function resolvePath(base, rel) {
  if (!rel) return rel;
  rel = rel.split('#')[0];
  try { rel = decodeURIComponent(rel); } catch (e) { /* keep raw */ }
  if (rel.startsWith('/')) return rel.slice(1);
  const parts = (dirOf(base) + rel).split('/');
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.' && p !== '') out.push(p);
  }
  return out.join('/');
}

function parseXml(text, type = 'application/xml') {
  const doc = new DOMParser().parseFromString(text, type);
  if (doc.getElementsByTagName('parsererror').length) return null;
  return doc;
}

function first(doc, localName) {
  const els = doc.getElementsByTagNameNS('*', localName);
  return els.length ? els[0] : null;
}
function texts(doc, localName) {
  return Array.from(doc.getElementsByTagNameNS('*', localName)).map(e => e.textContent.trim()).filter(Boolean);
}

function zipFile(zip, path) {
  let f = zip.file(path);
  if (!f) { // case-insensitive fallback, some EPUBs are sloppy
    const lower = path.toLowerCase();
    const k = Object.keys(zip.files).find(n => n.toLowerCase() === lower);
    if (k) f = zip.file(k);
  }
  return f;
}

export async function openEpub(blobOrBuffer) {
  const zip = await JSZip.loadAsync(blobOrBuffer);
  const container = zipFile(zip, 'META-INF/container.xml');
  if (!container) throw new Error('Not an EPUB (no container.xml)');
  const cdoc = parseXml(await container.async('string'));
  const rootfile = cdoc && first(cdoc, 'rootfile');
  const opfPath = rootfile && rootfile.getAttribute('full-path');
  if (!opfPath) throw new Error('EPUB has no package file');
  const opfText = await zipFile(zip, opfPath).async('string');
  const opf = parseXml(opfText);
  if (!opf) throw new Error('EPUB package file is broken');

  const manifest = {};
  for (const it of opf.getElementsByTagNameNS('*', 'item')) {
    const id = it.getAttribute('id');
    manifest[id] = {
      id,
      href: resolvePath(opfPath, it.getAttribute('href')),
      type: it.getAttribute('media-type') || '',
      props: it.getAttribute('properties') || ''
    };
  }
  const spineEl = first(opf, 'spine');
  const spine = [];
  for (const ref of opf.getElementsByTagNameNS('*', 'itemref')) {
    const m = manifest[ref.getAttribute('idref')];
    if (m && /html|xml/.test(m.type)) spine.push(m.href);
  }

  // metadata
  const metas = {};
  for (const m of opf.getElementsByTagNameNS('*', 'meta')) {
    const n = m.getAttribute('name'); const p = m.getAttribute('property');
    if (n) metas[n] = m.getAttribute('content');
    if (p) metas[p] = m.textContent.trim();
  }
  const title = (texts(opf, 'title')[0] || '').replace(/\s+/g, ' ');
  const author = (texts(opf, 'creator')[0] || '').replace(/\s+/g, ' ');
  const ids = texts(opf, 'identifier');
  const isbn = (ids.map(i => i.replace(/[^0-9Xx]/g, '')).find(i => i.length === 13 || i.length === 10)) || '';
  const meta = {
    title, author,
    language: texts(opf, 'language')[0] || '',
    publisher: texts(opf, 'publisher')[0] || '',
    subjects: texts(opf, 'subject'),
    description: (texts(opf, 'description')[0] || '').replace(/<[^>]+>/g, '').slice(0, 600),
    isbn,
    series: metas['calibre:series'] || metas['belongs-to-collection'] || '',
    seriesIndex: parseFloat(metas['calibre:series_index'] || metas['group-position'] || '') || null
  };

  // cover
  let coverHref = null;
  const coverItem = Object.values(manifest).find(m => /cover-image/.test(m.props));
  if (coverItem) coverHref = coverItem.href;
  if (!coverHref && metas.cover && manifest[metas.cover] && /^image\//.test(manifest[metas.cover].type)) coverHref = manifest[metas.cover].href;
  if (!coverHref) {
    const guessed = Object.values(manifest).find(m => /^image\//.test(m.type) && /cover/i.test(m.id + m.href));
    if (guessed) coverHref = guessed.href;
  }
  if (!coverHref) {
    const ref = Array.from(opf.getElementsByTagNameNS('*', 'reference')).find(r => /cover/i.test(r.getAttribute('type') || ''));
    const page = ref ? resolvePath(opfPath, ref.getAttribute('href')) : null;
    if (page) coverHref = await firstImageIn(zip, page);
  }

  // table of contents: EPUB3 nav, else NCX
  let toc = [];
  const navItem = Object.values(manifest).find(m => /\bnav\b/.test(m.props));
  if (navItem) toc = await readNav(zip, navItem.href);
  if (!toc.length) {
    const ncxId = spineEl && spineEl.getAttribute('toc');
    const ncx = (ncxId && manifest[ncxId]) || Object.values(manifest).find(m => /ncx/.test(m.type));
    if (ncx) toc = await readNcx(zip, ncx.href);
  }
  toc = toc.map(t => ({ label: t.label, idx: spine.indexOf(t.href.split('#')[0]) })).filter(t => t.idx >= 0);

  return { zip, opfPath, manifest, spine, meta, coverHref, toc };
}

async function firstImageIn(zip, page) {
  const f = zipFile(zip, page);
  if (!f) return null;
  const doc = new DOMParser().parseFromString(await f.async('string'), 'text/html');
  const img = doc.querySelector('img[src], image');
  if (!img) return null;
  const src = img.getAttribute('src') || img.getAttribute('xlink:href') || img.getAttribute('href');
  return src ? resolvePath(page, src) : null;
}

async function readNav(zip, href) {
  const f = zipFile(zip, href); if (!f) return [];
  const doc = new DOMParser().parseFromString(await f.async('string'), 'text/html');
  const nav = Array.from(doc.querySelectorAll('nav')).find(n => /toc/.test(n.getAttribute('epub:type') || n.getAttribute('type') || '')) || doc.querySelector('nav');
  if (!nav) return [];
  return Array.from(nav.querySelectorAll('a[href]')).map(a => ({ label: a.textContent.trim().replace(/\s+/g, ' '), href: resolvePath(href, a.getAttribute('href')) + (a.getAttribute('href').includes('#') ? '#' + a.getAttribute('href').split('#')[1] : '') })).filter(t => t.label);
}

async function readNcx(zip, href) {
  const f = zipFile(zip, href); if (!f) return [];
  const doc = parseXml(await f.async('string')); if (!doc) return [];
  return Array.from(doc.getElementsByTagNameNS('*', 'navPoint')).map(np => {
    const label = (first(np, 'text') || {}).textContent || '';
    const c = first(np, 'content');
    const src = c ? c.getAttribute('src') : '';
    return { label: label.trim().replace(/\s+/g, ' '), href: resolvePath(href, src) + (src.includes('#') ? '#' + src.split('#')[1] : '') };
  }).filter(t => t.label);
}

export async function readCover(book) {
  if (!book.coverHref) return null;
  const f = zipFile(book.zip, book.coverHref);
  if (!f) return null;
  const blob = await f.async('blob');
  const ext = book.coverHref.split('.').pop().toLowerCase();
  const type = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }[ext] || 'image/jpeg';
  if (type === 'image/svg+xml') return null; // never keep book SVG as a cover (could carry script)
  return new Blob([blob], { type });
}

// Plain-text length of each spine item (for % and minutes-left), plus its first heading.
export async function measureSpine(book) {
  const lens = []; const heads = [];
  for (const href of book.spine) {
    const f = zipFile(book.zip, href);
    if (!f) { lens.push(0); heads.push(''); continue; }
    const html = await f.async('string');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const body = doc.body;
    lens.push(body ? body.textContent.replace(/\s+/g, ' ').trim().length : 0);
    const h = doc.querySelector('h1,h2,h3');
    heads.push(h ? h.textContent.trim().replace(/\s+/g, ' ').slice(0, 80) : '');
  }
  return { lens, heads };
}

// ---------- safe rendering ----------
const DROP = new Set(['script', 'style', 'link', 'iframe', 'frame', 'frameset', 'object', 'embed', 'form', 'input', 'button', 'select', 'textarea', 'meta', 'base', 'noscript', 'template', 'audio', 'video', 'source', 'track', 'canvas', 'applet', 'head', 'title', 'foreignobject', 'use', 'animate', 'set', 'animatetransform', 'animatemotion', 'portal', 'dialog']);
const KEEP_ATTR = new Set(['id', 'alt', 'title', 'colspan', 'rowspan', 'lang', 'dir', 'width', 'height', 'viewbox', 'preserveaspectratio', 'epub:type']);
const IMG_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };

export async function renderChapter(book, idx, urls) {
  const href = book.spine[idx];
  const f = zipFile(book.zip, href);
  const frag = document.createDocumentFragment();
  if (!f) return frag;
  const text = await f.async('string');
  let doc = new DOMParser().parseFromString(text, XHTML);
  if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(text, 'text/html');
  const body = doc.body || doc.getElementsByTagName('body')[0];
  if (!body) return frag;

  const imgJobs = [];
  const clean = (node, parentOut) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) { parentOut.appendChild(document.createTextNode(child.nodeValue)); continue; }
      if (child.nodeType !== 1) continue;
      const tag = (child.localName || child.nodeName).toLowerCase();
      if (DROP.has(tag)) continue;
      let out;
      if (tag === 'svg') {
        // Cover-style SVG pages: keep only the image inside, as a plain <img>.
        const im = child.getElementsByTagNameNS('*', 'image')[0];
        const src = im && (im.getAttribute('xlink:href') || im.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || im.getAttribute('href'));
        if (src) { out = document.createElement('img'); imgJobs.push([out, resolvePath(href, src)]); parentOut.appendChild(out); }
        continue;
      }
      if (tag === 'body' || tag === 'html' || tag === 'section' || tag === 'article' || tag === 'main' || tag === 'header' || tag === 'footer' || tag === 'aside' || tag === 'nav') out = document.createElement('div');
      else if (tag === 'image') { out = document.createElement('img'); }
      else {
        try { out = document.createElement(/^[a-z][a-z0-9]*$/.test(tag) ? tag : 'span'); } catch (e) { out = document.createElement('span'); }
      }
      for (const a of Array.from(child.attributes || [])) {
        const n = a.name.toLowerCase();
        if (n === 'id') out.setAttribute('id', 'b-' + a.value); // prefix so book ids never clash with the app's
        else if (KEEP_ATTR.has(n)) out.setAttribute(n === 'epub:type' ? 'data-epub-type' : n, a.value);
      }
      const cls = (child.getAttribute('class') || '').toLowerCase();
      if (/\b(center|centre|centered|ctr)\b/.test(cls)) out.classList.add('c-center');
      if (/\b(italic|ital|em)\b/.test(cls)) out.classList.add('c-italic');
      if (/\b(bold|strong)\b/.test(cls)) out.classList.add('c-bold');
      if (/\b(small-?caps|sc)\b/.test(cls)) out.classList.add('c-sc');
      if (tag === 'a') {
        const h = child.getAttribute('href') || '';
        if (/^https?:\/\//i.test(h)) { out.setAttribute('href', h); out.setAttribute('target', '_blank'); out.setAttribute('rel', 'noopener noreferrer'); }
        else if (h && !/^[a-z]+:/i.test(h)) { out.setAttribute('data-href', resolvePath(href, h) + (h.includes('#') ? '#' + h.split('#')[1] : '')); out.setAttribute('href', '#'); }
      }
      if (tag === 'img' || tag === 'image') {
        const src = child.getAttribute('src') || child.getAttribute('xlink:href') || child.getAttribute('href');
        if (src && !/^[a-z]+:/i.test(src)) imgJobs.push([out, resolvePath(href, src)]);
        out.setAttribute('loading', 'lazy');
      }
      parentOut.appendChild(out);
      clean(child, out);
    }
  };
  clean(body, frag);

  await Promise.all(imgJobs.map(async ([el, path]) => {
    const zf = zipFile(book.zip, path);
    if (!zf) { el.remove(); return; }
    const ext = path.split('.').pop().toLowerCase();
    const type = IMG_TYPES[ext];
    if (!type) { el.remove(); return; } // no SVG/unknown image types
    const blob = new Blob([await zf.async('arraybuffer')], { type });
    const url = URL.createObjectURL(blob);
    urls.push(url);
    el.setAttribute('src', url);
  }));
  return frag;
}
