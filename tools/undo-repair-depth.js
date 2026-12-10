#!/usr/bin/env node
/**
 * tools/undo-repair-depth.js — SEKALI PAKAI: batalkan perubahan repair-depth.js yang ternyata merusak artikel
 *
 * Masalah yang diperbaiki: repair-depth (tahap A + B, run 9 Des 2026) menyisipkan tabel harga yang tidak tepat, FAQ berulang, bagian
 * tambahan yang tidak nyambung, dan menaruh tambahan SETELAH penutup (penutup jadi dua, sisa "ARTIKEL_SELESAI" ikut di tengah).
 *
 * Cara kerja (tepat, berbasis riwayat git — tanpa menebak isi):
 *   1. Cari semua commit berjudul "Repair article depth from audit..." -> file .md yang disentuhnya.
 *   2. Untuk tiap file:
 *        • isi sekarang == isi hasil commit repair terakhir  -> kembalikan PERSIS ke isi sebelum commit repair pertama
 *        • sudah berubah sesudah itu (mis. link yatim, revisi)  -> gabung 3 arah (git merge-file): hanya perubahan repair yang dibatalkan,
 *          perubahan lain dipertahankan; bila bentrok -> dilewati dan dilaporkan
 *        • file sudah dihapus (mis. oleh dedupe)  -> dilewati
 *   3. tools/data/repair-depth-state.json dihapus (catatan percobaan repair).
 *
 *   node tools/undo-repair-depth.js            -> pratinjau (tidak menulis)
 *   node tools/undo-repair-depth.js --apply    -> tulis
 * Perlu riwayat git penuh (workflow memakai fetch-depth: 0).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const APPLY = process.argv.includes('--apply');
const ROOT = path.join(__dirname, '..');
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
const gitBuf = (...a) => execFileSync('git', a, { cwd: ROOT, maxBuffer: 1 << 28 });
const tryGit = (...a) => { try { return gitBuf(...a); } catch { return null; } };

const commits = git('log', '--reverse', '--format=%H', '--grep=^Repair article depth from audit').split('\n').filter(Boolean);
if (!commits.length) { console.log('ℹ️  Tidak ada commit "Repair article depth from audit" di riwayat — tidak ada yang dibatalkan.'); process.exit(0); }
const base = `${commits[0]}~1`;
console.log(`\n↩️  Batalkan repair-depth — ${APPLY ? 'APPLY' : 'PRATINJAU'} | ${commits.length} commit repair | acuan sebelum repair: ${commits[0].slice(0, 9)}~1`);

const touched = new Map();            // file -> commit terakhir yang menyentuhnya
for (const c of commits) {
  for (const f of git('diff-tree', '--no-commit-id', '--name-only', '-r', c).split('\n').filter(Boolean)) {
    if (f.startsWith('content/') && f.endsWith('.md')) touched.set(f, c);
  }
}
console.log(`   ${touched.size} file artikel disentuh commit repair`);

const stat = { restored: 0, merged: 0, conflict: [], deleted: 0, same: 0, nobase: 0 };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-'));
for (const [f, last] of touched) {
  const full = path.join(ROOT, f);
  if (!fs.existsSync(full)) { stat.deleted++; continue; }
  const pre = tryGit('show', `${base}:${f}`);
  const rep = tryGit('show', `${last}:${f}`);
  if (!pre || !rep) { stat.nobase++; continue; }          // file dibuat setelah acuan
  const cur = fs.readFileSync(full);
  if (cur.equals(pre)) { stat.same++; continue; }
  if (cur.equals(rep)) { if (APPLY) fs.writeFileSync(full, pre); stat.restored++; continue; }
  // 3 arah: perubahan (rep -> pre) diterapkan ke isi sekarang
  const a = path.join(tmp, 'cur'), b = path.join(tmp, 'rep'), c = path.join(tmp, 'pre');
  fs.writeFileSync(a, cur); fs.writeFileSync(b, rep); fs.writeFileSync(c, pre);
  const r = spawnSync('git', ['merge-file', '-p', a, b, c], { cwd: ROOT, maxBuffer: 1 << 28 });
  if (r.status === 0) { if (APPLY) fs.writeFileSync(full, r.stdout); stat.merged++; }
  else stat.conflict.push(f);
}
const stateFile = path.join(ROOT, 'tools/data/repair-depth-state.json');
const hasState = fs.existsSync(stateFile);
if (APPLY && hasState) fs.unlinkSync(stateFile);

console.log(`\n📊 ${stat.restored} dikembalikan persis | ${stat.merged} digabung 3 arah | ${stat.same} sudah sama | ${stat.deleted} sudah dihapus | ${stat.nobase} tanpa acuan | ${stat.conflict.length} bentrok (dilewati)`);
stat.conflict.slice(0, 20).forEach(f => console.log('   ⚠️  bentrok: ' + f));
if (hasState) console.log(`   ${APPLY ? 'dihapus' : 'akan dihapus'}: tools/data/repair-depth-state.json`);
if (!APPLY) console.log('\nℹ️  Pratinjau saja. Jalankan dengan --apply untuk menulis.');
