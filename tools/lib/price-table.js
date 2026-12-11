'use strict';
/**
 * price-table.js — sisip tabel harga RESMI ({{< table-tables table="..." >}}, data dari hugo.toml) ke artikel, dengan aturan KETAT.
 *
 * Disisipkan HANYA bila SEMUA syarat terpenuhi (jika ragu -> tidak menyisipkan apa pun):
 *   1. artikel sudah punya heading harga ("Harga ...", "Daftar Harga ...", "Biaya ...", "Tarif ...") — tabel tidak membuat bagian baru;
 *   2. keyword (bukan hanya judul) menyebut produk/kategori yang ada di hugo.toml, dan SEMUA kecocokannya jatuh ke SATU kategori;
 *   3. keyword tidak menyebut wilayah di luar area layanan (harga hugo.toml hanya berlaku untuk area Kami);
 *   4. artikel belum punya tabel harga lain (shortcode, <table>, tabel markdown, atau blok [[TABEL_MULAI]] yang memuat harga).
 * Posisi: tepat setelah paragraf pertama di bawah heading harga itu. Tanpa AI, deterministik, idempoten.
 */
const A = require('../audit-depth.js');

const PRICE_HEAD = /^(daftar |update |rincian |kisaran |perkiraan )?(harga|biaya|tarif)\b/i;
const headText = (h) => String(h || '').replace(/\*\*|__|[`*_]/g, '').trim();

function hasPriceTable(body) {
  if (/\{\{<\s*table-tables/.test(body)) return true;
  const blocks = [...body.matchAll(/<table[\s\S]*?<\/table>/gi)].map(m => m[0])
    .concat([...body.matchAll(/\[\[TABEL_MULAI\]\][\s\S]*?\[\[TABEL_SELESAI\]\]/g)].map(m => m[0]))
    .concat([...body.matchAll(/(?:^\|.*\|[ \t]*\n?)+/gm)].map(m => m[0]));
  return blocks.some(b => /\bRp\b|harga/i.test(b));
}

/** @returns {{body:string, category?:string, injected:boolean, reason?:string}} */
function injectPriceTable(body, keyword, title) {
  const no = (reason) => ({ body, injected: false, reason });
  if (!A.REF) return no('hugo.toml tidak terbaca');
  if (hasPriceTable(body)) return no('sudah ada tabel harga');
  const kw = A.norm(keyword || '');
  if (A.OUTSIDE_AREAS.some(a => ` ${kw} `.includes(` ${A.norm(a)} `))) return no('wilayah di luar area layanan');
  const cats = [...new Set(A.matchProducts(keyword, '').map(m => m.category))];
  if (cats.length !== 1) return no(cats.length ? 'kategori ambigu' : 'keyword tidak cocok produk');
  const category = cats[0];

  const lines = String(body).split('\n');
  let hIdx = -1, fence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    if (fence) continue;
    const m = lines[i].match(/^(#{2,3})\s+(.*?)\s*#*\s*$/);
    if (m && PRICE_HEAD.test(headText(m[2]))) { hIdx = i; break; }
  }
  if (hIdx < 0) return no('tidak ada heading harga');

  // setelah paragraf biasa pertama di bawah heading (bukan daftar/shortcode/heading); kalau heading berikutnya datang dulu -> tepat di bawah heading
  let i = hIdx + 1, at = hIdx + 1;
  while (i < lines.length && !lines[i].trim()) i++;
  if (i < lines.length && !/^(#{1,6}\s|[-*]\s|\d+[.)]\s|\{\{<|\||<)/.test(lines[i].trim())) {
    while (i < lines.length && lines[i].trim()) i++;                 // habiskan paragraf
    at = i;
  }
  const shortcode = `{{< table-tables table="${category}" >}}`;
  lines.splice(at, 0, '', shortcode, '');
  return { body: lines.join('\n').replace(/(\n[ \t]*){3,}/g, '\n\n'), category, injected: true };
}

module.exports = { injectPriceTable, hasPriceTable, PRICE_HEAD };
