const fs = require('fs');
const crypto = require('crypto');

/**
 * Akses berkas bersama yang juga ditulis panel wa-ui: clients.json (klien
 * wa-api), accounts.json (nomor), dan REGISTERED_APPS di .env gateway.
 * Format dan aturan SAMA dengan wa-ui/src/{apistore,accountsfile,ops}.js —
 * kedua sisi harus tetap sejalan.
 *
 * Semua penulisan atomik (tulis berkas sementara lalu rename), dan berkas
 * dibaca ulang tepat sebelum diubah supaya perubahan panel tidak tertimpa.
 */

const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('hex');
const tokenPrefix = (t) => String(t).slice(0, 8);

function normalisasiNomor(s) {
  let d = String(s || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
}

// ---------- clients.json ----------
function readClients(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw.clients) ? raw.clients : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err; // berkas rusak: jangan menimpanya dengan daftar kosong
  }
}

function addClient(file, client) {
  const list = readClients(file);
  if (list.some((c) => c.id === client.id)) throw new Error(`Klien "${client.id}" sudah ada`);
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${stamp()}`);
  list.push(client);
  writeAtomic(file, JSON.stringify({ clients: list }, null, 2));
}

/**
 * Buat klien, atau — bila klien itu SUDAH ada dan berasal dari pendaftaran (origin = "registrasi") —
 * ganti token-nya. Membuat penyelesaian tautan aman diulang bila sebelumnya terhenti di tengah jalan
 * (mis. .env tak bisa ditulis): tidak macet "klien sudah ada", dan klien buatan Benny tak pernah tertimpa.
 */
function upsertClient(file, client) {
  const list = readClients(file);
  const i = list.findIndex((c) => c.id === client.id);
  if (i >= 0 && list[i].origin !== 'registrasi') throw new Error(`Klien "${client.id}" sudah ada (bukan dari pendaftaran)`);
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${stamp()}`);
  if (i >= 0) list[i] = { ...list[i], token_hash: client.token_hash, token_prefix: client.token_prefix, webhook_token: client.webhook_token };
  else list.push(client);
  writeAtomic(file, JSON.stringify({ clients: list }, null, 2));
}

// ---------- accounts.json ----------
function readAccountsRaw(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      ...raw,
      admin: raw.admin && typeof raw.admin === 'object' ? raw.admin : {},
      accounts: Array.isArray(raw.accounts) ? raw.accounts : []
    };
  } catch (err) {
    if (err.code === 'ENOENT') return { admin: {}, accounts: [] };
    throw err;
  }
}

/** Baca-ubah-tulis accounts.json. `mutate(data)` mengubah objek di tempat. */
function updateAccounts(file, mutate) {
  const data = readAccountsRaw(file);
  mutate(data);
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  writeAtomic(file, JSON.stringify(data, null, 2));
  return data;
}

// ---------- REGISTERED_APPS di .env ----------
function envValue(raw, key) {
  const line = raw.split('\n').find((l) => l.trim().startsWith(`${key}=`));
  return line ? line.slice(line.indexOf('=') + 1).trim() : null;
}

/** Tambahkan app ke REGISTERED_APPS + APP_LABELS_JSON (bila belum ada). @returns {boolean} berubah? */
function addRegisteredApp(envFile, name, label) {
  const raw = fs.readFileSync(envFile, 'utf8');
  const names = (envValue(raw, 'REGISTERED_APPS') || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (names.includes(name)) return false;
  let labels = {};
  try { labels = JSON.parse(envValue(raw, 'APP_LABELS_JSON') || '{}'); } catch { labels = {}; }
  names.push(name);
  // Label berasal dari mitra: buang karakter yang merusak .env (# dianggap komentar oleh dotenv, dll).
  labels[name] = String(label || name).replace(/[#\\'"`$]/g, '').trim().slice(0, 60) || name;
  const nilai = { REGISTERED_APPS: names.join(','), APP_LABELS_JSON: JSON.stringify(labels) };
  const sisa = new Set(Object.keys(nilai));
  const out = raw.split('\n').map((l) => {
    const t = l.trim();
    if (!t || t.startsWith('#')) return l;
    const i = t.indexOf('=');
    if (i <= 0) return l;
    const k = t.slice(0, i).trim();
    if (sisa.has(k)) { sisa.delete(k); return `${k}=${nilai[k]}`; }
    return l;
  });
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  for (const k of sisa) out.push(`${k}=${nilai[k]}`);
  out.push('');
  fs.writeFileSync(`${envFile}.bak-${stamp()}`, raw, { mode: 0o600 });
  writeAtomic(envFile, out.join('\n'));
  return true;
}

// ---------- keputusan dari panel ----------
function readDecisions(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw.decisions) ? raw.decisions : [];
  } catch {
    return [];
  }
}

module.exports = {
  hashToken, newToken, tokenPrefix, normalisasiNomor,
  readClients, addClient, upsertClient, readAccountsRaw, updateAccounts, addRegisteredApp, readDecisions
};
