// Translate: series notes (glossary, style, character voices), tap-to-translate, and whole-chapter translation.
// Scope rule (translation rulebook, section 0): whole chapters only for books that are public domain, your own
// writing, or that you have the rights holder's permission for. Every other book gets reading aids only:
// names and terms, character notes, and a few sentences at a time.
import { db } from './db.js';
import { el, openSheet, closeSheet, toast, chapterLabel } from './ui.js';
import { chapterParas } from './text.js';
import { apiKey, callClaude, handOff, answerBlock } from './ask.js';

const PRICE_IN = 4 / 1e6, PRICE_OUT = 20 / 1e6; // same model as Ask the book
export const RIGHTS = [
  ['copyrighted', 'Bought or borrowed'],
  ['pd', 'Public domain'],
  ['own', 'My own writing'],
  ['permission', 'I have permission']
];
const FULL_OK = new Set(['pd', 'own', 'permission']);
const SHORT_CAP = 600;   // characters per tap-to-translate on a copyrighted book (a few sentences)
const LONG_CAP = 4000;
const CHUNK = 2200;      // source characters per translation request

// ---------- storage ----------
export function seriesOf(book) {
  const t = (book.series || book.title || '').replace(/[\s,:\-–—]*(\(|\[)?\s*(vol(ume)?\.?|part|book|bk\.?)\s*\d+.*$/i, '').replace(/\s*第\s*[0-9０-９一二三四五六七八九十]+\s*[巻部話].*$/, '').trim();
  return t || book.title || 'Untitled';
}
export async function bookTr(book) { return Object.assign({ rights: 'copyrighted', series: seriesOf(book), view: 'en' }, await db.getMeta('tr:book:' + book.id, {})); }
function saveBookTr(book, t) { return db.setMeta('tr:book:' + book.id, t); }
export async function notesFor(series) { return Object.assign({ style: '', glossary: [], voices: [], sampleOK: false }, await db.getMeta('tr:series:' + series.toLowerCase(), {})); }
function saveNotes(series, n) { return db.setMeta('tr:series:' + series.toLowerCase(), n); }
const trKey = (book, idx) => `tr:${book.id}:${idx}`;
export async function chapterTr(book, idx) { return db.get('files', trKey(book, idx)); }
async function translatedCount(book) { let n = 0; for (let i = 0; i < book.spine.length; i++) if (await chapterTr(book, i)) n++; return n; }

// ---------- notes text format (easy to edit, import and export) ----------
// # Style        free text
// # Glossary     source = English  # note      (or just: English  # note)
// # Characters   Name: how they talk
export function parseNotes(text) {
  const n = { style: '', glossary: [], voices: [] };
  let sec = 'style'; const style = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const h = line.match(/^#+\s*(style|glossary|names|terms|characters?|voices?)\b/i);
    if (h) { const w = h[1].toLowerCase(); sec = w.startsWith('char') || w.startsWith('voice') ? 'voices' : w === 'style' ? 'style' : 'glossary'; continue; }
    if (!line) { if (sec === 'style') style.push(''); continue; }
    if (sec === 'style') style.push(line.replace(/^[-*]\s+/, '- '));
    else if (sec === 'glossary') {
      const body = line.replace(/^[-*|]\s*/, '').replace(/\|\s*$/, '');
      const [main, note = ''] = body.split(/\s+#\s+|\s+\|\s+/);
      const m = main.split(/\s*(?:=|→|->)\s*/);
      const e = m.length > 1 ? { src: m[0].trim(), en: m.slice(1).join(' ').trim(), note: note.trim() } : { src: '', en: m[0].trim(), note: note.trim() };
      if (e.en && !/^-+$/.test(e.en)) n.glossary.push(e);
    } else {
      const m = line.replace(/^[-*]\s*/, '').replace(/\*\*/g, '').match(/^([^:]{1,40}):\s*(.+)$/);
      if (m) n.voices.push({ name: m[1].trim(), note: m[2].trim() });
    }
  }
  n.style = style.join('\n').trim();
  return n;
}
export function notesText(n) {
  const g = n.glossary.map(e => (e.src ? `${e.src} = ${e.en}` : e.en) + (e.note ? `  # ${e.note}` : '')).join('\n');
  const v = n.voices.map(c => `${c.name}: ${c.note}`).join('\n');
  return `# Style\n${n.style || ''}\n\n# Glossary\n${g}\n\n# Characters\n${v}\n`;
}

// ---------- prompts (the rulebook, condensed) ----------
function rulebook(book, notes) {
  const g = notes.glossary.length ? '\n<glossary note="always use these English spellings">\n' + notes.glossary.map(e => (e.src ? `${e.src} = ${e.en}` : e.en) + (e.note ? ` (${e.note})` : '')).join('\n') + '\n</glossary>' : '';
  const v = notes.voices.length ? '\n<character_voices>\n' + notes.voices.map(c => `${c.name}: ${c.note}`).join('\n') + '\n</character_voices>' : '';
  const s = notes.style ? `\n<house_style>\n${notes.style}\n</house_style>` : '';
  return `You are a literary translator turning a novel (often a Japanese light novel) into natural, readable English for one reader: ${book.title}${book.author ? ' by ' + book.author : ''}.
Rules:
- Meaning first, then voice and flow. Never summarise, skip or add. If a line is ambiguous, pick the likelier reading and keep going.
- Natural English, not literal machine translation. Contractions in dialogue unless a character really speaks formally. Short sentences in action.
- Cut machine-translation habits: "However/Moreover/Furthermore/Nevertheless/Additionally" openers, "Upon/Having + -ing" openers, repeated subjects every paragraph, vague "that person", literal idioms, passive voice where the original just omits the subject (choose the natural English subject).
- Honorifics: drop -san/-kun/-chan/-sama by default; where politeness matters use Mr./Miss + name, ma'am, sir, boss. Keep how each character addresses each other consistent.
- Curly quotes for speech, em-dashes for interruptions, "..." for trailing off. Inner or telepathic speech in italics marked with *asterisks*, no quote marks; convert 『』 and 「」 accordingly. Keep scene-break symbols as they are.
- Names and terms exactly as in the glossary. Units, currencies and proper nouns in one consistent form.
- Past-tense narration stays past tense.${s}${g}${v}`;
}

function numbered(paras) { return paras.map((p, i) => `[${i + 1}] ${p}`).join('\n'); }

export function parseNumbered(text, n) {
  const out = new Array(n).fill('');
  const re = /^\s*\[(\d+)\]\s?/;
  let cur = -1; let hits = 0;
  for (const line of text.replace(/\r/g, '').split('\n')) {
    const m = line.match(re);
    if (m) { cur = parseInt(m[1], 10) - 1; hits++; if (cur >= 0 && cur < n) out[cur] = line.replace(re, '').trim(); continue; }
    if (cur >= 0 && cur < n && line.trim()) out[cur] += (out[cur] ? '\n' : '') + line.trim();
  }
  if (!hits) return text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
  return out;
}

// Split a chapter into ~CHUNK-character runs of whole paragraphs.
export function chunks(paras) {
  const out = []; let cur = []; let n = 0;
  for (const p of paras) {
    if (n && n + p.length > CHUNK) { out.push(cur); cur = []; n = 0; }
    cur.push(p); n += p.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

function translateAsk(chunk, prevEn, i, total) {
  return `${prevEn ? `<previous_english note="end of the last part, for continuity only; do not repeat it">\n${prevEn}\n</previous_english>\n\n` : ''}<source part="${i + 1} of ${total}">\n${numbered(chunk)}\n</source>\n\nTranslate the source into English. Write exactly one English paragraph per numbered source paragraph, starting each with its [n] marker. Output nothing else.`;
}
function editAsk(chunk, draft) {
  return `<source>\n${numbered(chunk)}\n</source>\n\n<draft_translation>\n${numbered(draft)}\n</draft_translation>\n\nEdit pass. Check the draft against the source for meaning, then rewrite for voice and flow: every line of dialogue in that speaker's voice, glossary spellings, house style, no machine-translation habits. Keep the [n] markers, one paragraph each. Output only the edited paragraphs.`;
}

// Script check after the edit pass: glossary terms that went missing, leftover honorifics, MTL connectives.
export function consistency(srcParas, enParas, notes) {
  const src = srcParas.join('\n'); const en = enParas.join('\n');
  const flags = [];
  for (const e of notes.glossary) if (e.src && src.includes(e.src) && !en.includes(e.en)) flags.push(`“${e.en}” (for ${e.src}) doesn’t appear`);
  const hon = (en.match(/\b\w+-(san|kun|chan|sama|dono|senpai)\b/gi) || []); if (hon.length) flags.push(`${hon.length} leftover honorific${hon.length > 1 ? 's' : ''} (${Array.from(new Set(hon)).slice(0, 3).join(', ')})`);
  const words = (en.match(/\S+/g) || []).length || 1;
  const conn = (en.match(/\b(However|Moreover|Furthermore|Nevertheless|Additionally)\b/g) || []).length;
  if (conn / words * 1000 > 1.5) flags.push(`${conn} “However/Moreover”-type openers`);
  if (/[『』「」]/.test(en)) flags.push('Japanese brackets left in');
  return flags;
}

function estimate(paras, notesLen) {
  const chars = paras.reduce((a, p) => a + p.length, 0);
  const cjk = (paras.join('').match(/[぀-ヿ㐀-鿿]/g) || []).length / Math.max(1, chars) > 0.3;
  const srcTok = cjk ? chars * 1.1 : chars / 4;
  const outTok = cjk ? chars * 0.9 : chars / 3.6;
  const n = Math.max(1, Math.ceil(chars / CHUNK));
  const sys = 900 + notesLen / 3.5;
  const inTok = n * sys * 2 + srcTok * 2 + outTok * 2;
  return { usd: inTok * PRICE_IN + outTok * 2 * PRICE_OUT, chunks: n, chars };
}

// ---------- whole-chapter translation (API key) ----------
const running = new Set();
async function translateChapter(book, idx, ep, onStep) {
  const key = trKey(book, idx);
  if (running.has(key)) throw new Error('Already translating this chapter');
  running.add(key);
  try {
    const t = await bookTr(book); const notes = await notesFor(t.series);
    const system = rulebook(book, notes);
    const paras = await chapterParas(ep, idx);
    if (!paras.length) throw new Error('No text in this chapter');
    const cs = chunks(paras);
    const prev = idx > 0 ? await chapterTr(book, idx - 1) : null;
    let prevEn = prev ? prev.paras.slice(-3).join('\n') : '';
    const en = []; let cost = 0;
    for (let i = 0; i < cs.length; i++) {
      onStep && onStep(i + 1, cs.length, 'translating');
      const a = await callClaude(translateAsk(cs[i], prevEn, i, cs.length), 8000, system, 'medium');
      let draft = parseNumbered(a.text, cs[i].length);
      onStep && onStep(i + 1, cs.length, 'editing');
      const b = await callClaude(editAsk(cs[i], draft), 8000, system, 'medium');
      const edited = parseNumbered(b.text, cs[i].length);
      if (edited.filter(Boolean).length >= draft.filter(Boolean).length * 0.8) draft = edited;
      cost += a.cost + b.cost;
      en.push(...draft.map((p, j) => p || `[${cs[i][j]}]`));
      prevEn = draft.slice(-3).join('\n');
    }
    const rec = { id: key, kind: 'translation', paras: en, flags: consistency(paras, en, notes), cost, at: Date.now(), via: 'api' };
    await db.put('files', rec);
    return rec;
  } finally { running.delete(key); }
}

// ---------- the Translate sheet ----------
export async function translateSheet(ctx) {
  const { book, idx, ep } = ctx;
  const t = await bookTr(book);
  const key = await apiKey();
  openSheet(async b => {
    b.appendChild(el('h2', null, 'Translate'));
    // who owns it
    b.appendChild(el('h3', null, 'This book is'));
    const rp = el('div', 'pills');
    RIGHTS.forEach(([k, n]) => {
      const p = el('button', 'pill' + (t.rights === k ? ' on' : ''), n);
      p.onclick = async () => { t.rights = k; await saveBookTr(book, t); closeSheet(); translateSheet(ctx); };
      rp.appendChild(p);
    });
    b.appendChild(rp);
    const full = FULL_OK.has(t.rights);
    b.appendChild(el('p', 'small', full
      ? 'Whole chapters can be translated, for your own reading on this phone.'
      : 'For books you bought or borrowed, Shelf gives reading aids only: names and terms, character notes, and a few sentences at a time (select text, then Translate). Whole chapters are for public-domain books, your own writing, or with the rights holder’s permission. If an official English edition exists, that’s the one to read.')).style.marginTop = '8px';

    // series notes
    const notes = await notesFor(t.series);
    b.appendChild(el('h3', null, 'Series notes'));
    const sr = el('div', 'tr-series');
    const sIn = el('input'); sIn.value = t.series; sIn.setAttribute('aria-label', 'Series name');
    sIn.onchange = async () => { t.series = sIn.value.trim() || seriesOf(book); await saveBookTr(book, t); closeSheet(); translateSheet(ctx); };
    sr.appendChild(sIn); b.appendChild(sr);
    b.appendChild(el('p', 'small', `${notes.glossary.length} names and terms · ${notes.voices.length} characters${notes.style ? ' · house style set' : ''}. Shared by every volume in this series.`));
    const nr = el('div', 'actions');
    const look = el('button', 'pill', 'Names & characters'); look.onclick = () => notesView(ctx, t.series, notes);
    const edit = el('button', 'pill', 'Edit notes'); edit.onclick = () => notesEditor(ctx, t.series, notes);
    nr.append(look, edit); b.appendChild(nr);

    if (!full) return;
    // whole chapters
    const tr = await chapterTr(book, idx);
    const done = await translatedCount(book);
    b.appendChild(el('h3', null, 'Whole chapters'));
    const paras = await chapterParas(ep, idx);
    const est = estimate(paras, notesText(notes).length);
    const label = chapterLabel(book, idx) || 'This chapter';
    if (!notes.sampleOK) b.appendChild(el('p', 'sub', done ? 'Read the sample chapter. If the voice is right, approve it and the rest of the series follows the same notes.' : 'First, one sample chapter. You check the voice, adjust the notes if needed, then approve it before translating more.'));
    if (tr) {
      b.appendChild(el('p', 'small', `${label} is translated${tr.cost ? ` (about US$${tr.cost.toFixed(2)})` : ''}. ${done} chapter${done === 1 ? '' : 's'} done in this book.`));
      if (tr.flags && tr.flags.length) { const f = el('div', 'answer tr-flags'); f.appendChild(el('div', 'small', 'Consistency check')); tr.flags.forEach(x => f.appendChild(el('p', null, x))); b.appendChild(f); }
    }
    const row = el('div', 'actions');
    if (tr && !notes.sampleOK) {
      const ok = el('button', 'go', 'Approve this style'); ok.onclick = async () => { notes.sampleOK = true; await saveNotes(t.series, notes); toast('Style approved for ' + t.series); closeSheet(); translateSheet(ctx); };
      row.appendChild(ok);
    }
    if (tr) {
      const v = el('button', 'pill', t.view === 'en' ? 'Show original' : 'Show English'); v.onclick = async () => { t.view = t.view === 'en' ? 'orig' : 'en'; await saveBookTr(book, t); closeSheet(); ctx.reload(); };
      row.appendChild(v);
    }
    const canRun = notes.sampleOK || !done || (done === 1 && tr);
    if (canRun) {
      const run = el('button', tr ? 'pill' : 'go', tr ? 'Translate again' : (notes.sampleOK ? `Translate ${label}` : 'Translate a sample chapter'));
      run.onclick = () => runChapter(ctx, run, key);
      row.appendChild(run);
    }
    b.appendChild(row);
    b.appendChild(el('p', 'small', key
      ? `${label}: ${est.chars.toLocaleString()} characters, ${est.chunks} part${est.chunks > 1 ? 's' : ''}, translate then edit pass. About US$${est.usd.toFixed(2)} on your API key.`
      : `No API key on this phone, so this uses your Claude plan: Shelf copies each part (${est.chunks} for this chapter) to Claude, you copy the answer back. Add a key in Settings to do it in one tap.`)).style.marginTop = '8px';
    if (notes.sampleOK && key) {
      const next = el('button', 'pill', 'Translate the next 5 chapters');
      next.onclick = () => runAhead(ctx, 5);
      const r2 = el('div', 'actions'); r2.appendChild(next); b.appendChild(r2);
    }
  });
}

async function runChapter(ctx, btn, key) {
  if (!key || !navigator.onLine) { if (!navigator.onLine && key) toast('You’re offline'); else handOffChapter(ctx); return; }
  btn.disabled = true;
  try {
    const rec = await translateChapter(ctx.book, ctx.idx, ctx.ep, (i, n, what) => toast(`Translating ${chapterLabel(ctx.book, ctx.idx)}: part ${i} of ${n}, ${what}…`, 0));
    const t = await bookTr(ctx.book); t.view = 'en'; await saveBookTr(ctx.book, t);
    toast(`Done${rec.flags.length ? `, ${rec.flags.length} thing${rec.flags.length > 1 ? 's' : ''} to check` : ''}. About US$${rec.cost.toFixed(2)}.`, 4000);
    closeSheet(); ctx.reload();
  } catch (e) { toast(e.message, 5000); btn.disabled = false; }
}

async function runAhead(ctx, n) {
  closeSheet();
  let made = 0;
  for (let i = ctx.idx + 1; i < ctx.book.spine.length && made < n; i++) {
    if (await chapterTr(ctx.book, i)) continue;
    if (((ctx.book.lens || [])[i] || 0) < 200) continue;
    try { await translateChapter(ctx.book, i, ctx.ep, (k, m, what) => toast(`Chapter ${made + 1} of ${n}: part ${k} of ${m}, ${what}…`, 0)); made++; }
    catch (e) { toast(e.message, 5000); return; }
  }
  toast(made ? `${made} more chapter${made > 1 ? 's' : ''} translated.` : 'Nothing left to translate ahead.', 4000);
}

// Free path: one part at a time through the Claude app, answer pasted back.
async function handOffChapter(ctx) {
  const { book, idx, ep } = ctx;
  const t = await bookTr(book); const notes = await notesFor(t.series);
  const system = rulebook(book, notes);
  const paras = await chapterParas(ep, idx);
  const cs = chunks(paras);
  const got = new Array(cs.length).fill(null);
  openSheet(b => {
    b.appendChild(el('h2', null, `Translate ${chapterLabel(book, idx) || 'this chapter'}`));
    b.appendChild(el('p', 'small', 'For each part: tap Open in Claude (the request is copied too), wait for the answer, copy all of it, come back and paste it here.'));
    const list = el('div');
    const save = el('button', 'go', 'Save translation'); save.disabled = true;
    cs.forEach((c, i) => {
      const box = el('div', 'tr-part');
      box.appendChild(el('h3', null, `Part ${i + 1} of ${cs.length}`));
      const open = el('button', 'pill', 'Open in Claude ↗');
      open.onclick = () => {
        const prevEn = i > 0 && got[i - 1] ? got[i - 1].slice(-3).join('\n') : '';
        const ask = translateAsk(c, prevEn, i, cs.length) + '\nDo the translation and then your own edit pass for voice and flow before answering; output only the final paragraphs.';
        handOff(ask, ask, system);
      };
      const ta = el('textarea'); ta.rows = 3; ta.placeholder = 'Paste Claude’s answer for this part'; ta.setAttribute('aria-label', `Answer for part ${i + 1}`);
      const st = el('div', 'small');
      ta.oninput = () => {
        const v = ta.value.trim();
        got[i] = v ? parseNumbered(v, c.length) : null;
        const n = got[i] ? got[i].filter(Boolean).length : 0;
        st.textContent = got[i] ? `${n} of ${c.length} paragraphs` : '';
        save.disabled = got.some(x => !x);
      };
      box.append(open, ta, st); list.appendChild(box);
    });
    b.appendChild(list);
    save.onclick = async () => {
      const en = []; got.forEach((g, i) => en.push(...cs[i].map((p, j) => g[j] || `[${p}]`)));
      const rec = { id: trKey(book, idx), kind: 'translation', paras: en, flags: consistency(paras, en, notes), cost: 0, at: Date.now(), via: 'claude-app' };
      await db.put('files', rec);
      t.view = 'en'; await saveBookTr(book, t);
      closeSheet(); toast(rec.flags.length ? `Saved. ${rec.flags.length} thing${rec.flags.length > 1 ? 's' : ''} to check in Translate.` : 'Saved'); ctx.reload();
    };
    const row = el('div', 'actions'); row.appendChild(save); b.appendChild(row);
  });
}

// ---------- notes: view and edit ----------
function notesView(ctx, series, notes) {
  openSheet(b => {
    b.appendChild(el('h2', null, series));
    const q = el('input'); q.placeholder = 'Find a name or term'; q.setAttribute('aria-label', 'Find a name or term'); b.appendChild(q);
    const list = el('div');
    const draw = () => {
      const f = q.value.trim().toLowerCase();
      list.replaceChildren();
      const g = notes.glossary.filter(e => !f || (e.en + ' ' + e.src + ' ' + e.note).toLowerCase().includes(f));
      const v = notes.voices.filter(c => !f || (c.name + ' ' + c.note).toLowerCase().includes(f));
      if (v.length) { list.appendChild(el('h3', null, 'Characters')); v.forEach(c => { const d = el('div', 'tr-entry'); d.append(el('b', null, c.name), el('span', null, c.note)); list.appendChild(d); }); }
      if (g.length) { list.appendChild(el('h3', null, 'Names and terms')); g.forEach(e => { const d = el('div', 'tr-entry'); d.append(el('b', null, e.en), el('span', null, [e.src, e.note].filter(Boolean).join(' · '))); list.appendChild(d); }); }
      if (!g.length && !v.length) list.appendChild(el('p', 'sub', notes.glossary.length || notes.voices.length ? 'Nothing matches.' : 'No notes yet. Tap Edit notes, or import a notes file.'));
    };
    q.oninput = draw; draw(); b.appendChild(list);
  });
}

function notesEditor(ctx, series, notes) {
  openSheet(b => {
    b.appendChild(el('h2', null, `Notes: ${series}`));
    b.appendChild(el('p', 'small', 'Three parts. # Style: how the English should read. # Glossary: one per line, source = English  # note. # Characters: Name: how they talk.'));
    const ta = el('textarea', 'tr-notes'); ta.rows = 14; ta.value = notesText(notes); ta.setAttribute('aria-label', 'Series notes'); ta.spellcheck = false;
    b.appendChild(ta);
    const row = el('div', 'actions');
    const save = el('button', 'go', 'Save');
    save.onclick = async () => { const n = parseNotes(ta.value); n.sampleOK = notes.sampleOK; await saveNotes(series, n); toast(`Saved: ${n.glossary.length} terms, ${n.voices.length} characters`); closeSheet(); translateSheet(ctx); };
    const imp = el('button', 'pill', 'Import file');
    const pick = el('input'); pick.type = 'file'; pick.accept = '.txt,.md,text/plain,text/markdown'; pick.hidden = true;
    pick.onchange = async () => { const f = pick.files[0]; if (f) { ta.value = await f.text(); toast('Loaded. Check it, then Save.'); } };
    imp.onclick = () => pick.click();
    const exp = el('button', 'pill', 'Export');
    exp.onclick = async () => {
      const file = new File([ta.value], `${series.replace(/[^\w\- ]+/g, '').trim() || 'series'} notes.md`, { type: 'text/markdown' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: file.name }); return; } catch (e) { if (e.name === 'AbortError') return; } }
      const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    };
    row.append(save, imp, exp, pick); b.appendChild(row);
    if (notes.sampleOK) {
      const r = el('button', 'pill warn', 'Ask for a new sample'); r.onclick = async () => { notes.sampleOK = false; await saveNotes(series, notes); toast('The next chapter will be a sample again'); };
      const r2 = el('div', 'actions'); r2.appendChild(r); b.appendChild(r2);
    }
  });
}

// ---------- tap-to-translate (any book; short on copyrighted ones) ----------
export async function translateSelection(ctx, text) {
  const t = await bookTr(ctx.book); const notes = await notesFor(t.series);
  const cap = FULL_OK.has(t.rights) ? LONG_CAP : SHORT_CAP;
  const key = await apiKey();
  const low = text.toLowerCase();
  const hits = notes.glossary.filter(e => (e.src && text.includes(e.src)) || (e.en && e.en.length > 2 && low.includes(e.en.toLowerCase()))).slice(0, 6);
  const who = notes.voices.filter(c => low.includes(c.name.toLowerCase().split(/[\s(]/)[0])).slice(0, 3);
  openSheet(async b => {
    b.appendChild(el('h2', null, 'Translate'));
    const src = el('p', 'tr-src', text.length > 400 ? text.slice(0, 397) + '…' : text); b.appendChild(src);
    if (hits.length || who.length) {
      const d = el('div', 'tr-hits');
      who.forEach(c => { const x = el('div', 'tr-entry'); x.append(el('b', null, c.name), el('span', null, c.note)); d.appendChild(x); });
      hits.forEach(e => { const x = el('div', 'tr-entry'); x.append(el('b', null, e.en), el('span', null, [e.src, e.note].filter(Boolean).join(' · '))); d.appendChild(x); });
      b.appendChild(d);
    }
    if (text.length > cap) {
      b.appendChild(el('p', 'sub', FULL_OK.has(t.rights) ? 'That’s a long passage: select a few paragraphs at a time, or translate the whole chapter from the Translate button.' : `For books you bought or borrowed, Shelf translates a few sentences at a time (up to ${SHORT_CAP} characters). Select a shorter passage.`));
      return;
    }
    const ask = `Translate this passage into natural English. If it is already English, explain any words, names or references a reader might miss instead. Then, on a new line starting "Note:", one short line on anything the English can't carry (wordplay, tone, honorifics), only if there is something worth saying.\n\n<passage>\n${text}\n</passage>`;
    const system = rulebook(ctx.book, notes);
    const out = el('div'); b.appendChild(out);
    if (key && navigator.onLine) {
      out.appendChild(el('p', 'sub', 'Translating…'));
      try { const a = await callClaude(ask, 1500, system, 'low'); out.replaceChildren(); answerBlock(out, a.text, a.cost); }
      catch (e) { out.replaceChildren(el('p', 'sub', e.message + '.')); }
    } else {
      const h = el('button', 'go', 'Translate in Claude ↗'); h.onclick = () => handOff(ask, ask, system);
      const row = el('div', 'actions'); row.appendChild(h); out.appendChild(row);
      out.appendChild(el('p', 'small', navigator.onLine ? 'Opens Claude with the passage and your series notes (your Claude plan). Add an API key in Settings to see it right here.' : 'You’re offline. The names above come from your series notes.'));
    }
  });
}
