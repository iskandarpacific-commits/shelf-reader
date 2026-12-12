// Turns a highlight into a shareable image card (house style), then opens the phone's share sheet.
export async function shareQuote(text, book, colour) {
  const W = 1080, H = 1350;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#1a1412'); g.addColorStop(1, '#0f0d0c');
  x.fillStyle = g; x.fillRect(0, 0, W, H);
  const rg = x.createRadialGradient(W * 0.72, 0, 0, W * 0.72, 0, W * 0.9);
  rg.addColorStop(0, colour || '#3b1f1a'); rg.addColorStop(1, 'rgba(0,0,0,0)');
  x.globalAlpha = 0.55; x.fillStyle = rg; x.fillRect(0, 0, W, H); x.globalAlpha = 1;
  const q = text.length > 420 ? text.slice(0, 417).trim() + '…' : text;
  const size = q.length < 90 ? 64 : q.length < 180 ? 54 : q.length < 300 ? 46 : 40;
  try { await document.fonts.load(`italic ${size}px Literata`); } catch (e) { /* fall back to Georgia */ }
  x.font = `italic ${size}px Literata, Georgia, serif`;
  x.fillStyle = '#f4ead8';
  const lines = wrap(x, `“${q}”`, W - 220);
  const lh = size * 1.38;
  let y = (H - lines.length * lh) / 2 - 40;
  x.fillStyle = '#d8b77a'; x.fillRect(110, y - size, 2, lines.length * lh + size * 0.4);
  x.fillStyle = '#f4ead8';
  lines.forEach(l => { x.fillText(l, 140, y); y += lh; });
  x.font = '600 26px system-ui, sans-serif';
  x.fillStyle = '#b49a72';
  const attr = (book.title + (book.author ? '  ·  ' + book.author : '')).toUpperCase();
  spaced(x, attr.length > 60 ? attr.slice(0, 58) + '…' : attr, 140, y + 50, 3);
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  const file = new File([blob], 'quote.png', { type: 'image/png' });
  const plain = `“${text}” (${book.title}${book.author ? ', ' + book.author : ''})`;
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], text: plain }); return; }
    if (navigator.share) { await navigator.share({ text: plain }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'quote.png'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function wrap(x, text, max) {
  const words = text.split(/\s+/); const lines = []; let line = '';
  for (const w of words) {
    const t = line ? line + ' ' + w : w;
    if (x.measureText(t).width > max && line) { lines.push(line); line = w; } else line = t;
  }
  if (line) lines.push(line);
  return lines;
}
function spaced(x, s, px, py, sp) { let cx = px; for (const ch of s) { x.fillText(ch, cx, py); cx += x.measureText(ch).width + sp; } }
