// Read-aloud ("audiobook mode"): reads from where you are, follows along on the page, carries on into the next chapter.
// Two voices: the phone's own (free, offline) or, if you add your own Azure Speech key, Microsoft's Ryan neural voice.
import { db } from './db.js';
import { $, el, openSheet, closeSheet, toast } from './ui.js';

const LEAVES = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,dt,dd,div';
let api = null;            // { content(), next(), title() }
let units = [];            // elements being read
let at = 0;                // index into units
let playing = false;
let gen = 0;               // bumps on every stop so stale callbacks die
let rate = 1;
let sleep = null;          // { kind: 'min', until } | { kind: 'chapter' }
let sleepTimer = null;
let wake = null;
let audio = null;          // Azure playback
const prefetch = new Map(); // unit text -> Promise<blob url>
let player = null;

export async function initListen(hooks) {
  api = hooks;
  rate = await db.getMeta('listenRate', 1);
  if ('speechSynthesis' in window) speechSynthesis.getVoices();
  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    try {
      ms.setActionHandler('play', () => play());
      ms.setActionHandler('pause', () => pause());
      ms.setActionHandler('nexttrack', () => skip(1));
      ms.setActionHandler('previoustrack', () => skip(-1));
    } catch (e) { /* older browsers */ }
  }
}

export function isListening() { return !!player; }

// ---------- voices ----------
export function systemVoices() {
  if (!('speechSynthesis' in window)) return [];
  return speechSynthesis.getVoices().filter(v => /^en/i.test(v.lang));
}
function rankVoice(v) {
  let s = 0;
  if (/ryan/i.test(v.name)) s += 100;
  if (/natural|online|neural|premium|enhanced/i.test(v.name)) s += 40;
  if (/en[-_]GB/i.test(v.lang)) s += 20;
  if (/google uk english male/i.test(v.name)) s += 30;
  if (!v.localService) s += 5;
  return s;
}
export function bestVoice(pick) {
  const vs = systemVoices();
  if (pick && pick.name) { const v = vs.find(x => x.name === pick.name); if (v) return v; }
  return vs.slice().sort((a, b) => rankVoice(b) - rankVoice(a))[0] || null;
}
async function voiceSetting() { return db.getMeta('voice', { engine: 'system', name: '' }); }
async function azure() { const a = await db.getMeta('azure', null); return a && a.key && a.region ? a : null; }
async function useAzure() { const v = await voiceSetting(); return v.engine === 'azure' && !!(await azure()) && navigator.onLine; }

// ---------- public controls ----------
export async function startListening(fromEl) {
  if (!('speechSynthesis' in window) && !(await azure())) { toast('This browser cannot read aloud'); return; }
  showPlayer();
  collect();
  at = fromEl ? Math.max(0, units.findIndex(u => u === fromEl || u.contains(fromEl) || fromEl.contains(u))) : firstVisible();
  play();
}
export function stopListening() {
  halt();
  units.forEach(u => u.classList.remove('speaking'));
  if (player) { player.remove(); player = null; }
  clearTimeout(sleepTimer); sleep = null;
  document.body.classList.remove('listening');
}
// The reader calls this after it renders a new chapter while we are reading aloud.
export function chapterChanged() {
  if (!player) return;
  collect(); at = 0;
  if (playing) { if (sleep && sleep.kind === 'chapter') { pause(); sleep = null; refresh(); toast('Sleep timer: stopped at the end of the chapter'); return; } speakFrom(); }
}

function collect() {
  const c = api.content();
  units = c ? Array.from(c.querySelectorAll(LEAVES)).filter(b => !b.querySelector(LEAVES) && b.textContent.trim()) : [];
}
function firstVisible() {
  const top = 60;
  const i = units.findIndex(u => u.getBoundingClientRect().bottom > top);
  return Math.max(0, i);
}

function play() { playing = true; holdAwake(); speakFrom(); refresh(); }
function pause() { playing = false; halt(); refresh(); releaseAwake(); }
function skip(d) { halt(); at = Math.max(0, Math.min(units.length - 1, at + d)); if (playing) speakFrom(); else mark(); }

function halt() {
  gen++;
  try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch (e) { /* ignore */ }
  if (audio) { audio.pause(); audio.removeAttribute('src'); }
}

