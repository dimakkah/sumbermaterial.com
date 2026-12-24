'use strict';
/**
 * Pembersih artikel TANPA AI (deterministik) — dipakai generate-articles.js (artikel baru) dan clean-articles.js (artikel lama).
 *
 *  1. Buang sisa penanda keluaran AI (ARTIKEL_MULAI / ARTIKEL_SELESAI) di mana pun posisinya.
 *  2. Buang bagian FAQ / "Pertanyaan ..." / tanya-jawab (heading H2-H6 berikut isinya sampai heading sejajar/lebih tinggi berikutnya).
 *  3. Artikel yang punya penanda ARTIKEL_SELESAI DI TENGAH: bagian sebelum penanda sudah artikel utuh (lengkap dengan penutup),
 *     sedangkan bagian sesudahnya adalah "lanjutan" AI yang menimbulkan penutup ganda -> lanjutan dibuang.
 */

const MARKER_LINE = /^[ \t]*ARTIKEL[_ ]?(?:MULAI|SELESAI)[ \t]*$/im;
const MARKER_RE_G = /^[ \t]*ARTIKEL[_ ]?(?:MULAI|SELESAI)[ \t]*$/gim;
const FAQ_HEAD = /\bfaq\b|tanya[\s-]?jawab|^pertanyaan\b|\b(sering|umum)\s+(ditanya|diajukan|ditanyakan|muncul|kami terima)\b/i;
const CTA_PARA = /hubungi|whatsapp|telepon|klik tombol|penawaran|jangan (ragu|tunda)|segera|konsultasi|siap membantu|pesan (sekarang|di)/i;
const HEAD_RE = /^(#{2,6})\s+(.*?)\s*#*\s*$/;

// ── Tahun usang di isi: kalimat yang menyebut tahun 2000..(tahun sekarang-1) dibuang, KECUALI kode standar (SNI 07-2019, ISO 9001:2015, ...)
const STD_BEFORE = /(SNI|ISO|ASTM|JIS|DIN|BS|EN|NI|PBI|PUBI|SKSNI)[^.!?]{0,22}$/i;
function staleYearsIn(sentence, currentYear) {
  const out = [];
  for (const m of sentence.matchAll(/(?<![\d.,-])(20\d{2})(?![\d])/g)) {
    const y = Number(m[1]);
    if (y >= currentYear) continue;
    const before = sentence.slice(0, m.index);
    if (STD_BEFORE.test(before) || /[\d]-$/.test(before) || /[:\/]$/.test(before)) continue;   // kode standar
    if (/(https?:|\]\(|\.(jpg|png|webp))/i.test(sentence.slice(Math.max(0, m.index - 40), m.index + 8))) continue;   // URL/gambar
    out.push(y);
  }
  return out;
}
function removeStaleYears(body, currentYear = new Date().getFullYear()) {
  let removed = 0; const years = new Set();
  const lines = String(body).split('\n').map(line => {
    if (/^\s*(#|\||\{\{<|<|!\[|```)/.test(line) || !/20\d{2}/.test(line)) return line;
    const prefix = (line.match(/^\s*(?:[-*]\s+|\d+[.)]\s+)?/) || [''])[0];
    const sentences = line.slice(prefix.length).split(/(?<=[.!?])\s+/);
    const keep = sentences.filter(sn => { const ys = staleYearsIn(sn, currentYear); if (ys.length) { removed++; ys.forEach(y => years.add(y)); return false; } return true; });
    if (keep.length === sentences.length) return line;
    return keep.length ? prefix + keep.join(' ') : null;
  }).filter(l => l !== null);
  return { body: lines.join('\n'), removed, years: [...years] };
}

// ── Tahun berjalan -> "tahun ini": penyebutan tahun sekarang (mis. "terbaru 2026") cepat usang, jadi diganti kata yang tidak pernah basi.
const MONTHS = 'Januari|Februari|Maret|April|Mei|Juni|Juli|Agustus|September|Oktober|November|Desember';
const MASK = /(\]\([^)]*\))|(https?:\/\/[^\s)"'<]+)|(\b(?:src|href|alt|table|class|id)="[^"]*")|(\/images\/[^\s)"']+)|(\{\{<[\s\S]*?>\}\})/g;
function neutralizeYearLine(line, year) {
  const Y = String(year);
  if (!line.includes(Y)) return { text: line, count: 0 };
  const heading = /^\s*#{1,6}\s/.test(line) || /<(caption|th)\b/i.test(line);   // judul bagian/tabel: huruf kapital tiap kata
  const holes = []; const masked = line.replace(MASK, (m) => { holes.push(m); return `\u0000${holes.length - 1}\u0000`; });
  let count = 0;
  const ini = (title) => (title ? 'Tahun Ini' : 'tahun ini');
  let t = masked
    .replace(new RegExp(`\\b(Tahun|tahun)\\s+${Y}(?:\\s+(?:ini|Ini))?(?![\\d])`, 'g'), (m, w) => { count++; return w === 'Tahun' ? 'Tahun Ini' : 'tahun ini'; })
    .replace(new RegExp(`\\b(${MONTHS})\\s+${Y}(?![\\d]|[-./,]\\d)`, 'g'), (m, mo) => { count++; return `${mo} ${ini(heading)}`; })
    .replace(new RegExp(`(?<![\\d.,/-])${Y}(?![\\d]|[-./,]\\d)(?:\\s+(?:ini|Ini)\\b)?`, 'g'), () => { count++; return ini(heading); });
  t = t.replace(/\u0000(\d+)\u0000/g, (m, i) => holes[Number(i)]);
  return { text: t, count };
}
function neutralizeCurrentYear(text, year = new Date().getFullYear()) {
  let count = 0; let fence = false;
  const out = String(text).split('\n').map(line => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return line;
    const r = neutralizeYearLine(line, year); count += r.count; return r.text;
  }).join('\n');
  return { text: out, count };
}

// ── Header AI yang bocor ke isi: "JUDUL:/DESCRIPTION:/TAGS:/CATEGORIES:" (AI kadang melewatkan ARTIKEL_MULAI atau menaruh header di akhir)
const META_LINE = /^(JUDUL|DESCRIPTION|TAGS|CATEGORIES)\s*:\s*(.*)$/;
const YEAR_TAG = /(?<!\d)(19|20)\d{2}(?!\d)/;
function extractMeta(body) {
  const out = []; const meta = {}; let removed = 0;
  for (const line of String(body).split('\n')) {
    const m = line.trim().match(META_LINE);
    if (!m) { out.push(line); continue; }
    removed++;
    if (m[1] === 'DESCRIPTION' && m[2].trim()) meta.description = m[2].trim();
    if (m[1] === 'TAGS' && m[2].trim()) meta.tags = m[2].split(',').map(x => x.trim()).filter(x => x && !YEAR_TAG.test(x));
  }
  return { body: out.join('\n'), meta, removed };
}
/** Deskripsi cadangan (<=155 karakter) dari kalimat pembuka artikel — dipakai bila AI tidak menulis DESCRIPTION. */
function fallbackDescription(body) {
  const line = String(body).split('\n').find(l => l.trim() && !/^(#|\{\{<|!\[|<|[-*]\s|\|)/.test(l.trim())) || '';
  let t = line.replace(/^\*\*[^*]+\*\*\s*[-–—]\s*(?:Mitra(?: Sumber Material)?(?: yang \w+)?\s*,\s*)?/i, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  t = t.charAt(0).toUpperCase() + t.slice(1);
  let out = '';
  for (const sn of t.split(/(?<=[.!?])\s+/)) { if ((out + ' ' + sn).trim().length > 155) break; out = (out + ' ' + sn).trim(); }
  if (!out) out = t.slice(0, 152).replace(/\s+\S*$/, '').replace(/[,;:]$/, '') + '…';
  return out;
}

// ── Pembuka rusak: AI membuka isi dengan heading ("## ..."), lalu script menempelkannya ke kalimat pembuka:
//    "**Judul** - Mitra, ## Judul Bagian"  -> kalimat pembuka dibangun ulang dari paragraf pertama sesudahnya; heading yang menempel dibuang.
function fixGluedOpening(body) {
  const lines = String(body).split('\n');
  const i = lines.findIndex(l => l.trim());
  if (i < 0) return { body, fixed: false };
  const m = lines[i].match(/^(\*\*[^*\n]+\*\*\s*[-–—]\s*)([^#\n]*?)\s*,?\s*(?:#{2,6}\s+\S.*|[jJ][uU][dD][uU][lL]\s*:.*)$/);
  if (!m) return { body, fixed: false };
  const greet = m[2].replace(/[\s,]+$/, '').trim() || 'Mitra';
  let j = i + 1;
  while (j < lines.length && (!lines[j].trim() || /^(\{\{<|!\[|<)/.test(lines[j].trim()))) j++;       // lewati toc/gambar
  if (j >= lines.length || /^(#{1,6}\s|[-*]\s|\d+[.)]\s|\||\[)/.test(lines[j].trim())) return { body, fixed: false };
  let p = lines[j].trim().replace(/^(?:Halo\s+|Hai\s+|Selamat datang,?\s+)?Mitra(?: Sumber Material)?(?: yang \w+)?\s*[,!.]\s*/i, '');
  if (/^[A-Z][a-z]/.test(p)) p = p[0].toLowerCase() + p.slice(1);
  lines[i] = `${m[1]}${greet}, ${p}`;
  lines.splice(j, 1);
  return { body: lines.join('\n').replace(/(\n[ \t]*){3,}/g, '\n\n'), fixed: true };
}

const hasMarker = (s) => MARKER_LINE.test(String(s || ''));
const headText = (h) => String(h || '').replace(/\*\*|__|[`*_]/g, '').replace(/^\d+[.)]\s*/, '').trim();

function tidy(body) {
  return String(body).replace(/(\n[ \t]*){3,}/g, '\n\n').replace(/\s+$/, '') + '\n';
}
function stripMarkers(body) { return tidy(String(body).replace(MARKER_RE_G, '')); }

/** Buang semua blok heading yang cocok FAQ. Mengembalikan {body, removed(jumlah blok)}. */
function removeFaq(body) {
  const lines = String(body).split('\n');
  const out = []; let removed = 0, skipLevel = 0, fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : line.match(HEAD_RE);
    if (m) {
      const level = m[1].length;
      if (skipLevel && level <= skipLevel) skipLevel = 0;
      if (!skipLevel && FAQ_HEAD.test(headText(m[2]))) { skipLevel = level; removed++; continue; }
    }
    if (!skipLevel) out.push(line);
  }
  return { body: out.join('\n'), removed };
}

const CLOSING_HEAD = /^(cara (mudah )?(memesan|pesan|order|belanja)|kenapa (memesan|pesan|memilih|belanja|order|harus)|mengapa (memesan|pesan|memilih|belanja|harus)|pesan (sekarang|di)|penutup|kesimpulan|hubungi|kontak|akhir kata|kata penutup|ringkasan|langkah (selanjutnya|berikutnya)|siap (memesan|order)|tunggu apa lagi)/i;
const words = (s) => (String(s).replace(/\{\{<[\s\S]*?>\}\}/g, ' ').match(/\S+/g) || []).length;

function parseHeads(lines) {
  const H = []; let fence = false;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (fence) return;
    const m = l.match(HEAD_RE);
    if (m) H.push({ i, level: m[1].length, text: headText(m[2]) });
  });
  return H;
}

/** Bagian tambahan (extras) yang boleh dipertahankan: tanpa blok H2 penutup/promo, tanpa paragraf terakhir yang terpotong. */
function filterExtras(text) {
  const lines = String(text).split('\n');
  const H = parseHeads(lines).filter(h => h.level === 2);
  let out = [];
  if (!H.length) return { text: '', words: 0 };
  for (let k = 0; k < H.length; k++) {
    const blk = lines.slice(H[k].i, k + 1 < H.length ? H[k + 1].i : lines.length).join('\n');
    if (!CLOSING_HEAD.test(H[k].text)) out.push(blk.trim());
  }
  let paras = out.join('\n\n').split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const unfinished = (p) => !/^(#|\{\{<|[-*]\s|\d+[.)]\s|\|)/.test(p) && !/[.!?:;)"'”’*]$/.test(p);
  while (paras.length && (unfinished(paras[paras.length - 1]) || /^#{2,6}\s/.test(paras[paras.length - 1]))) paras.pop();   // terpotong / heading tanpa isi
  const t = paras.join('\n\n');
  return { text: t, words: words(t.replace(/^#{2,6}\s.*$/gm, '')) };
}

const promote = (block, firstLevel) => {
  const delta = Math.min(0, 2 - firstLevel);
  if (!delta) return block;
  return block.split('\n').map(l => { const m = l.match(/^(#{2,6})(\s.*)$/); return m ? '#'.repeat(Math.max(2, m[1].length + delta)) + m[2] : l; }).join('\n');
};

/**
 * Artikel yang "diperpanjang" AI (ada FAQ/penanda): bagian tambahan jatuh SETELAH penutup -> penutup ganda / penutup di tengah.
 * Perbaikan: pindahkan blok penutup ke ujung (setelah bagian tambahan yang sah). Tidak ketemu penutup yang jelas -> tidak diubah.
 */
function relocateClosing(body) {
  const lines = String(body).split('\n');
  const H = parseHeads(lines);
  const isCl = H.map((h, k) => k > 0 && CLOSING_HEAD.test(h.text));
  let runEnd = -1;
  for (let k = H.length - 1; k >= 0; k--) if (isCl[k]) { runEnd = k; break; }
  if (runEnd >= 0) {
    if (runEnd === H.length - 1) return { body, moved: false, extrasWords: 0 };           // penutup sudah di ujung
    let runStart = runEnd; while (runStart - 1 >= 1 && isCl[runStart - 1]) runStart--;
    const cutAt = H[runStart].i, endLine = H[runEnd + 1].i;
    const closing = promote(lines.slice(cutAt, endLine).join('\n').trim(), H[runStart].level);
    const ex = filterExtras(lines.slice(endLine).join('\n'));
    const head = lines.slice(0, cutAt).join('\n').trim();
    if (ex.words < 40) return { body: head + '\n\n' + closing + '\n', moved: true, extrasWords: 0, droppedExtras: true };
    return { body: head + '\n\n' + ex.text + '\n\n' + closing + '\n', moved: true, extrasWords: ex.words };
  }
  // tanpa heading penutup: pakai paragraf ajakan (CTA) terakhir yang masih diikuti heading H2
  const P = String(body).split(/\n{2,}/);
  const isHead = (p) => /^#{2,6}\s/.test(p.trim());
  const isCta = (p) => !isHead(p) && !/^\s*(\{\{<|[-*]\s|\|)/.test(p) && p.length > 60 && CTA_PARA.test(p);
  let L = -1; for (let k = P.length - 1; k >= 0; k--) if (isCta(P[k])) { L = k; break; }
  if (L < 1 || !P.slice(L + 1).some(p => /^##\s/.test(p.trim()))) return { body, moved: false, extrasWords: 0 };
  let a = L; while (a - 1 >= 1 && L - (a - 1) < 2 && isCta(P[a - 1])) a--;
  const ex = filterExtras(P.slice(L + 1).join('\n\n'));
  const head = P.slice(0, a).join('\n\n').trim(), closing = P.slice(a, L + 1).join('\n\n').trim();
  if (ex.words < 40) return { body: head + '\n\n' + closing + '\n', moved: true, extrasWords: 0, droppedExtras: true };
  return { body: head + '\n\n' + ex.text + '\n\n' + closing + '\n', moved: true, extrasWords: ex.words };
}

/** Apakah artikel berakhir dengan penutup/ajakan (paragraf CTA atau shortcode)? */
function endsWithClosing(body) {
  const paras = String(body).split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const lastHead = [...String(body).matchAll(/^#{2,6}\s+(.+)$/gm)].pop();
  if (lastHead && CLOSING_HEAD.test(headText(lastHead[1]))) return true;
  const last = paras.slice(-2);
  return last.some(p => !/^#/.test(p) && (CTA_PARA.test(p) || /^\{\{</.test(p)));
}

/** Bersihkan badan artikel (tanpa front matter). */
function cleanBody(body) {
  const orig = String(body).replace(/\r\n/g, '\n');
  const info = { marker: hasMarker(orig), faq: 0, moved: false, extrasWords: 0, droppedExtras: false };
  let b = orig.replace(/^(#{2,6})[ \t]+#{2,6}[ \t]+/gm, '$1 ');
  const em = extractMeta(b); b = em.body; info.meta = em.meta; info.metaRemoved = em.removed;
  const go = fixGluedOpening(b); b = go.body; info.openingFixed = go.fixed;                       // "### ### Judul" -> "### Judul"
  const f = removeFaq(b); b = f.body; info.faq = f.removed;
  b = stripMarkers(b);
  const ny = neutralizeCurrentYear(b); b = ny.text; info.yearNeutralized = ny.count;
  const sy = removeStaleYears(b); b = sy.body; info.staleYears = sy.years; info.staleRemoved = sy.removed;
  if (info.marker || info.faq) {                                                     // hanya artikel yang pernah "diperpanjang" AI
    const r = relocateClosing(b);
    b = r.body; info.moved = r.moved; info.extrasWords = r.extrasWords; info.droppedExtras = !!r.droppedExtras;
  }
  b = tidy(b);
  info.changed = b.trim() !== orig.trim();
  info.closing = endsWithClosing(b);
  return { body: b, info };
}

/** Bersihkan seluruh file .md (front matter dipertahankan; description/tags kosong diisi dari header yang bocor). */
function cleanFile(raw) {
  const m = String(raw).match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/);
  let head = m ? m[1] : '';
  const body = m ? m[2] : String(raw);
  const r = cleanBody(body);
  if (head) {
    const q = (x) => String(x).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    if (/^description:\s*""\s*$/m.test(head)) {
      const d = (r.info.meta && r.info.meta.description) || fallbackDescription(r.body);
      if (d) { head = head.replace(/^description:\s*""\s*$/m, `description: "${q(d)}"`); r.info.descFilled = true; }
    }
    const tl = head.match(/^tags:\s*\[(.*)\]\s*$/m);
    if (tl && r.info.meta && r.info.meta.tags && r.info.meta.tags.length && (tl[1].match(/"/g) || []).length <= 2) {
      head = head.replace(/^tags:.*$/m, `tags: [${r.info.meta.tags.map(t => `"${q(t)}"`).join(', ')}]`); r.info.tagsFilled = true;
    }
    const cur = new Date().getFullYear();
    head = head.replace(/^(description:\s*)(".*")\s*$/m, (mm, k, v) => { const n = neutralizeYearLine(v, cur); if (n.count) { r.info.yearNeutralized = (r.info.yearNeutralized || 0) + n.count; r.info.fmYear = true; return k + n.text; } return mm; });
    head = head.replace(/^tags:\s*\[(.*)\]\s*$/m, (mm, inner) => {
      const tags = [...inner.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(x => x[1]);
      if (!tags.some(t => YEAR_TAG.test(t))) return mm;
      const seen = new Set(); const fixed = [];
      for (const t of tags) { const c = t.replace(/\s*(?<!\d)(?:19|20)\d{2}(?!\d)\s*/g, ' ').replace(/\s+/g, ' ').trim(); if (c && !seen.has(c.toLowerCase())) { seen.add(c.toLowerCase()); fixed.push(c); } }
      r.info.fmYear = true; return `tags: [${fixed.map(t => `"${t}"`).join(', ')}]`;
    });
    if (r.info.fmYear) r.info.changed = true;
    if (r.info.descFilled || r.info.tagsFilled || r.info.metaRemoved) r.info.changed = true;
  }
  return { text: head + (head && !/^\s*\n/.test(r.body) ? '\n' : '') + r.body.replace(/^\n+/, head ? '\n' : ''), info: r.info };
}

module.exports = { neutralizeCurrentYear, neutralizeYearLine, extractMeta, fallbackDescription, fixGluedOpening, removeStaleYears, staleYearsIn, cleanBody, cleanFile, removeFaq, relocateClosing, stripMarkers, hasMarker, endsWithClosing, FAQ_HEAD, CLOSING_HEAD, MARKER_LINE };
