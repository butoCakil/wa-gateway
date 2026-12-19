const fs = require('fs');
const apistore = require('./apistore');

/**
 * Berkas daftar nomor WhatsApp gateway (accounts.json, multi-nomor).
 * Gateway membacanya ulang otomatis saat berubah; panel yang menulis.
 *
 *   {
 *     "admin": { "enabled": true, "phone": "62812..." },     // pemberitahuan ke nomor Benny
 *     "accounts": [
 *       { "id": "toko-budi", "label": "Toko Budi", "phone": "62857...",
 *         "status": "active", "apps": ["api/toko-budi"],
 *         "admins": [ { "phone": "62813...", "confirmed": false } ] }
 *     ]
 *   }
 *
 * Nomor bawaan (ACCOUNT_ID di .env gateway) tidak perlu tercantum: app yang
 * tidak tercantum di akun mana pun memakai nomor bawaan.
 */

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const STATUSES = ['active', 'linking', 'disabled', 'pending', 'logged_out'];
const MAX_ADMINS = 2;

function baca(file) {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    raw = {};
  }
  const admin = raw.admin && typeof raw.admin === 'object' ? raw.admin : {};
  const accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
  return {
    admin: { enabled: admin.enabled === true, phone: String(admin.phone || '') },
    accounts: accounts.filter((a) => a && ID_RE.test(String(a.id || ''))).map((a) => ({
      ...a,
      label: String(a.label || a.id),
      phone: String(a.phone || ''),
      status: STATUSES.includes(a.status) ? a.status : 'pending',
      apps: Array.isArray(a.apps) ? a.apps.map(String) : [],
      admins: Array.isArray(a.admins) ? a.admins.filter((x) => x && x.phone).slice(0, MAX_ADMINS) : []
    }))
  };
}

function simpan(file, data) {
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
    apistore.tulisBerkas(file, data);
    return { ok: true };
  } catch (err) {
    return { ok: false, msg: err.message };
  }
}

/** Id akun pemakai sebuah app (null = nomor bawaan). */
function akunApp(data, app) {
  const a = data.accounts.find((x) => x.apps.includes(app));
  return a ? a.id : null;
}

/** Pindahkan app ke akun `id` (null/'' = nomor bawaan). Mengubah `data`. */
function setAkunApp(data, app, id) {
  for (const a of data.accounts) a.apps = a.apps.filter((x) => x !== app);
  if (!id) return true;
  const a = data.accounts.find((x) => x.id === id);
  if (!a) return false;
  a.apps.push(app);
  return true;
}

/** Ganti nama app di semua akun (mis. klien dihapus -> dibuang). */
function buangApp(data, app) {
  for (const a of data.accounts) a.apps = a.apps.filter((x) => x !== app);
}

/** Daftar nomor admin dari isian bebas: maks 2, diseragamkan 62xxx. Status konfirmasi lama dipertahankan. */
function parseAdmins(text, lama = []) {
  const nomor = String(text || '').split(/[\s,;]+/).map(apistore.normalisasiNomor).filter(Boolean);
  const unik = [...new Set(nomor)];
  if (unik.length > MAX_ADMINS) return { ok: false, msg: `Nomor admin maksimal ${MAX_ADMINS}` };
  return {
    ok: true,
    admins: unik.map((p) => {
      const old = lama.find((x) => x.phone === p);
      return { phone: p, confirmed: !!(old && old.confirmed) };
    })
  };
}

module.exports = { baca, simpan, akunApp, setAkunApp, buangApp, parseAdmins, ID_RE, STATUSES, MAX_ADMINS };