function mark() {
  units.forEach((u, i) => u.classList.toggle('speaking', i === at));
  const u = units[at]; if (!u) return;
  const r = u.getBoundingClientRect();
  if (r.top < 60 || r.bottom > window.innerHeight - 150) u.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

async function speakFrom() {
  const my = ++gen;
  if (at >= units.length) {
    units.forEach(u => u.classList.remove('speaking'));
    const more = await api.next();       // renders the next chapter, which calls chapterChanged()
    if (!more && my === gen) { pause(); toast('That’s the end of the book'); }
    return;
  }
  mark();
  const text = units[at].textContent.replace(/\s+/g, ' ').trim();
  const done = () => { if (my !== gen || !playing) return; at++; speakFrom(); };
  if (await useAzure()) {
    if (my !== gen) return;
    for (let k = 1; k <= 2; k++) if (units[at + k]) fetchAzure(units[at + k].textContent.replace(/\s+/g, ' ').trim()).catch(() => {});
    try { await playAzure(text, my); done(); }
    catch (e) { if (my !== gen) return; toast('Ryan voice unavailable (' + (e.message || 'error') + '). Using the phone voice.'); const v = await voiceSetting(); v.engine = 'system'; await db.setMeta('voice', v); refresh(); speakSystem(text, my, done); }
  } else speakSystem(text, my, done);
}

// Phone voice: sentence-sized pieces (long utterances get cut off on some phones).
async function speakSystem(text, my, done) {
  const v = bestVoice(await voiceSetting());
  const parts = chunks(text, 220);
  let k = 0;
  const next = () => {
    if (my !== gen) return;
    if (k >= parts.length) { done(); return; }
    const u = new SpeechSynthesisUtterance(parts[k++]);
    if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'en-GB';
    u.rate = rate;
    u.onend = next;
    u.onerror = e => { if (my === gen && e.error !== 'interrupted' && e.error !== 'canceled') next(); };
    speechSynthesis.speak(u);
  };
  next();
}
export function chunks(text, max) {
  const sents = text.match(/[^.!?…]+[.!?…]+["'”’)\]]*\s*|[^.!?…]+$/g) || [text];
  const out = []; let buf = '';
  for (const s of sents) {
    if ((buf + s).length > max && buf) { out.push(buf.trim()); buf = ''; }
    if (s.length > max) { for (const w of s.split(/(?<=[,;:—–])\s+/)) { if ((buf + w).length > max && buf) { out.push(buf.trim()); buf = ''; } buf += w + ' '; } }
    else buf += s;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

// Azure neural voice (only with the user's own key, kept on this phone).
function esc(s) { return s.replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c])); }
async function fetchAzure(text) {
  const key = text + '|' + rate;
  if (prefetch.has(key)) return prefetch.get(key);
  const p = (async () => {
    const a = await azure(); if (!a) throw new Error('no key');
    const voice = a.voice || 'en-GB-RyanNeural';
    const pct = Math.round((rate - 1) * 100);
    const ssml = `<speak version="1.0" xml:lang="en-GB"><voice name="${esc(voice)}"><prosody rate="${pct >= 0 ? '+' : ''}${pct}%">${esc(text.slice(0, 4000))}</prosody></voice></speak>`;
    const r = await fetch(`https://${encodeURIComponent(a.region)}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST', referrerPolicy: 'no-referrer',
      headers: { 'Ocp-Apim-Subscription-Key': a.key, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3' },
      body: ssml
    });
    if (!r.ok) throw new Error(r.status === 401 ? 'key not accepted' : 'HTTP ' + r.status);
    return URL.createObjectURL(await r.blob());
  })();
  prefetch.set(key, p);
  p.catch(() => prefetch.delete(key));
  if (prefetch.size > 8) { const [k0, v0] = prefetch.entries().next().value; prefetch.delete(k0); v0.then(u => URL.revokeObjectURL(u)).catch(() => {}); }
  return p;
}
async function playAzure(text, my) {
  const url = await fetchAzure(text);
  if (my !== gen) return;
  if (!audio) { audio = new Audio(); audio.preload = 'auto'; }
  audio.src = url;
  if ('mediaSession' in navigator && window.MediaMetadata) navigator.mediaSession.metadata = new MediaMetadata({ title: api.title(), artist: 'Shelf' });
  await new Promise((res, rej) => {
    audio.onended = res; audio.onerror = () => rej(new Error('playback failed'));
    audio.play().catch(rej);
  });
}

// ---------- keep the screen awake while the phone voice reads ----------
async function holdAwake() { try { if ('wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch (e) { /* not allowed */ } }
function releaseAwake() { if (wake) { wake.release().catch(() => {}); wake = null; } }
document.addEventListener('visibilitychange', () => { if (!document.hidden && playing) holdAwake(); });

// ---------- player bar ----------
function showPlayer() {
  if (player) return;
  document.body.classList.add('listening');
  player = el('div', 'player'); player.id = 'player';
  const b = (cls, label, fn, aria) => { const x = el('button', cls, label); x.onclick = fn; if (aria) x.setAttribute('aria-label', aria); return x; };
  player.append(
    b('pp-back', '⏮', () => skip(-1), 'Previous paragraph'),
    b('pp-play', '', () => (playing ? pause() : play()), 'Play or pause'),
    b('pp-fwd', '⏭', () => skip(1), 'Next paragraph'),
    b('pp-rate', '', cycleRate, 'Speed'),
    b('pp-sleep', '', sleepSheet, 'Sleep timer'),
    b('pp-voice', '', voiceSheet, 'Voice'),
    b('pp-x', '✕', stopListening, 'Stop reading aloud')
  );
  $('read').appendChild(player);
  refresh();
}
async function refresh() {
  if (!player) return;
  player.querySelector('.pp-play').textContent = playing ? '❚❚' : '▶';
  player.querySelector('.pp-rate').textContent = +rate.toFixed(2) + '×';
  player.querySelector('.pp-sleep').textContent = sleep ? (sleep.kind === 'chapter' ? '☾ ch' : '☾ ' + Math.max(1, Math.round((sleep.until - Date.now()) / 60000)) + 'm') : '☾';
  const v = await voiceSetting();
  const name = v.engine === 'azure' && (await azure()) ? 'Ryan' : ((bestVoice(v) || {}).name || 'Voice').replace(/^(Microsoft|Google)\s+/, '').replace(/\s*\(.*$/, '').replace(/\bEnglish\b\s*/, '').replace(/\s+-\s.*$/, '').trim().slice(0, 16);
  player.querySelector('.pp-voice').textContent = name;
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
}
const RATES = [0.85, 1, 1.1, 1.25, 1.5];
function cycleRate() {
  rate = RATES[(RATES.indexOf(rate) + 1) % RATES.length] || 1;
  db.setMeta('listenRate', rate); refresh();
  if (playing) { halt(); speakFrom(); }
}
function sleepSheet() {
  openSheet(b => {
    b.appendChild(el('h2', null, 'Sleep timer'));
    const pills = el('div', 'pills');
    [['Off', null], ['15 min', 15], ['30 min', 30], ['45 min', 45], ['60 min', 60], ['End of chapter', 'chapter']].forEach(([n, v]) => {
      const p = el('button', 'pill', n);
      p.onclick = () => {
        clearTimeout(sleepTimer);
        sleep = v == null ? null : v === 'chapter' ? { kind: 'chapter' } : { kind: 'min', until: Date.now() + v * 60000 };
        if (sleep && sleep.kind === 'min') sleepTimer = setTimeout(() => { pause(); sleep = null; refresh(); }, v * 60000);
        closeSheet(); refresh();
      };
      pills.appendChild(p);
    });
    b.appendChild(pills);
  });
}

export async function voiceSheet() {
  const cur = await voiceSetting();
  const az = await azure();
  if ('speechSynthesis' in window && !speechSynthesis.getVoices().length) await new Promise(r => { speechSynthesis.onvoiceschanged = r; setTimeout(r, 1200); });
  openSheet(b => {
    b.appendChild(el('h2', null, 'Voice'));
    if (az) {
      b.appendChild(el('h3', null, 'Neural (your Azure key)'));
      const p = el('button', 'list-item' + (cur.engine === 'azure' ? ' on' : ''));
      p.append(el('div', null, `★ Ryan · ${az.voice || 'en-GB-RyanNeural'}`));
      p.onclick = async () => { await db.setMeta('voice', { engine: 'azure', name: '' }); closeSheet(); refresh(); if (playing) { halt(); speakFrom(); } };
      b.appendChild(p);
    }
    b.appendChild(el('h3', null, 'On this phone'));
    const vs = systemVoices().sort((x, y) => rankVoice(y) - rankVoice(x));
    if (!vs.length) b.appendChild(el('p', 'sub', 'No English voices found. On Android: Settings › Text-to-speech › Speech Services by Google › Install voice data › English (UK).'));
    const best = bestVoice(cur);
    vs.forEach(v => {
      const it = el('button', 'list-item' + (cur.engine !== 'azure' && best && v.name === best.name ? ' on' : ''));
      it.append(el('div', null, (rankVoice(v) >= 40 ? '★ ' : '') + v.name), el('span', 'small', v.lang));
      it.onclick = async () => {
        await db.setMeta('voice', { engine: 'system', name: v.name });
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance('This is how I sound reading your book.'); u.voice = v; u.lang = v.lang; u.rate = rate;
        if (!playing) speechSynthesis.speak(u);
        b.querySelectorAll('.list-item').forEach(x => x.classList.toggle('on', x === it));
        refresh(); if (playing) { halt(); speakFrom(); }
      };
      b.appendChild(it);
    });
    b.appendChild(el('p', 'small', az ? '' : 'Want Ryan on your phone? Add a free Azure Speech key in Settings › Read aloud.')).style.marginTop = '12px';
  });
}
