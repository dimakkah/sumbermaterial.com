#!/usr/bin/env node
/**
 * tools/audit-depth.js — AUDIT KEDALAMAN ARTIKEL (hanya membaca; tanpa AI, tanpa secret, tidak mengubah artikel)
 *
 * Menilai apakah artikel di content/ benar-benar bernilai ("premium") atau dangkal/templat, lalu menyebut APA yang kurang.
 * Data acuan toko (harga, wilayah layanan, pembayaran, kebijakan, jam layanan) dibaca dari hugo.toml / config.toml,
 * sehingga klaim artikel yang tidak cocok dengan data resmi toko ikut dilaporkan.
 *
 * Skor 0-100 (diagnostik internal, BUKAN skor Google):
 *   10  Jawaban awal        kata inti keyword muncul di paragraf pembuka; pertanyaan "berapa" dijawab dengan angka
 *   25  Isi unik            jumlah kata yang bukan boilerplate (kalimat yang juga ada di banyak artikel lain tidak dihitung)
 *   15  Struktur & per bab  jumlah sub judul H2 dan rata-rata kata unik per bagian (bagian tipis terdeteksi)
 *   15  Spesifik            angka + satuan (mm, kg, m3, sak, ...) per 1000 kata dan ragam angka yang berbeda
 *   10  Alat bantu          tabel, daftar, contoh/rumus perhitungan
 *   15  Keaslian            porsi kalimat boilerplate (makin banyak makin rendah)
 *   10  Data acuan          terhubung ke hugo.toml (tabel harga / harga cocok) dan klaim tidak melenceng dari data toko
 *
 *   node tools/audit-depth.js                       -> audit content/blog, ringkasan + 15 artikel terlemah
 *   node tools/audit-depth.js --dir=content         -> semua folder (lebih lama)
 *   node tools/audit-depth.js --show=40             -> tampilkan 40 artikel terlemah
 *   node tools/audit-depth.js --min-score=70        -> batas "perlu diperdalam" (default 70)
 *   node tools/audit-depth.js --explain=agen-pasir-terdekat   -> rincian satu artikel (nama file tanpa .md)
 *   node tools/audit-depth.js --out=reports/audit-depth.json  -> lokasi laporan (juga .md di sebelahnya)
 *   node tools/audit-depth.js --fail-below=60       -> exit 1 bila rata-rata skor di bawah angka itu (untuk CI)
 *
 * Variabel lingkungan: AUDIT_TARGET_UNIQUE (kata unik yang dianggap cukup, default 900).
 */
const fs = require('fs');
const path = require('path');
const { loadSiteReference } = require('./lib/site-reference.js');
const AC = require('./lib/article-clean.js');   // aturan FAQ/penanda/penutup yang sama dengan clean-articles.js

const ARGS = process.argv.slice(2);
const arg = (n, d) => { const a = ARGS.find(x => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const ROOT = path.join(__dirname, '..');
const DIR = path.resolve(ROOT, arg('dir', 'content/blog'));
const SHOW = Number(arg('show', 15));
const MIN_SCORE = Number(arg('min-score', 70));
const EXPLAIN = arg('explain', '');
const OUT = path.resolve(ROOT, arg('out', 'reports/audit-depth.json'));
const FAIL_BELOW = arg('fail-below', '') === '' ? null : Number(arg('fail-below'));
const TARGET_UNIQUE = Number(process.env.AUDIT_TARGET_UNIQUE) || 900;
const SHINGLE = 5;          // kalimat dianggap boilerplate bila >= 60% shingle 5-katanya ada di >= BOILER_DF artikel lain
const BOILER_DF = 3;

const REF = loadSiteReference(ROOT);

// ─── util teks ─────────────────────────────────────────────────────────────────
const WORD = /[\p{L}\p{N}]+/gu;
const toks = (s) => (String(s).toLowerCase().match(WORD) || []);
const wc = (s) => toks(s).length;

function splitFm(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  return m ? { fm: m[1], body: m[2] } : { fm: '', body: raw };
}
const fmField = (fm, k) => { const m = fm.match(new RegExp(`^${k}:\\s*"?(.*?)"?\\s*$`, 'm')); return m ? m[1] : ''; };

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.md') && e.name !== '_index.md') out.push(p);
  }
  return out;
}

