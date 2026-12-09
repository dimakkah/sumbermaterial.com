/**
 * tools/lib/site-reference.js
 *
 * Membaca DATA ACUAN toko dari hugo.toml (fallback config.toml) — satu-satunya sumber kebenaran untuk harga, wilayah layanan,
 * metode pembayaran, kebijakan, dan jam layanan. Dipakai audit-depth.js untuk memeriksa klaim di artikel.
 * Tanpa dependensi (parser TOML ringan untuk subset yang dipakai situs ini: [table], [[array tables]], string/angka/boolean/array).
 *
 *   loadSiteReference(root) -> {
 *     file, products: [{ name, items: [{ item, price, priceNum, unit, aliases[] }] }],
 *     areaServed[], paymentMethods[], freeShipping, returnPolicies[], cancellationPolicies[], openingHours, company, phone
 *   }
 */
const fs = require('fs');
const path = require('path');

function stripComment(line) {
  let inStr = false, esc = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (esc) { esc = false; continue; }
    if (c === '\\' && inStr) { esc = true; continue; }
    if (c === '"') inStr = !inStr;
    else if (c === '#' && !inStr) return line.slice(0, i);
  }
  return line;
}

function parseValue(v) {
  v = v.trim();
  if (v.startsWith('"')) { try { return JSON.parse(v); } catch { return v.replace(/^"|"$/g, ''); } }
  if (v.startsWith("'")) return v.replace(/^'|'$/g, '');
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v.startsWith('[')) {
    try { return JSON.parse(v.replace(/,\s*]/g, ']')); } catch { return []; }
  }
  const n = Number(v.replace(/_/g, ''));
  return Number.isFinite(n) ? n : v;
}

function parseToml(text) {
  const root = {};
  let cur = root;
  const lines = text.split(/\r?\n/);
  const getPath = (obj, keys, asArray) => {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i], last = i === keys.length - 1;
      if (last && asArray) { (obj[k] = obj[k] || []).push({}); return obj[k][obj[k].length - 1]; }
      let nxt = obj[k];
      if (Array.isArray(nxt)) nxt = nxt[nxt.length - 1];
      if (!nxt || typeof nxt !== 'object') nxt = obj[k] = {};
      obj = nxt;
    }
    return obj;
  };
  for (let i = 0; i < lines.length; i++) {
    let line = stripComment(lines[i]).trim();
    if (!line) continue;
    let m = line.match(/^\[\[\s*([^\]]+?)\s*\]\]$/);
    if (m) { cur = getPath(root, m[1].split('.').map(s => s.trim()), true); continue; }
    m = line.match(/^\[\s*([^\]]+?)\s*\]$/);
    if (m) { cur = getPath(root, m[1].split('.').map(s => s.trim()), false); continue; }
    m = line.match(/^([A-Za-z0-9_\-"]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let val = m[2];
    if (val.trim().startsWith('[')) {                 // array bisa multi-baris
      let depth = 0;
      const count = (s) => { let d = 0, inS = false, e = false; for (const c of s) { if (e) { e = false; continue; } if (c === '\\' && inS) { e = true; continue; } if (c === '"') inS = !inS; else if (!inS) { if (c === '[') d++; else if (c === ']') d--; } } return d; };
      depth = count(val);
      while (depth > 0 && i + 1 < lines.length) { i++; const nl = stripComment(lines[i]); val += ' ' + nl.trim(); depth += count(nl); }
    }
    cur[m[1].replace(/"/g, '')] = parseValue(val);
  }
  return root;
}

function priceNumber(priceStr) {
  const m = String(priceStr || '').match(/(\d[\d.]*)(?:,\d+)?/);
  return m ? Number(m[1].replace(/\./g, '')) : null;
}

function loadSiteReference(root) {
  const file = ['hugo.toml', 'config.toml'].map(f => path.join(root, f)).find(f => fs.existsSync(f));
  if (!file) return null;
  const cfg = parseToml(fs.readFileSync(file, 'utf8'));
  const P = (cfg.params || {});
  const products = (P.products || []).map(p => ({
    name: p.name,
    items: (p.items || []).map(it => {
      const aliases = String(it.item || '').split('/').map(s => s.trim()).filter(Boolean);
      const unit = (String(it.price || '').match(/\/\s*(\S+)/) || [])[1] || '';
      return { item: it.item, price: it.price, priceNum: priceNumber(it.price), unit, aliases };
    }),
  })).filter(p => p.name);
  return {
    file: path.relative(root, file),
    products,
    areaServed: P.area_served || [],
    paymentMethods: P.payment_methods || [],
    freeShipping: P.free_shipping,
    returnPolicies: P.return_policies || [],
    cancellationPolicies: P.cancellation_policies || [],
    openingHours: P.opening_hours || '',
    company: P.companyName || '',
    phone: P.phone || '',
  };
}

module.exports = { loadSiteReference, parseToml, priceNumber };
