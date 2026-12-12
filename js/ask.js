// Ask the book + "Previously on". Spoiler-safe by construction: only text you have already scrolled past is used.
// Free path: on-phone search of your pages, then "Ask in Claude" opens the Claude app with the question ready (your plan, no key).
// Optional path: your own Anthropic API key, kept only on this phone, answers right here.
import { db } from './db.js';
import { el, openSheet, closeSheet, toast, ago, chapterLabel } from './ui.js';
import { parasOf, readSoFar, passages, search, tail } from './text.js';

const MODEL = 'claude-opus-5-5';
const PRICE_IN = 4 / 1e6, PRICE_OUT = 20 / 1e6; // US$ per token for MODEL

const RULES = `You are a reading companion for one reader of one book. Spoiler rule, the most important rule: the reader has read only up to where the excerpts below end. Use only the excerpts. Even if you know this book or its film or TV versions, never mention, hint at, or confirm anything that happens later, including deaths, betrayals, true identities and twists, and never say whether a guess of theirs is right if the excerpts don't settle it. If the excerpts don't answer, say what they do show and that it may come up later. Write plain prose in British English, warm and brief.`;

// What has been read, up to the line at `untilY` on screen.
async function gather(ctx, untilY) {
  const cur = parasOf(ctx.content, untilY);
  return readSoFar(ctx.book, ctx.ep, ctx.idx, cur);
}

function head(book, idx, chapters) {
  const at = chapters.length ? chapters[chapters.length - 1].label : chapterLabel(book, idx);
  return `Book: ${book.title}${book.author ? ' by ' + book.author : ''}. The reader has reached: ${at}.`;
}

function buildAsk(ctx, chapters, question, opts = {}) {
  const ps = passages(chapters);
  const latest = tail(chapters, opts.tailChars || 6000);
  const latestStart = latest.length ? latest[0] : null;
  let hits = search(ps, question, opts.k || 6);
  // drop hits already inside the latest pages
  if (latestStart) hits = hits.filter(h => h.idx < latestStart.idx || (h.idx === latestStart.idx && !latestStart.text.includes(h.text.slice(0, 120))));
  hits.sort((a, b) => a.order - b.order);
  const parts = [head(ctx.book, ctx.idx, chapters)];
  if (hits.length) parts.push('<earlier_passages>\n' + hits.map(h => `[${h.label}]\n${h.text}`).join('\n\n') + '\n</earlier_passages>');
  parts.push('<latest_pages note="these end exactly where the reader stopped">\n' + latest.map(t => `[${t.label}]\n${t.text}`).join('\n\n') + '\n</latest_pages>');
  parts.push(question);
  return { user: parts.join('\n\n'), hits: search(ps, question, 3) };
}

// ---------- Claude ----------
export async function apiKey() { const c = await db.getMeta('claude', null); return c && c.key ? c.key : null; }

