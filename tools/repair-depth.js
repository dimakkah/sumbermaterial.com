#!/usr/bin/env node
/**
 * tools/repair-depth.js — PERBAIKI artikel berdasarkan hasil audit-depth.js
 *
 * Edit seminimal mungkin: frontmatter (kecuali lastmod), judul, slug, gambar, shortcode, HTML, dan tabel lama TIDAK disentuh.
 *
 * TAHAP A (tanpa AI, deterministik) — berlaku untuk semua artikel yang punya temuan:
 *   • kalimat berisi harga yang berbeda dari hugo.toml / klaim garansi, retur, pembayaran, jam layanan, wilayah yang tidak ada di
 *     data toko -> kalimat itu dibuang (paragraf yang tersisa < 12 kata ikut dibuang)
 *   • artikel berintensi harga/beli/toko yang topiknya cocok dengan kategori produk di hugo.toml tetapi belum memakai datanya ->
 *     disisipkan {{< table-tables table="Kategori" >}} (tabel harga resmi, otomatis ikut bila hugo.toml diperbarui)
 *
 * TAHAP B (AI Cloudflare, hanya artikel dengan skor < batas) — AI hanya menulis BAGIAN TAMBAHAN sesuai temuan audit
 *   (bagian yang tipis diperdalam, contoh perhitungan, tanya jawab berisi, ukuran/satuan konkret), tidak menulis ulang artikel.
 *   Tambahan disaring (tanpa harga/Rp, diskon, garansi, persentase, tahun, link, heading kembar), disisipkan sebelum bagian promosi
 *   penutup, lalu artikel DIAUDIT ULANG: hanya disimpan bila skor naik minimal 3 poin dan tidak muncul temuan "high" baru.
 *   Artikel yang dicoba 2x tanpa hasil dicatat di tools/data/repair-depth-state.json dan dilewati.
 *
 *   node tools/repair-depth.js                         -> pratinjau (tanpa menulis, tanpa AI)
 *   node tools/repair-depth.js --apply                 -> tulis perubahan (tahap A + B)
 *   node tools/repair-depth.js --apply --phase=a       -> hanya tahap A (tanpa AI, tanpa secret)
 *   node tools/repair-depth.js --apply --phase=b --limit=10   -> hanya tahap B, maks. 10 artikel (terlemah dulu)
 *   --new                                              -> hanya artikel BARU/berubah yang belum di-commit (dipakai generate-articles.yml: audit otomatis tiap artikel baru)
 *   --dir=content/blog   --min-score=70   --limit-a=200   --show=8
 *
 * Tahap B memerlukan CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN (lib/cf-chat.js).
 */
const fs = require('fs');
const path = require('path');
const A = require('./audit-depth.js');
const MdLint = require('./lib/md-lint.js');

const ARGS = process.argv.slice(2);
const arg = (n, d) => { const a = ARGS.find(x => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const APPLY = ARGS.includes('--apply');
const PHASE = arg('phase', 'all');                       // a | b | all
const ROOT = path.join(__dirname, '..');
const DIR = path.resolve(ROOT, arg('dir', 'content/blog'));
const MIN_SCORE = Number(arg('min-score', 70));
const LIMIT = Number(arg('limit', 10));
const LIMIT_A = Number(arg('limit-a', 30));                       // tahap A juga bertahap: tidak semua artikel sekaligus
const MAX_AI_FAIL = Number(arg('max-ai-fail', 3));               // berhenti rapi bila AI gagal berturut-turut (token/kuota habis, rate limit)
const MAX_MINUTES = Number(arg('max-minutes', 40));              // berhenti rapi sebelum batas waktu job
const T0 = Date.now();
const timeUp = () => (Date.now() - T0) / 60000 > MAX_MINUTES;
const SHOW = Number(arg('show', 8));
const ONLY_NEW = ARGS.includes('--new');
const MIN_GAIN = 3;
const MAX_TRIES = 2;
const STATE_FILE = path.join(__dirname, 'data', 'repair-depth-state.json');
const REF = A.REF;

function newFiles() {                                 // artikel baru/berubah yang belum di-commit, di dalam DIR
  const { execSync } = require('child_process');
  const rel = path.relative(ROOT, DIR) || '.';
  const out = execSync(`git ls-files --others --modified --exclude-standard -- "${rel}"`, { cwd: ROOT, encoding: 'utf8' });
  return new Set(out.split('\n').map(x => x.trim()).filter(x => x.endsWith('.md') && !x.endsWith('_index.md')));
}
const TODAY = new Date().toISOString().split('T')[0];
const wc = (s) => (String(s).match(/[\p{L}\p{N}]+/gu) || []).length;

// ─── util berkas ───────────────────────────────────────────────────────────────
function splitRaw(raw) {
  const { fm, body } = A.splitFm(raw);
  return { head: raw.slice(0, raw.length - body.length), fm, body };
}
function setLastmod(head) {
  if (/^lastmod:/m.test(head)) return head.replace(/^lastmod:.*$/m, `lastmod: "${TODAY}"`);
  return head.replace(/^(date:.*)$/m, `$1\nlastmod: "${TODAY}"`);
}
function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } }
function saveState(st) { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 1) + '\n'); }

