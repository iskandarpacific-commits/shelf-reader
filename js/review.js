// Your highlights: a list by book, and a weekly five-minute review (one card at a time).
import { db } from './db.js';
import { $, el, openSheet, closeSheet, toast, ago, glowColour } from './ui.js';
import { shareQuote } from './quotecard.js';

const WEEK = 7 * 86400000;

export async function reviewDue() {
  const hs = (await db.all('highlights')).filter(h => !h.faded);
  if (hs.length < 3) return null;
  const last = await db.getMeta('lastReview', 0);
  if (Date.now() - last < WEEK - 12 * 3600000) return null;
  return Math.min(8, hs.length);
}

// Pick: never-reviewed first, then least recently seen; starred ones come back a little more often.
function pick(hs, n) {
  const score = h => (h.reviewedAt || 0) - (h.starred ? 3 * WEEK : 0) + (h.reviewedAt ? 0 : -1e13) + Math.random() * 86400000;
  return hs.slice().sort((a, b) => score(a) - score(b)).slice(0, n);
}

export async function startReview(openBook, onDone) {
  const books = new Map((await db.all('books')).map(b => [b.id, b]));
  const hs = (await db.all('highlights')).filter(h => !h.faded && books.has(h.bookId));
  if (!hs.length) { toast('No highlights yet: select text while reading and tap Highlight'); return; }
  const deck = pick(hs, Math.min(8, hs.length));
  let i = 0;
  const view = el('div', 'review'); view.setAttribute('role', 'dialog'); view.setAttribute('aria-label', 'Highlights review');
  document.body.appendChild(view); document.body.classList.add('pdf-open');
  const close = async (finished) => {
    view.remove(); document.body.classList.remove('pdf-open');
    if (onDone) setTimeout(onDone, 0);
    if (finished) { await db.setMeta('lastReview', Date.now()); toast('Done for this week. See you next week.'); }
  };
  const draw = () => {
    if (i >= deck.length) { close(true); return; }
    const h = deck[i]; const b = books.get(h.bookId);
    view.replaceChildren();
    view.style.setProperty('--rv-glow', glowColour(b));
    const top = el('div', 'rv-top');
    const x = el('button', null, '✕'); x.setAttribute('aria-label', 'Close'); x.onclick = () => close(false);
    top.append(el('span', null, `Your five minutes · ${i + 1} of ${deck.length}`), x);
    const card = el('div', 'rv-card');
    card.append(el('p', 'rv-q', `“${h.text}”`), el('div', 'rv-src', `${b.title}${b.author ? ' · ' + b.author : ''}`), el('div', 'small', `You highlighted this ${ago(h.createdAt)}${h.reviews ? ` · seen ${h.reviews} time${h.reviews === 1 ? '' : 's'} before` : ''}`));
    const tools = el('div', 'rv-tools');
    const star = el('button', 'pill' + (h.starred ? ' on' : ''), h.starred ? '★ Keeper' : '☆ Keeper');
    star.onclick = async () => { h.starred = !h.starred; await db.put('highlights', h); star.textContent = h.starred ? '★ Keeper' : '☆ Keeper'; star.classList.toggle('on', h.starred); };
    const share = el('button', 'pill', 'Share as card'); share.onclick = () => shareQuote(h.text, b, glowColour(b));
    const open = el('button', 'pill', 'Open in book'); open.onclick = async () => { await seen(h); close(false); openBook(b.id, { idx: h.idx, frac: 0, hl: h.id }); };
    const fade = el('button', 'pill warn', 'Let it go'); fade.onclick = async () => { h.faded = true; await seen(h); toast('It won’t come back in reviews (still in the book)'); i++; draw(); };
    tools.append(star, share, open, fade);
    const next = el('button', 'go', i === deck.length - 1 ? 'Finish' : 'Next');
    next.onclick = async () => { await seen(h); i++; draw(); };
    view.append(top, card, tools, next);
  };
  draw();
}
async function seen(h) { h.reviewedAt = Date.now(); h.reviews = (h.reviews || 0) + 1; await db.put('highlights', h); }

// All highlights, grouped by book (or one book).
export async function highlightsSheet(openBook, onlyBookId, onDone) {
  const books = new Map((await db.all('books')).map(b => [b.id, b]));
  let hs = (await db.all('highlights')).filter(h => books.has(h.bookId));
  if (onlyBookId) hs = hs.filter(h => h.bookId === onlyBookId);
  const due = await reviewDue();
  openSheet(body => {
    body.appendChild(el('h2', null, onlyBookId ? 'Highlights in this book' : 'Your highlights'));
    body.appendChild(el('p', 'small', `${hs.length} highlight${hs.length === 1 ? '' : 's'}${!onlyBookId && due ? ' · your weekly review is ready' : ''}`));
    if (!onlyBookId && hs.length) {
      const acts = el('div', 'actions');
      const go = el('button', 'go', 'Start the five-minute review'); go.onclick = () => { closeSheet(); startReview(openBook, onDone); };
      acts.appendChild(go); body.appendChild(acts);
    }
    const byBook = new Map();
    hs.sort((a, b) => (a.bookId === b.bookId ? a.idx - b.idx || a.start - b.start : b.createdAt - a.createdAt)).forEach(h => { if (!byBook.has(h.bookId)) byBook.set(h.bookId, []); byBook.get(h.bookId).push(h); });
    for (const [id, list] of byBook) {
      const b = books.get(id);
      if (!onlyBookId) body.appendChild(el('h3', null, b.title));
      list.forEach(h => {
        const it = el('div', 'hl-item' + (h.faded ? ' faded' : ''));
        it.appendChild(el('p', 'hl-t', `${h.starred ? '★ ' : ''}“${h.text.length > 300 ? h.text.slice(0, 297) + '…' : h.text}”`));
        const r = el('div', 'hl-acts');
        const o = el('button', null, 'Open'); o.onclick = () => { closeSheet(); openBook(b.id, { idx: h.idx, frac: 0, hl: h.id }); };
        const s = el('button', null, 'Share as card'); s.onclick = () => shareQuote(h.text, b, glowColour(b));
        r.append(el('span', 'small', ago(h.createdAt)), o, s);
        it.appendChild(r); body.appendChild(it);
      });
    }
    if (!hs.length) body.appendChild(el('p', 'sub', 'Select text while reading and tap Highlight. They come back here, on your home screen, and in a short weekly review.'));
  });
}
