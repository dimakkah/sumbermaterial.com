#!/usr/bin/env node
'use strict';
/**
 * clean-articles.js — pembersih artikel TANPA AI (deterministik, tanpa secret, aman diulang).
 *
 * Yang dibereskan (lihat tools/lib/article-clean.js):
 *   • sisa penanda keluaran AI "ARTIKEL_SELESAI" / "ARTIKEL_MULAI"
 *   • bagian FAQ / "Pertanyaan ..." / tanya-jawab (ciri khas artikel buatan AI) beserta isinya
 *   • isi tambahan yang jatuh SETELAH penutup -> blok penutup ("Cara Mudah Memesan", ajakan hubungi) dipindah ke ujung,
 *     jadi hanya ada SATU penutup dan ia selalu di paling akhir
 * Tidak menulis konten baru, tidak mengubah harga/angka, tidak memanggil AI.
 *
 * Pakai:
 *   node tools/clean-articles.js                 # dry-run: tampilkan rencana, tidak menulis
 *   node tools/clean-articles.js --apply         # tulis perubahan
 *   node tools/clean-articles.js --apply --new   # hanya artikel baru/berubah yang belum di-commit (dipakai generate-articles.yml)
 *   --dir=content/blog  --show=20
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const AC = require('./lib/article-clean.js');

const ROOT = path.resolve(__dirname, '..');
const arg = (n, d) => { const a = process.argv.find(x => x.startsWith(`--${n}=`)); return a ? a.split('=').slice(1).join('=') : d; };
const has = (n) => process.argv.includes(`--${n}`);
const APPLY = has('apply'), ONLY_NEW = has('new');
const DIR = path.resolve(ROOT, arg('dir', 'content/blog'));
const SHOW = parseInt(arg('show', '15'), 10);
const TODAY = new Date().toISOString().slice(0, 10);

const words = (raw) => (raw.replace(/^---[\s\S]*?\n---\n?/, '').replace(/\{\{<[\s\S]*?>\}\}/g, ' ').match(/\S+/g) || []).length;
function setLastmod(text) {
  const m = text.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!m) return text;
  let head = m[2];
  head = /^lastmod:/m.test(head) ? head.replace(/^lastmod:.*$/m, `lastmod: "${TODAY}"`) : head.replace(/^(date:.*)$/m, `$1\nlastmod: "${TODAY}"`);
  return text.replace(m[0], m[1] + head + m[3]);
}
function newFiles() {
  try {
    const out = execSync('git ls-files --others --modified --exclude-standard', { cwd: ROOT, encoding: 'utf8' });
    return new Set(out.split('\n').filter(Boolean).map(p => path.resolve(ROOT, p)));
  } catch { return new Set(); }
}

function main() {
  if (!fs.existsSync(DIR)) { console.error(`Folder tidak ada: ${DIR}`); process.exit(1); }
  const only = ONLY_NEW ? newFiles() : null;
  const files = fs.readdirSync(DIR).filter(f => f.endsWith('.md') && f !== '_index.md').map(f => path.join(DIR, f)).filter(f => !only || only.has(f)).sort();
  const t = { files: files.length, changed: 0, marker: 0, faq: 0, moved: 0, noClosing: 0 };
  const rows = []; const noClosing = [];
  for (const f of files) {
    const raw = fs.readFileSync(f, 'utf8');
    const r = AC.cleanFile(raw);
    if (r.info.marker) t.marker++;
    if (r.info.faq) t.faq++;
    if (r.info.moved) t.moved++;
    if ((r.info.marker || r.info.faq) && !r.info.closing) { t.noClosing++; noClosing.push(path.basename(f)); }
    if (r.text === raw) continue;
    t.changed++;
    rows.push(`${path.basename(f)}  ${words(raw)}→${words(r.text)} kata  | ${[r.info.marker && 'marker', r.info.faq && `FAQ×${r.info.faq}`, r.info.moved && 'penutup dipindah ke ujung', r.info.openingFixed && 'pembuka diperbaiki', r.info.metaRemoved && `header AI dibuang×${r.info.metaRemoved}`, r.info.descFilled && 'description diisi', r.info.yearNeutralized && `tahun berjalan→"tahun ini"×${r.info.yearNeutralized}`, r.info.tagsFilled && 'tags diisi', r.info.staleRemoved && `tahun usang×${r.info.staleRemoved}`].filter(Boolean).join(', ')}`);
    if (APPLY) fs.writeFileSync(f, setLastmod(r.text));
  }
  console.log(`${APPLY ? 'APPLY' : 'DRY-RUN'} | ${t.files} artikel diperiksa | berubah ${t.changed} | marker ${t.marker} | FAQ ${t.faq} | penutup dipindah ${t.moved}`);
  rows.slice(0, SHOW).forEach(r => console.log('  ' + r));
  if (rows.length > SHOW) console.log(`  ... +${rows.length - SHOW} lainnya`);
  if (noClosing.length) console.log(`\nPerlu dicek manual (penutup tidak terdeteksi setelah dibersihkan): ${noClosing.length}\n  ` + noClosing.join('\n  '));
  if (!APPLY && t.changed) console.log('\nTambahkan --apply untuk menulis perubahan.');
}
main();