/** Pecah artikel jadi: bagian-bagian (heading + kalimat), memakai teks bersih (tanpa shortcode/HTML/gambar/sintaks link). */
function parseArticle(body) {
  const hasTableShortcode = /\{\{<\s*table-tables/.test(body);
  const hasHtmlTable = /<table[\s>]/i.test(body);
  const hasMdTable = /^\s*\|.+\|\s*$/m.test(body) && /^\s*\|?\s*:?-{2,}/m.test(body);
  const clean = body
    .replace(/\{\{<[\s\S]*?>\}\}/g, ' ')
    .replace(/<table[\s\S]*?<\/table>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|.*\|\s*$/gm, ' ');
  const lines = clean.split(/\r?\n/);
  const sections = [];            // { level, heading, text }
  let cur = { level: 0, heading: '', lines: [] };
  for (const ln of lines) {
    const h = ln.match(/^(#{1,6})\s+(.*\S)\s*$/);
    if (h) { sections.push(cur); cur = { level: h[1].length, heading: h[2].replace(/\*+/g, '').trim(), lines: [] }; }
    else cur.lines.push(ln);
  }
  sections.push(cur);
  for (const s of sections) {
    s.text = s.lines.join('\n').replace(/\*\*|__|^\s*[-*+]\s+|^\s*\d+\.\s+/gm, ' ').replace(/[ \t]+/g, ' ');
    s.sentences = s.text.split(/(?<=[.!?])\s+|\n+/).map(x => x.trim()).filter(x => toks(x).length >= 3);
    delete s.lines;
  }
  const listLines = (clean.match(/^\s*([-*+]|\d+\.)\s+\S/gm) || []).length;
  return { sections, hasTable: hasTableShortcode || hasHtmlTable || hasMdTable, hasTableShortcode, listLines, clean };
}

// ─── indeks boilerplate lintas artikel ─────────────────────────────────────────
function h32(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function shinglesOf(sentence) {
  const t = toks(sentence), out = [];
  if (t.length < SHINGLE) return out;
  for (let i = 0; i + SHINGLE <= t.length; i++) out.push(h32(t.slice(i, i + SHINGLE).join(' ')));
  return out;
}

// ─── data acuan: pemetaan topik, harga, klaim ──────────────────────────────────
const norm = (s) => toks(s).join(' ');
function matchProducts(keyword, title) {
  if (!REF) return [];
  const hay = ` ${norm(keyword)} ${norm(title)} `;
  const hits = [];
  for (const p of REF.products) for (const it of p.items) {
    for (const a of it.aliases) {
      const n = norm(a);
      if (n.length >= 4 && hay.includes(` ${n} `)) { hits.push({ category: p.name, item: it }); break; }
    }
  }
  if (hits.length) return hits;
  // fallback: nama kategori muncul di keyword (mis. "harga pasir", "besi beton")
  for (const p of REF.products) {
    const n = norm(p.name);
    if (n.length >= 4 && hay.includes(` ${n} `)) hits.push({ category: p.name, item: null });
  }
  return hits;
}

const OUTSIDE_AREAS = ['surabaya', 'semarang', 'yogyakarta', 'jogja', 'malang', 'medan', 'makassar', 'palembang', 'bali', 'denpasar', 'solo', 'surakarta', 'cirebon', 'tasikmalaya', 'lampung', 'batam', 'pekanbaru', 'balikpapan', 'banjarmasin', 'manado', 'padang', 'pontianak', 'samarinda'];
const rpIn = (s) => [...s.matchAll(/Rp\.?\s?(\d{1,3}(?:\.\d{3})+|\d{4,})/gi)].map(m => ({ num: Number(m[1].replace(/\./g, '')), idx: m.index }));

function checkClaims(clean, keyword, title, matches) {
  const issues = [];
  const kt = ` ${norm(keyword)} ${norm(title)} `;
  const sentences = clean.split(/(?<=[.!?])\s+|\n+/);

  // 1. harga di teks vs harga di hugo.toml (hanya angka Rp yang dekat nama item dan wajar: 0.3x-3x harga acuan; menghindari ongkir, dst.)
  for (const m of matches.filter(x => x.item && x.item.priceNum)) {
    for (const s of sentences) {
      const low = s.toLowerCase();
      const alias = m.item.aliases.find(a => low.includes(a.toLowerCase()));
      if (!alias) continue;
      const pos = low.indexOf(alias.toLowerCase());
      for (const r of rpIn(s)) {
        if (Math.abs(r.idx - pos) > 90) continue;
        const near = s.slice(Math.max(0, r.idx - 40), r.idx + 60).toLowerCase();
        if (/\b(truk|colt|rit|ritase|dump|ton|per sak|\/sak|ongkir|ongkos|biaya kirim)\b/.test(near) && !/truk|colt|sak/i.test(m.item.unit)) continue;   // satuan/biaya lain, bukan harga satuan di data toko
        const ratio = r.num / m.item.priceNum;
        if (ratio < 0.3 || ratio > 3) continue;
        if (r.num !== m.item.priceNum) issues.push({ sev: 'high', id: 'harga-beda', msg: `Harga "${alias}" di teks Rp ${r.num.toLocaleString('id-ID')} tidak sama dengan ${REF.file} (${m.item.price})`, hint: `Ganti dengan tabel harga dari ${REF.file} (shortcode table-tables) atau hapus angka harga dari teks.` });
      }
    }
  }
  // 2. garansi / retur / pembayaran / jam layanan / wilayah di luar data toko
  const text = clean;
  const g = text.match(/garansi[^.\n]{0,60}?(\d+\s*(?:hari|bulan|tahun)|seumur hidup)|uang kembali|money back/i);
  if (g) issues.push({ sev: 'high', id: 'garansi', msg: `Klaim garansi/jaminan yang tidak ada di ${REF ? REF.file : 'data toko'}: "${g[0].slice(0, 70)}"`, hint: 'Hapus atau ganti dengan kebijakan pengembalian resmi (return_policies di hugo.toml).' });
  const rt = text.match(/(retur|pengembalian|dikembalikan)[^.\n]{0,80}?(\d+)\s*(hari|jam)/i);
  if (rt && !(Number(rt[2]) === 1 && /hari/i.test(rt[3]))) issues.push({ sev: 'high', id: 'retur', msg: `Jangka waktu retur berbeda dari data toko: "${rt[0].slice(0, 80)}"`, hint: 'Samakan dengan return_policies di hugo.toml (1 hari bila tidak sesuai spesifikasi).' });
  const pay = text.match(/kartu kredit|cicilan|paylater|kredit tanpa|e-?wallet|\bgopay\b|\bovo\b|\bqris\b|dp\s*(?!50\b)\d{2}\s*%/i);
  if (pay) issues.push({ sev: 'medium', id: 'pembayaran', msg: `Metode pembayaran tidak ada di data toko: "${pay[0]}"`, hint: 'Pakai payment_methods dari hugo.toml saja.' });
  const hr = text.match(/(\d{1,2})[.:](\d{2})\s*(?:-|–|sampai|s\/d|hingga)\s*(\d{1,2})[.:](\d{2})/);
  if (hr && !/8[.:]00\s*(?:-|–|sampai|s\/d|hingga)\s*17[.:]00|08[.:]00\s*(?:-|–|sampai|s\/d|hingga)\s*17[.:]00/.test(hr[0])) issues.push({ sev: 'medium', id: 'jam', msg: `Jam layanan "${hr[0]}" berbeda dari opening_hours (${REF ? REF.openingHours : '-'})`, hint: 'Samakan dengan opening_hours di hugo.toml.' });
  if (/24\s*jam/i.test(text) && /(layanan|buka|siap|melayani|pemesanan)[^.\n]{0,40}24\s*jam|24\s*jam[^.\n]{0,40}(layanan|buka|siap|melayani)/i.test(text)) issues.push({ sev: 'medium', id: 'jam24', msg: 'Klaim layanan/buka 24 jam, padahal jam layanan di data toko terbatas', hint: 'Hapus atau samakan dengan opening_hours.' });
  for (const city of OUTSIDE_AREAS) {
    if (kt.includes(` ${city} `)) continue;                                  // keyword memang tentang kota itu
    const re = new RegExp(`(melayani|kirim|pengiriman|layanan|jangkauan)[^.\\n]{0,80}\\b${city}\\b|\\b${city}\\b[^.\\n]{0,40}(kami layani|kami kirim)`, 'i');
    if (re.test(text) && REF && !REF.areaServed.some(a => a.toLowerCase() === city)) { issues.push({ sev: 'medium', id: 'wilayah', msg: `Menyebut layanan/pengiriman ke "${city}", yang tidak ada di area_served`, hint: 'Samakan dengan area_served di hugo.toml.' }); break; }
  }
  return issues;
}

// ─── penilaian satu artikel ────────────────────────────────────────────────────
const STOP = new Set(['yang', 'di', 'ke', 'dari', 'untuk', 'dan', 'atau', 'per', 'dengan', 'apa', 'berapa', 'cara', 'itu', 'ini', 'pada', 'adalah', 'ada', 'mana']);
const UNIT_RE = /\b\d+(?:[.,]\d+)?\s?(?:mm|cm|m2|m²|m3|m³|kg|ton|meter|mtr|sak|batang|lembar|buah|kubik|liter|mpa|kpa|psi|inch|inci|cm2|%|hari|jam|kali)\b/gi;

function auditOne(file, raw, art, boilerFlags) {
  const { fm, body } = splitFm(raw);
  const title = fmField(fm, 'title'), keyword = fmField(fm, 'keywords') || title;
  const parsed = art;
  const secs = parsed.sections;
  const findings = [], hints = [];
  const add = (sev, id, msg, hint) => { findings.push({ sev, id, msg }); if (hint) hints.push(hint); };

  // kata per kalimat, tandai boilerplate
  let total = 0, boiler = 0;
  const secStats = secs.map((s, si) => {
    let words = 0, bw = 0;
    s.sentences.forEach((sent, k) => { const w = wc(sent); words += w; if (boilerFlags[si][k]) bw += w; });
    total += words; boiler += bw;
    return { heading: s.heading, level: s.level, words, unique: words - bw };
  });
  const uniqueTotal = total - boiler;
  const bRatio = total ? boiler / total : 0;
  const bodySecs = secStats.filter(s => s.level >= 2);
  const dims = {};

  // 1. Jawaban awal (10)
  const intro = (secs[0].text.replace(/^\s*[^\n]*?\s-\s+/, '') + ' ' + (secs[1] && secs[1].level >= 2 ? secs[1].text : ''));   // kalimat pembuka tebal (= judul) dibuang agar tidak otomatis lolos
  const introToks = new Set(toks(intro).slice(0, 170));
  const core = toks(keyword).filter(t => !STOP.has(t) && !/^\d{4}$/.test(t));
  const cov = core.length ? core.filter(t => introToks.has(t)).length / core.length : 1;
  let a1 = 10 * Math.min(1, cov / 0.8);
  if (/\bberapa\b/i.test(keyword) && !/\d/.test(toks(intro).slice(0, 200).join(' '))) { a1 = Math.max(0, a1 - 4); add('medium', 'jawaban-belum-langsung', 'Keyword berupa pertanyaan "berapa", tetapi paragraf awal belum memuat angka/jawaban.', 'Jawab langsung di 2-3 kalimat pertama (angka atau rumus singkat), lalu jelaskan.'); }
  if (cov < 0.6) add('medium', 'intro-melenceng', `Paragraf pembuka hanya memuat ${Math.round(cov * 100)}% kata inti keyword.`, 'Tulis ulang pembuka agar langsung membahas keyword.');
  dims.jawaban_awal = [round(a1), 10];

  // 2. Isi unik (20)
  const a2 = 25 * Math.min(1, uniqueTotal / TARGET_UNIQUE);
  if (uniqueTotal < TARGET_UNIQUE * 0.6) add('high', 'isi-unik-sedikit', `Hanya ${uniqueTotal} kata unik (dari ${total} kata; acuan ${TARGET_UNIQUE}).`, `Tambahkan isi berbobot (bukan promosi) sekitar ${Math.max(0, TARGET_UNIQUE - uniqueTotal)} kata: penjelasan, contoh, pertimbangan memilih.`);
  else if (uniqueTotal < TARGET_UNIQUE) add('low', 'isi-unik-kurang', `${uniqueTotal} kata unik, sedikit di bawah acuan ${TARGET_UNIQUE}.`);
  dims.isi_unik = [round(a2), 25];

  // 3. Struktur & per bab (15)
  const h2 = secs.filter(s => s.level === 2).length;
  const content = bodySecs.filter(s => s.words > 0);
  const avgUnique = content.length ? content.reduce((a, s) => a + s.unique, 0) / content.length : 0;
  const thin = content.filter(s => s.unique < 60);
  const a3 = 6 * Math.min(1, h2 / 5) + 9 * Math.min(1, avgUnique / 120);
  if (h2 < 4) add('medium', 'sedikit-subjudul', `Hanya ${h2} sub judul H2 (disarankan minimal 4-5 bagian bermakna).`, 'Tambahkan bagian yang menjawab sub-pertanyaan pembaca (jenis, ukuran, cara memilih, kesalahan umum, perhitungan).');
  if (thin.length >= 2) add('medium', 'bagian-tipis', `${thin.length} bagian tipis (<60 kata unik): ${thin.slice(0, 3).map(s => `"${s.heading.slice(0, 40)}" ${s.unique}k`).join(', ')}.`, `Perdalam atau gabungkan bagian tipis: ${thin.slice(0, 3).map(s => `"${s.heading.slice(0, 40)}"`).join(', ')}.`);
  dims.struktur = [round(a3), 15];

  // 4. Spesifik (15)
  const unitHits = (parsed.clean.match(UNIT_RE) || []).map(x => x.toLowerCase().replace(/\s+/g, ''));
  const rate = total ? unitHits.length / total * 1000 : 0;
  const distinct = new Set(unitHits).size;
  const a4 = 9 * Math.min(1, rate / 8) + 6 * Math.min(1, distinct / 6);
  if (distinct < 3) add('medium', 'kurang-spesifik', `Hanya ${distinct} ukuran/angka bersatuan berbeda (${unitHits.length} total).`, 'Tambahkan ukuran, berat, kebutuhan per m2/m3, dimensi standar, dan satuan yang konkret (dari data resmi/spesifikasi).');
  dims.spesifik = [round(a4), 15];

  // 5. Alat bantu (10)
  const calc = (parsed.clean.match(/\b(contoh( perhitungan| kasus| hitungan)?|misalnya|rumus|simulasi)\b/gi) || []).length;
  const calcNum = /(\d+(?:[.,]\d+)?\s?[x×*]\s?\d+)|(=\s?\d)/.test(parsed.clean);
  let a5 = (parsed.hasTable ? 4 : 0) + (parsed.listLines >= 4 ? 2 : parsed.listLines >= 2 ? 1 : 0) + ((calc >= 2 && calcNum) ? 4 : (calc >= 1 || calcNum) ? 2 : 0);
  if (!parsed.hasTable) add('medium', 'tanpa-tabel', 'Tidak ada tabel (perbandingan/ukuran/harga).', 'Tambahkan satu tabel: perbandingan jenis atau tabel harga dari data toko.');
  if (!calc && !calcNum) add('low', 'tanpa-contoh-hitungan', 'Tidak ada contoh perhitungan atau rumus.', 'Tambahkan satu contoh hitung kebutuhan material untuk ukuran proyek umum.');
  dims.alat_bantu = [round(Math.min(10, a5)), 10];

  // 6. Keaslian (15)
  const a7 = 15 * (1 - Math.min(1, bRatio / 0.5));
  if (bRatio >= 0.35) add(bRatio >= 0.5 ? 'high' : 'medium', 'boilerplate', `${Math.round(bRatio * 100)}% isi adalah kalimat yang juga ada di banyak artikel lain (promosi/penutup seragam).`, 'Ringkas bagian promosi seragam; ganti dengan isi yang khusus untuk topik artikel ini.');
  dims.keaslian = [round(a7), 15];

  // 7. Data acuan (10)
  const matches = matchProducts(keyword, title);
  const priceIntent = /\b(harga|biaya|tarif|upah)\b/i.test(keyword);
  let a8a = 5;
  if (REF && matches.length) {
    const usesRef = parsed.hasTableShortcode || matches.some(m => m.item && m.item.aliases.some(a => parsed.clean.toLowerCase().includes(a.toLowerCase())));
    if (!usesRef) { a8a = 0; add('medium', 'tanpa-data-acuan', `Topik cocok dengan kategori "${[...new Set(matches.map(m => m.category))].join(', ')}" di ${REF.file}, tetapi artikel tidak memakai datanya.`, `Sisipkan tabel harga {{< table-tables table="${matches[0].category}" >}} atau sebut item & harga resmi dari ${REF.file}.`); }
    else if (priceIntent && !parsed.hasTableShortcode && !parsed.hasTable) { a8a = 2; add('low', 'harga-tanpa-tabel', 'Keyword soal harga tetapi tidak ada tabel harga.', `Tambahkan {{< table-tables table="${matches[0].category}" >}}.`); }
  }
  const claims = REF ? checkClaims(parsed.clean, keyword, title, matches) : [];
  const seen = new Set(); const claimUniq = claims.filter(c => !seen.has(c.id + c.msg) && seen.add(c.id + c.msg));
  claimUniq.forEach(c => add(c.sev, c.id, c.msg, c.hint));
  const a8b = Math.max(0, 5 - claimUniq.reduce((a, c) => a + (c.sev === 'high' ? 3 : 1.5), 0));
  dims.data_acuan = [round(a8a + a8b), 10];

  // Kebersihan struktur (sama dengan yang dibereskan clean-articles.js): sisa penanda AI, FAQ, penutup tidak di ujung
  let structPenalty = 0;
  if (AC.hasMarker(body)) { structPenalty += 10; add('high', 'sisa-penanda-ai', 'Masih ada penanda keluaran AI (ARTIKEL_SELESAI/ARTIKEL_MULAI) di dalam artikel.', 'Jalankan "Clean Articles".'); }
  const faqN = AC.removeFaq(body).removed;
  if (faqN) { structPenalty += 5; add('medium', 'ada-faq', `Ada ${faqN} bagian FAQ/"Pertanyaan ..." (ciri artikel buatan AI).`, 'Jalankan "Clean Articles".'); }
  { const c = AC.cleanBody(body); if (c.info.moved) { structPenalty += 5; add('medium', 'penutup-tidak-di-ujung', 'Isi tambahan berada setelah penutup (penutup ganda/di tengah).', 'Jalankan "Clean Articles".'); } }
  if (AC.extractMeta(body).removed) { structPenalty += 10; add('high', 'header-ai-bocor', 'Baris header AI (JUDUL:/DESCRIPTION:/TAGS:) ikut tertulis di isi artikel.', 'Jalankan "Clean Articles".'); }
  if (AC.fixGluedOpening(body).fixed) { structPenalty += 10; add('high', 'pembuka-rusak', 'Kalimat pembuka terputus: heading ("## ...") menempel di kalimat pembuka.', 'Jalankan "Clean Articles".'); }
  { const sy = AC.removeStaleYears(body); if (sy.removed) { structPenalty += 5; add('medium', 'tahun-usang', `Kalimat menyebut tahun usang (${sy.years.join(', ')}) — terbaca kadaluarsa.`, 'Jalankan "Clean Articles".'); } }
  const score = Math.max(0, round(Object.values(dims).reduce((a, d) => a + d[0], 0) - structPenalty));
  const band = score >= 85 ? 'premium' : score >= 70 ? 'baik' : score >= 55 ? 'dangkal' : 'sangat dangkal';
  const sevRank = { critical: 0, high: 1, medium: 2, low: 3 };
  findings.sort((x, y) => sevRank[x.sev] - sevRank[y.sev]);
  return { file: path.relative(ROOT, file), title, keyword, score, band, words: total, uniqueWords: uniqueTotal, boilerplatePct: Math.round(bRatio * 100), h2, thinSections: thin.length, units: unitHits.length, hasTable: parsed.hasTable, dims, matchedCategories: [...new Set(matches.map(m => m.category))], findings, hints: [...new Set(hints)] };
}
const round = (n) => Math.round(n * 10) / 10;

/** Indeks boilerplate lintas artikel + audit semua file. auditText(file, raw) menilai ulang satu teks (mis. hasil perbaikan) dengan indeks yang sama. */
function createAuditor(files) {
  const raws = files.map(f => fs.readFileSync(f, 'utf8'));
  const arts = raws.map(r => parseArticle(splitFm(r).body));
  const df = new Map();
  arts.forEach(a => { const seen = new Set(); a.sections.forEach(s => s.sentences.forEach(x => shinglesOf(x).forEach(h => seen.add(h)))); seen.forEach(h => df.set(h, (df.get(h) || 0) + 1)); });
  const flagsFor = (a) => a.sections.map(s => s.sentences.map(x => {
    const sh = shinglesOf(x); if (!sh.length) return false;
    return sh.filter(h => (df.get(h) || 0) > BOILER_DF).length / sh.length >= 0.6;
  }));
  const auditText = (file, raw) => { const a = parseArticle(splitFm(raw).body); return auditOne(file, raw, a, flagsFor(a)); };
  const results = files.map((f, i) => auditOne(f, raws[i], arts[i], flagsFor(arts[i])));
  return { results, auditText };
}

// ─── jalan ─────────────────────────────────────────────────────────────────────
function main() {
  if (!fs.existsSync(DIR)) { console.error(`Folder tidak ada: ${DIR}`); process.exit(2); }
  const files = walk(DIR).sort();
  console.log(`\n🔎 Audit kedalaman — ${files.length} artikel di ${path.relative(ROOT, DIR) || '.'}`);
  console.log(REF ? `   Data acuan: ${REF.file} (${REF.products.length} kategori, ${REF.products.reduce((a, p) => a + p.items.length, 0)} item harga, ${REF.areaServed.length} wilayah, ${REF.paymentMethods.length} metode bayar)` : '   ⚠️  hugo.toml/config.toml tidak ditemukan — pemeriksaan data acuan dilewati.');

  const auditor = createAuditor(files);
  const results = auditor.results;

  if (EXPLAIN) {
    const r = results.find(x => path.basename(x.file, '.md') === EXPLAIN);
    if (!r) { console.error(`Artikel "${EXPLAIN}" tidak ditemukan.`); process.exit(2); }
    console.log(`\n📄 ${r.file}\n   ${r.title}\n   skor ${r.score} (${r.band}) | ${r.words} kata, ${r.uniqueWords} unik, boilerplate ${r.boilerplatePct}%, H2 ${r.h2}, bagian tipis ${r.thinSections}, tabel ${r.hasTable ? 'ya' : 'tidak'}`);
    Object.entries(r.dims).forEach(([k, [v, m]]) => console.log(`   ${k.padEnd(14)} ${String(v).padStart(5)} / ${m}`));
    r.findings.forEach(f => console.log(`   [${f.sev}] ${f.msg}`));
    r.hints.forEach(h => console.log(`   → ${h}`));
    return;
  }

  const n = results.length || 1;
  const avg = results.reduce((a, r) => a + r.score, 0) / n;
  const bands = { premium: 0, baik: 0, dangkal: 0, 'sangat dangkal': 0 };
  results.forEach(r => bands[r.band]++);
  const dimAvg = {};
  results.forEach(r => Object.entries(r.dims).forEach(([k, [v, m]]) => { (dimAvg[k] = dimAvg[k] || { v: 0, m }).v += v; }));
  const findCount = {};
  results.forEach(r => r.findings.forEach(f => { const k = `${f.sev}:${f.id}`; findCount[k] = (findCount[k] || 0) + 1; }));
  const flagged = results.filter(r => r.score < MIN_SCORE).sort((a, b) => a.score - b.score);

  console.log(`\n📊 Skor rata-rata ${avg.toFixed(1)}/100 | median ${results.map(r => r.score).sort((a, b) => a - b)[n >> 1]}`);
  console.log(`   premium(>=85): ${bands.premium} | baik(70-84): ${bands.baik} | dangkal(55-69): ${bands.dangkal} | sangat dangkal(<55): ${bands['sangat dangkal']}`);
  console.log(`   perlu diperdalam (skor < ${MIN_SCORE}): ${flagged.length} dari ${results.length}`);
  console.log('\n   Rata-rata per dimensi (terendah dulu):');
  Object.entries(dimAvg).map(([k, o]) => [k, o.v / n, o.m]).sort((a, b) => a[1] / a[2] - b[1] / b[2]).forEach(([k, v, m]) => console.log(`   ${k.padEnd(14)} ${v.toFixed(1).padStart(5)} / ${m}  ${'█'.repeat(Math.round(v / m * 20)).padEnd(20, '░')}`));
  console.log('\n   Temuan paling sering:');
  Object.entries(findCount).sort((a, b) => b[1] - a[1]).slice(0, 12).forEach(([k, v]) => console.log(`   ${String(v).padStart(5)}  ${k}`));
  console.log(`\n   ${Math.min(SHOW, flagged.length)} artikel terlemah:`);
  flagged.slice(0, SHOW).forEach(r => {
    console.log(`   ${String(r.score).padStart(5)}  ${r.file}  [${r.words} kata, ${r.uniqueWords} unik, boilerplate ${r.boilerplatePct}%]`);
    r.findings.filter(f => f.sev !== 'low').slice(0, 2).forEach(f => console.log(`           - ${f.msg}`));
  });

  // laporan JSON + Markdown (tidak di-commit; diunggah sebagai artifact oleh workflow)
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const report = { generatedAt: new Date().toISOString(), dir: path.relative(ROOT, DIR), reference: REF ? { file: REF.file, categories: REF.products.length } : null, minScore: MIN_SCORE, summary: { count: results.length, average: round(avg), bands, findCount }, flagged: flagged.map(r => r.file), articles: results };
  fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
  const md = [`# Audit kedalaman artikel`, ``, `- Artikel: ${results.length} | rata-rata skor: **${avg.toFixed(1)}** | perlu diperdalam (< ${MIN_SCORE}): **${flagged.length}**`, `- premium ${bands.premium}, baik ${bands.baik}, dangkal ${bands.dangkal}, sangat dangkal ${bands['sangat dangkal']}`, ``, `## Temuan paling sering`, ...Object.entries(findCount).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `- ${v}x ${k}`), ``, `## Artikel terlemah`, ``, `| Skor | Artikel | Kata unik | Boilerplate | Yang perlu dibenahi |`, `|---:|---|---:|---:|---|`, ...flagged.slice(0, 60).map(r => `| ${r.score} | ${r.file} | ${r.uniqueWords} | ${r.boilerplatePct}% | ${r.hints.slice(0, 2).join(' ').replace(/\|/g, '/')} |`)].join('\n');
  fs.writeFileSync(OUT.replace(/\.json$/, '') + '.md', md + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  console.log(`\n💾 Laporan: ${path.relative(ROOT, OUT)} (+ .md). Tidak ada artikel yang diubah.`);
  if (FAIL_BELOW !== null && avg < FAIL_BELOW) { console.error(`❌ Rata-rata skor ${avg.toFixed(1)} < ${FAIL_BELOW}`); process.exit(1); }
}

if (require.main === module) main();

module.exports = { createAuditor, walk, splitFm, fmField, matchProducts, checkClaims, TARGET_UNIQUE, REF, norm, OUTSIDE_AREAS };