export async function callClaude(user, maxTokens = 3000, system = RULES, effort = 'low') {
  const key = await apiKey();
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', referrerPolicy: 'no-referrer',
    headers: {
      'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2026-10-21',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, output_config: { effort }, fallbacks: 'default', system, messages: [{ role: 'user', content: user }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 401 ? 'Your API key was not accepted' : r.status === 429 ? 'Too many requests, try again in a minute' : (j.error && j.error.message) || 'HTTP ' + r.status);
  if (j.stop_reason === 'refusal') throw new Error('Claude declined to answer that one');
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  const u = j.usage || {};
  const cost = (u.input_tokens || 0) * PRICE_IN + (u.output_tokens || 0) * PRICE_OUT;
  const spent = (await db.getMeta('claudeSpend', 0)) + cost;
  await db.setMeta('claudeSpend', spent);
  return { text, cost };
}

// Hand-off to the Claude app/site on his own plan: the full prompt goes to the clipboard, a shorter one in the link.
export async function handOff(full, short, system = RULES) {
  const prompt = `${system}\n\n${full}`;
  let copied = false;
  try { await navigator.clipboard.writeText(prompt); copied = true; } catch (e) { /* clipboard blocked */ }
  const q = `${system}\n\n${short}`;
  const url = 'https://claude.ai/new' + (encodeURIComponent(q).length < 7500 ? '?q=' + encodeURIComponent(q) : '');
  window.open(url, '_blank', 'noopener,noreferrer');
  toast(copied ? 'Opening Claude. The full question is also copied: paste it if the box is empty.' : 'Opening Claude', 5000);
}

export function answerBlock(b, text, cost) {
  const box = el('div', 'answer');
  text.split(/\n{2,}/).forEach(p => box.appendChild(el('p', null, p.replace(/\*\*/g, ''))));
  if (cost != null) box.appendChild(el('div', 'small', `Claude · about US$${cost < 0.01 ? cost.toFixed(3) : cost.toFixed(2)}`));
  b.appendChild(box);
  return box;
}

function hitList(b, hits, ctx) {
  if (!hits.length) return;
  b.appendChild(el('h3', null, 'From your pages'));
  hits.forEach(h => {
    const it = el('button', 'hit');
    it.append(el('span', 'small', h.label), el('span', 'hit-t', h.text.length > 260 ? h.text.slice(0, 257) + '…' : h.text));
    it.onclick = () => ctx.goTo(h.idx, h.para);
    b.appendChild(it);
  });
}

// ---------- Ask sheet ----------
export async function askSheet(ctx, preset) {
  const key = await apiKey();
  openSheet(b => {
    b.appendChild(el('h2', null, 'Ask the book'));
    b.appendChild(el('p', 'small', `Only what you’ve read so far (to ${chapterLabel(ctx.book, ctx.idx)}) is used, so nothing ahead is spoiled.`));
    const ta = el('textarea'); ta.rows = 3; ta.placeholder = 'Who is…? Why did…? What happened to…?'; ta.value = preset || '';
    ta.setAttribute('aria-label', 'Your question');
    b.appendChild(ta);
    const chips = el('div', 'pills chips');
    ['Who’s who so far?', 'What just happened?', 'Remind me of the main threads'].forEach(q => { const c = el('button', 'pill', q); c.onclick = () => { ta.value = q; go(); }; chips.appendChild(c); });
    b.appendChild(chips);
    const acts = el('div', 'actions');
    const ask = el('button', 'go', key ? 'Ask' : 'Search my pages');
    acts.appendChild(ask);
    b.appendChild(acts);
    const out = el('div'); b.appendChild(out);
    async function go() {
      const q = ta.value.trim(); if (!q) { ta.focus(); return; }
      out.replaceChildren(el('p', 'sub', 'Reading back through your pages…'));
      const chapters = await gather(ctx, window.innerHeight);
      const { user, hits } = buildAsk(ctx, chapters, `Reader's question: ${q}`);
      out.replaceChildren();
      if (key && navigator.onLine) {
        const wait = el('p', 'sub', 'Asking Claude…'); out.appendChild(wait);
        try { const a = await callClaude(user); wait.remove(); answerBlock(out, a.text, a.cost); }
        catch (e) { wait.textContent = e.message + '.'; }
      } else {
        const h = el('button', 'go', 'Ask in Claude ↗');
        h.onclick = () => handOff(user, buildAsk(ctx, chapters, `Reader's question: ${q}`, { k: 3, tailChars: 2500 }).user);
        const row = el('div', 'actions'); row.appendChild(h); out.appendChild(row);
        out.appendChild(el('p', 'small', navigator.onLine ? 'Opens Claude with your question and the pages it needs (uses your Claude plan). Add an API key in Settings to get answers right here instead.' : 'You’re offline: here is what your pages say. Ask Claude when you’re back online.'));
      }
      hitList(out, hits, ctx);
      if (!hits.length && !key) out.appendChild(el('p', 'sub', 'No passage in your pages mentions that yet.'));
    }
    ask.onclick = go;
    if (preset) setTimeout(go, 0); else setTimeout(() => ta.focus(), 60);
  });
}

// ---------- Previously on ----------
export async function previouslyOn(ctx, p, auto) {
  const chapters = await gather(ctx, 120);
  if (!chapters.length) { if (!auto) toast('Nothing read yet in this book'); return; }
  const last = tail(chapters, 700);
  const hs = (await db.byIndex('highlights', 'bookId', ctx.book.id)).filter(h => h.idx <= ctx.idx && h.idx >= ctx.idx - 3 && !h.faded).sort((a, b) => b.createdAt - a.createdAt).slice(0, 2);
  const key = await apiKey();
  openSheet(b => {
    b.appendChild(el('h2', null, `Previously, in ${ctx.book.title}`));
    b.appendChild(el('p', 'small', `${p && p.updatedAt ? 'You were last here ' + ago(p.updatedAt) + ', in ' : 'You are in '}${chapterLabel(ctx.book, ctx.idx)}.`));
    b.appendChild(el('h3', null, 'Where you left off'));
    const lt = last.map(x => x.text).join(' ');
    const q = el('p', 'recap-q', '…' + (lt.length > 700 ? lt.slice(-700).replace(/^\S*\s/, '') : lt));
    b.appendChild(q);
    if (hs.length) {
      b.appendChild(el('h3', null, 'You highlighted'));
      hs.forEach(h => b.appendChild(el('p', 'recap-h', `“${h.text.length > 200 ? h.text.slice(0, 197) + '…' : h.text}”`)));
    }
    const acts = el('div', 'actions');
    const carry = el('button', 'go', 'Carry on reading'); carry.onclick = closeSheet;
    const more = el('button', 'pill', key ? 'Recap the story so far' : 'Recap in Claude ↗');
    acts.append(carry, more); b.appendChild(acts);
    const out = el('div'); b.appendChild(out);
    const ask = `Give me a "previously on" recap so I can pick up where I left off: first 3-5 short bullet points on the main story threads so far, then a short paragraph on exactly what was happening in the latest pages. No more than 220 words.`;
    more.onclick = async () => {
      const full = buildAsk(ctx, chapters, ask, { tailChars: 16000, k: 4 }).user;
      if (!key || !navigator.onLine) { handOff(full, buildAsk(ctx, chapters, ask, { tailChars: 4500, k: 0 }).user); return; }
      more.disabled = true; out.replaceChildren(el('p', 'sub', 'Asking Claude…'));
      try { const a = await callClaude(full); out.replaceChildren(); answerBlock(out, a.text.replace(/^[-•*]\s*/gm, '• '), a.cost); }
      catch (e) { out.replaceChildren(el('p', 'sub', e.message + '.')); }
      more.disabled = false;
    };
  });
}

// ---------- settings section ----------
export async function claudeSettings(b) {
  const c = await db.getMeta('claude', null);
  const spent = await db.getMeta('claudeSpend', 0);
  b.appendChild(el('h3', null, 'Ask the book'));
  b.appendChild(el('p', 'sub', 'Without a key, “Ask in Claude” opens the Claude app on your plan. With your own Anthropic API key, answers appear right here (billed to that API account, about one US cent a question).'));
  const inp = el('input'); inp.type = 'password'; inp.autocomplete = 'off'; inp.placeholder = c && c.key ? 'Key saved on this phone (' + c.key.slice(0, 10) + '…)' : 'Anthropic API key (sk-ant-…)';
  inp.setAttribute('aria-label', 'Anthropic API key');
  b.appendChild(inp);
  const row = el('div', 'actions');
  const save = el('button', 'pill', 'Save key'); save.onclick = async () => { const k = inp.value.trim(); if (!/^sk-ant-/.test(k)) { toast('That does not look like an Anthropic key'); return; } await db.setMeta('claude', { key: k }); inp.value = ''; inp.placeholder = 'Key saved on this phone (' + k.slice(0, 10) + '…)'; toast('Saved on this phone only'); };
  const del = el('button', 'pill warn', 'Remove key'); del.onclick = async () => { await db.setMeta('claude', null); inp.placeholder = 'Anthropic API key (sk-ant-…)'; toast('Key removed'); };
  row.append(save, del); b.appendChild(row);
  b.appendChild(el('p', 'small', `The key never leaves this phone except to api.anthropic.com, and is not in backups. Spent here so far: about US$${spent.toFixed(2)}.`)).style.marginTop = '8px';
}