// ─── TAHAP A: buang kalimat bermasalah ─────────────────────────────────────────
const BLOCK_SKIP = /^\s*(#{1,6}\s|\{\{|<|\||!\[|```|>)/;
const CLAIM_IDS = new Set(['harga-beda', 'garansi', 'retur', 'pembayaran', 'jam', 'jam24', 'wilayah']);

function removeBadSentences(body, keyword, title) {
  const matches = A.matchProducts(keyword, title);
  const removed = [];
  const blocks = body.split(/(\n[ \t]*\n)/);
  for (let i = 0; i < blocks.length; i += 2) {
    const blk = blocks[i];
    if (!blk.trim() || BLOCK_SKIP.test(blk)) continue;
    let touched = false;
    const lines = blk.split('\n').map(line => {
      if (!line.trim() || BLOCK_SKIP.test(line)) return line;
      const prefix = (line.match(/^\s*(?:[-*+]|\d+\.)\s+/) || [''])[0];
      const sentences = line.slice(prefix.length).split(/(?<=[.!?])\s+/);
      const keep = sentences.filter(sn => {
        const bad = A.checkClaims(sn, keyword, title, matches).filter(x => CLAIM_IDS.has(x.id));
        if (bad.length) { touched = true; removed.push({ id: bad[0].id, text: sn.trim().slice(0, 110) }); return false; }
        return true;
      });
      if (keep.length === sentences.length) return line;
      return keep.length ? prefix + keep.join(' ') : null;     // daftar/baris yang habis dibuang
    }).filter(l => l !== null);
    if (!touched) continue;
    const text = lines.join('\n');
    blocks[i] = wc(text.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')) < 12 ? '' : text;
  }
  // rapikan baris kosong berlebih akibat blok yang dibuang
  const out = blocks.join('').replace(/(\n[ \t]*){3,}/g, '\n\n');
  return { body: out, removed };
}

// ─── TAHAP A: tabel harga resmi dari hugo.toml ─────────────────────────────────
const PRICE_INTENT = /\b(harga|biaya|tarif|jual|beli|toko|agen|pabrik|supplier|distributor|terdekat|pemesanan|pesan|grosir|sewa)\b/i;
const CLOSING_H2 = /^(cara (mudah )?(memesan|pesan)|kenapa|mengapa (pesan|memilih)|keuntungan|penutup|kesimpulan|hubungi|kontak|akhir kata|kata penutup|ringkasan)/i;
const H2_RE = /^##\s+(.+)$/gm;

function findInsertPoint(body) {
  const h2s = [...body.matchAll(H2_RE)].map(m => ({ idx: m.index, text: m[1].replace(/\*\*/g, '').trim() }));
  const hit = h2s.findIndex((h, i) => i > 0 && CLOSING_H2.test(h.text));
  if (hit > 0) return h2s[hit].idx;
  const trimmed = body.replace(/\s+$/, '');
  const idx = trimmed.lastIndexOf('\n\n');
  const last = idx === -1 ? trimmed : trimmed.slice(idx + 2);
  if (idx !== -1 && /hubungi|whatsapp|telepon|kontak|penawaran/i.test(last) && !/^#/.test(last.trim())) return idx + 2;
  return -1;                                   // di akhir
}
function insertBlock(body, block) {
  const at = findInsertPoint(body);
  if (at === -1) return body.replace(/\s+$/, '') + '\n\n' + block + '\n';
  return body.slice(0, at).replace(/\s+$/, '') + '\n\n' + block + '\n\n' + body.slice(at);
}

function addPriceTable(body, keyword, title) {
  if (!REF || /\{\{<\s*table-tables/.test(body) || /<table[\s>]/i.test(body)) return null;
  if (!PRICE_INTENT.test(keyword) && !PRICE_INTENT.test(title)) return null;
  const matches = A.matchProducts(keyword, title);
  if (!matches.length) return null;
  const cat = matches[0].category;
  const shortcode = `{{< table-tables table="${cat}" >}}`;
  // sudah ada heading harga? taruh tabel setelah paragraf pertama bagian itu; kalau tidak, buat bagian baru
  const hm = [...body.matchAll(H2_RE)].find(m => /^(daftar )?(harga|biaya|tarif)\b/i.test(m[1].replace(/\*\*/g, '').trim()));
  if (hm) {
    const afterHead = hm.index + hm[0].length;
    const next = body.indexOf('\n## ', afterHead);
    const secEnd = next === -1 ? body.length : next;
    const paraEnd = body.indexOf('\n\n', body.indexOf('\n\n', afterHead) + 2);          // akhir paragraf pertama setelah heading
    const at = paraEnd === -1 || paraEnd > secEnd ? secEnd : paraEnd;
    return { body: body.slice(0, at).replace(/\s+$/, '') + '\n\n' + shortcode + '\n\n' + body.slice(at).replace(/^\s+/, ''), category: cat };
  }
  const block = `## Daftar Harga ${cat}\n\nBerikut harga acuan dari Kami. Harga final menyesuaikan volume pesanan, jenis material, dan lokasi pengiriman proyek Mitra.\n\n${shortcode}`;
  return { body: insertBlock(body, block), category: cat };
}

// ─── TAHAP B: bagian tambahan oleh AI ──────────────────────────────────────────
const FILL_BAD_PARA = /\[\[|\]\(|https?:\/\/|IMAGE_PLACEHOLDER|\{\{|\bRp\b|\bdiskon\b|\bgaransi\b|\bpromo\b|termurah|nomor\s*1|\b(?:19|20)\d{2}\b|\d\s*%/i;

function parseSections(text, existingHeadings) {
  let t = String(text || '').replace(/^```[a-z]*\n?|```\s*$/gmi, '').replace(/\r\n/g, '\n');
  const first = t.search(/^##\s/m);
  if (first === -1) return { blocks: [], dropped: 0 };
  t = t.slice(first);
  const seen = new Set(existingHeadings.map(h => h.toLowerCase()));
  const keep = []; let dropped = 0;
  for (const blk of t.split(/(?=^##\s)/m)) {
    const head = (blk.match(/^##\s+(.+)$/m) || [])[1];
    if (!head) continue;
    const key = head.replace(/\*\*/g, '').trim().toLowerCase().replace(/[:.?]+$/, '');
    if (seen.has(key)) { dropped++; continue; }
    const paras = blk.split(/\n{2,}/).filter(p => { if (/^#{2,6}\s/.test(p.trim())) return true; if (FILL_BAD_PARA.test(p)) { dropped++; return false; } return true; });
    const body = paras.join('\n\n').trim();
    if (wc(body.replace(/^#{2,6}\s.*$/gm, '')) < 40) { dropped++; continue; }
    seen.add(key); keep.push({ head: key, text: body });
  }
  return { blocks: keep, dropped };
}

function needsFor(r) {
  const ids = new Set(r.findings.map(f => f.id));
  const needs = [];
  const thin = r.findings.find(f => f.id === 'bagian-tipis');
  if (thin) needs.push({ id: 'tipis', text: `Perdalam topik bagian yang masih tipis (${thin.msg.replace(/^.*?:\s*/, '').replace(/\.$/, '')}) dengan menulis bagian BARU yang membahasnya lebih rinci (jangan mengulang isinya).` });
  if (ids.has('tanpa-contoh-hitungan')) needs.push({ id: 'hitung', text: 'Satu bagian "Contoh Menghitung Kebutuhan ..." berisi contoh hitungan langkah demi langkah dengan asumsi yang disebut jelas (luas/volume/ukuran contoh) dan satuan yang konkret. Pakai angka teknis yang umum dan yakin benar, tanpa harga.' });
  if (ids.has('kurang-spesifik')) needs.push({ id: 'spesifik', text: 'Sertakan ukuran, dimensi, berat, atau kebutuhan per m2/m3 yang umum (dengan kata "sekitar"/"umumnya"), hanya bila Anda yakin benar.' });
  if (ids.has('tanpa-faq') || ids.has('faq-tipis')) needs.push({ id: 'faq', text: 'Satu bagian "## Pertanyaan Seputar ..." berisi 3-4 sub judul ### berupa pertanyaan nyata yang sering diajukan pembeli, masing-masing dijawab 2-3 kalimat yang spesifik.' });
  if (ids.has('isi-unik-sedikit') || ids.has('isi-unik-kurang') || ids.has('sedikit-subjudul')) needs.push({ id: 'isi', text: 'Tambahkan bagian pembahasan lain yang berguna bagi pembeli: jenis/ukuran dan cara memilih, kesalahan umum, perbandingan pilihan, atau persiapan sebelum memesan.' });
  return needs;
}

function buildPrompt(r, body, needWords) {
  const headings = [...body.matchAll(/^#{2,3}\s+(.+)$/gm)].map(m => m[1].replace(/\*\*/g, '').trim());
  const intro = body.replace(/\{\{<[\s\S]*?>\}\}/g, ' ').split(/\n{2,}/).filter(p => !/^#/.test(p.trim())).slice(0, 2).join('\n\n').slice(0, 700);
  const needs = needsFor(r);
  return {
    system: 'Kamu penulis konten berbahasa Indonesia untuk toko material bangunan Sumber Material. Tulis isi yang akurat, konkret, dan berguna. Hati-hati dengan fakta teknis: pakai angka hanya bila umum diketahui dan kamu yakin benar, dengan kata "sekitar" atau "umumnya"; jangan mengarang spesifikasi, merek, standar, harga, atau klaim toko.',
    user: `Artikel untuk keyword "${r.keyword}" (judul: "${r.title}") sudah ada, tetapi isinya dangkal. Jangan tulis ulang artikelnya. Tulis HANYA bagian TAMBAHAN (## H2, boleh ### H3) dengan total sekitar ${needWords} kata.

Pembuka artikel saat ini (untuk menyamakan gaya, sapaan, dan nada; Toko disebut "Kami", pembaca "Mitra" atau "Anda"):
"""${intro}"""

Heading yang SUDAH ada (jangan diulang): ${headings.map(h => `"${h}"`).join(', ') || '(tidak ada)'}.

Yang perlu ditambahkan:
${needs.map((n, i) => `${i + 1}. ${n.text}`).join('\n')}

JANGAN tulis: salam/pembuka/penutup/ajakan menghubungi, token [[...]], tabel, gambar, URL, nomor telepon, harga (Rp), diskon, garansi, persentase, tahun, atau klaim toko baru. Keluarkan HANYA teks Markdown bagian tambahan, mulai langsung dari baris "## ...", tanpa kata pengantar.`,
  };
}

function orderBlocks(blocks) {                       // tanya jawab di paling akhir
  const faq = blocks.filter(b => /pertanyaan|faq|tanya jawab/.test(b.head));
  return [...blocks.filter(b => !faq.includes(b)), ...faq];
}

// ─── jalan ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`\n🛠️  Perbaiki artikel dari audit — ${APPLY ? 'APPLY' : 'PRATINJAU'} | tahap ${PHASE} | ${path.relative(ROOT, DIR)} | batas skor ${MIN_SCORE}`);
  const files = A.walk(DIR).sort();
  const auditor = A.createAuditor(files);
  const rawOf = new Map(files.map(f => [path.relative(ROOT, f), fs.readFileSync(f, 'utf8')]));
  const fileOf = new Map(files.map(f => [path.relative(ROOT, f), f]));
  const before = new Map(auditor.results.map(r => [r.file, r]));
  console.log(`   ${files.length} artikel, skor rata-rata ${(auditor.results.reduce((a, r) => a + r.score, 0) / (files.length || 1)).toFixed(1)}`);
  const only = ONLY_NEW ? newFiles() : null;
  if (only) { console.log(`   Mode --new: ${only.size} artikel baru/berubah`); if (!only.size) { console.log('   Tidak ada artikel baru — selesai.'); return; } }
  const inScope = (f) => !only || only.has(f);
  const cur = new Map(rawOf);                       // teks terkini per artikel (setelah tahap A)
  const changed = new Set();

  // ── Tahap A
  if (PHASE === 'a' || PHASE === 'all') {
    let nRemoved = 0, nTables = 0, nFiles = 0, shown = 0;
    const allA = auditor.results.filter(r => inScope(r.file) && r.findings.some(f => CLAIM_IDS.has(f.id) || f.id === 'tanpa-data-acuan' || f.id === 'harga-tanpa-tabel'));
    const cand = allA;                                              // batas LIMIT_A dihitung dari artikel yang BENAR-BENAR berubah (yang tidak berubah dilewati, tidak menghalangi giliran berikutnya)
    console.log(`\n── TAHAP A (tanpa AI): ${allA.length} artikel punya temuan harga/klaim/data acuan; diperbaiki maks. ${LIMIT_A} per jalan`);
    for (const r of cand) {
      if (nFiles >= LIMIT_A) break;
      const raw = cur.get(r.file); const { head, body } = splitRaw(raw);
      let nb = body; const notes = [];
      const rm = removeBadSentences(nb, r.keyword, r.title);
      if (rm.removed.length) { nb = rm.body; nRemoved += rm.removed.length; rm.removed.forEach(x => notes.push(`buang [${x.id}] "${x.text}"`)); }
      const pt = addPriceTable(nb, r.keyword, r.title);
      if (pt) { nb = pt.body; nTables++; notes.push(`sisip tabel harga "${pt.category}" dari ${REF.file}`); }
      if (nb === body) continue;
      const out = setLastmod(head) + nb;
      const after = auditor.auditText(r.file, out);
      if (after.score + 0.01 < r.score - 2) { console.log(`   ⏭️  ${r.file}: dilewati (skor turun ${r.score} -> ${after.score})`); continue; }   // pengaman
      nFiles++; changed.add(r.file); cur.set(r.file, out);
      if (APPLY) fs.writeFileSync(fileOf.get(r.file), out);        // ditulis per artikel: bila job terhenti, hasil sebelumnya tidak hilang
      if (shown < SHOW) { shown++; console.log(`   • ${r.file}  skor ${r.score} -> ${after.score}\n${notes.map(n => `       - ${n}`).join('\n')}`); }
    }
    console.log(`   Ringkasan A: ${nFiles} artikel berubah | ${nRemoved} kalimat dibuang | ${nTables} tabel harga disisipkan`);
  }

  // ── Tahap B
  const state = loadState();
  let bDone = 0, bRejected = 0, bFailed = 0;
  if (PHASE === 'b' || PHASE === 'all') {
    const cand = [...before.keys()].filter(inScope).map(f => ({ f, r: changed.has(f) ? auditor.auditText(f, cur.get(f)) : before.get(f) }))
      .filter(x => x.r.score < MIN_SCORE && needsFor(x.r).length && (state[x.f]?.tries || 0) < MAX_TRIES)
      .sort((a, b) => a.r.score - b.r.score);
    console.log(`\n── TAHAP B (AI): ${cand.length} artikel di bawah skor ${MIN_SCORE} yang bisa diperdalam; diproses maks. ${LIMIT}`);
    const useAI = APPLY && cand.length;
    let chat = null;
    if (useAI) {
      chat = require('./lib/cf-chat.js');
      if (!chat.available()) { console.log('   ⚠️  CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN tidak ada — tahap B dilewati.'); chat = null; }
    }
    let failStreak = 0, stopped = '';
    for (const { f, r } of cand.slice(0, LIMIT)) {
      if (failStreak >= MAX_AI_FAIL) { stopped = `AI gagal ${failStreak}x berturut-turut (kemungkinan token/kuota habis atau rate limit)`; break; }
      if (timeUp()) { stopped = `batas waktu ${MAX_MINUTES} menit tercapai`; break; }
      const needs = needsFor(r);
      console.log(`   ${r.score}  ${f}  [${r.uniqueWords} kata unik] butuh: ${needs.map(n => n.id).join(', ')}`);
      if (!chat) continue;
      const raw = cur.get(f); const { head, body } = splitRaw(raw);
      const needWords = Math.min(750, Math.max(260, A.TARGET_UNIQUE - r.uniqueWords));
      const pr = buildPrompt(r, body, needWords);
      state[f] = { tries: (state[f]?.tries || 0) + 1, lastScore: r.score, at: TODAY };
      try {
        const text = await chat.chat([{ role: 'system', content: pr.system }, { role: 'user', content: pr.user }], { temperature: 0.7, max_tokens: 2400 });
        const existing = [...body.matchAll(/^#{2,3}\s+(.+)$/gm)].map(m => m[1].replace(/\*\*/g, '').trim());
        const parsed = parseSections(text, existing);
        const added = orderBlocks(parsed.blocks).map(b => b.text).join('\n\n');
        if (!added || wc(added) < 80) { console.log(`        ✗ tidak ada tambahan yang layak (${parsed.dropped} bagian dibuang)`); bRejected++; continue; }
        const fixedAdded = MdLint.fixMarkdown(added).text.trim();
        const nb = insertBlock(body, fixedAdded);
        const out = setLastmod(head) + nb;
        const after = auditor.auditText(f, out);
        const newHigh = after.findings.filter(x => x.sev === 'high' && !r.findings.some(y => y.id === x.id && y.msg === x.msg));
        if (after.score < r.score + MIN_GAIN || after.uniqueWords <= r.uniqueWords || newHigh.length) {
          console.log(`        ✗ ditolak: skor ${r.score} -> ${after.score}${newHigh.length ? `, temuan high baru: ${newHigh[0].id}` : ''}`); bRejected++; continue;
        }
        console.log(`        ✓ skor ${r.score} -> ${after.score} (+${wc(added)} kata${parsed.dropped ? `, ${parsed.dropped} bagian dibuang` : ''})`);
        cur.set(f, out); changed.add(f); bDone++;
        state[f].improved = after.score;
        if (APPLY) { fs.writeFileSync(fileOf.get(f), out); saveState(state); }
        failStreak = 0;
      } catch (err) { console.log(`        ⚠️  gagal: ${err.message}`); bFailed++; failStreak++; state[f].tries = Math.max(0, state[f].tries - 1); }   // kegagalan teknis tidak dihitung sebagai percobaan
      if (APPLY) saveState(state);
    }
    if (stopped) console.log(`   ⏹️  Berhenti lebih awal: ${stopped}. Hasil yang sudah jadi tetap disimpan; sisanya diproses pada jalan berikutnya.`);
    const left = Math.max(0, cand.length - Math.min(cand.length, LIMIT));
    if (left) console.log(`   ℹ️  Masih ada ${left} artikel di bawah skor ${MIN_SCORE} untuk jalan berikutnya.`);
    if (!APPLY) console.log('   (pratinjau: AI tidak dipanggil)');
  }

  // ── tulis tahap A (tahap B sudah ditulis per artikel)
  if (APPLY) for (const f of changed) { const o = cur.get(f); if (o !== rawOf.get(f)) fs.writeFileSync(fileOf.get(f), o); }

  const afterAvg = [...changed].length ? (auditor.results.reduce((a, r) => a + (changed.has(r.file) ? auditor.auditText(r.file, cur.get(r.file)).score : r.score), 0) / files.length) : null;
  console.log(`\n📊 ${changed.size} artikel ${APPLY ? 'diubah' : 'akan diubah'}${PHASE !== 'a' ? ` (tahap B: ${bDone} diperdalam, ${bRejected} ditolak pengecekan, ${bFailed} gagal)` : ''}${afterAvg ? ` | skor rata-rata -> ${afterAvg.toFixed(1)}` : ''}`);
  if (!APPLY) console.log('ℹ️  Pratinjau saja. Jalankan dengan --apply untuk menulis.');
}

main().catch(e => { console.error(e); process.exit(1); });
