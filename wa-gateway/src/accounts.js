const fs = require('fs');
const path = require('path');

/**
 * Daftar akun WhatsApp (nomor gateway) dari berkas JSON, bawaan `accounts.json`
 * di folder gateway (ubah lewat ACCOUNTS_FILE). Polanya sama dengan
 * clients.json wa-api: panel menulis, gateway membaca ulang otomatis saat
 * berkas berubah, TANPA restart.
 *
 *   {
 *     "accounts": [
 *       { "id": "toko-budi", "phone": "62857xxxx", "label": "Toko Budi",
 *         "status": "active", "apps": ["api/toko-budi"] }
 *     ]
 *   }
 *
 * - Akun bawaan (ACCOUNT_ID, folder AUTH_DIR) selalu berjalan walau berkas
 *   tidak ada. Entri berid sama dengan ACCOUNT_ID hanya dipakai untuk
 *   phone/label/apps-nya.
 * - `apps`: nama app (topik) yang memakai nomor ini, mis. `kitacatat` atau
 *   `api/<id klien>`. App yang tidak tercantum di akun mana pun memakai akun bawaan.
 * - `status`: hanya `active` dan `linking` yang dijalankan. `pending`,
 *   `disabled`, `logged_out` tidak dijalankan; app-nya gagal `account_offline`.
 */

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const RUN_STATUSES = new Set(['active', 'linking']);

function digits(s) {
  return String(s || '').replace(/\D/g, '');
}

/** Baca & bersihkan berkas. Berkas hilang = daftar kosong; berkas rusak = null (pakai data lama). */
function readAccountsFile(file, log) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    log.error({ file, err: err.message }, 'accounts.json tidak bisa dibaca');
    return null;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    log.error({ file, err: err.message }, 'accounts.json bukan JSON valid — daftar akun lama tetap dipakai');
    return null;
  }
  const list = Array.isArray(data && data.accounts) ? data.accounts : [];
  const seen = new Set();
  const out = [];
  for (const a of list) {
    if (!a || !ID_RE.test(String(a.id || ''))) {
      log.warn({ id: a && a.id }, 'Akun dengan id tidak valid diabaikan');
      continue;
    }
    if (seen.has(a.id)) {
      log.warn({ id: a.id }, 'Id akun ganda diabaikan');
      continue;
    }
    seen.add(a.id);
    out.push({
      id: a.id,
      phone: digits(a.phone) || null,
      label: typeof a.label === 'string' ? a.label.slice(0, 60) : a.id,
      status: typeof a.status === 'string' ? a.status : 'pending',
      apps: Array.isArray(a.apps) ? a.apps.map((x) => String(x).trim()).filter(Boolean) : [],
      // Admin aplikasi mitra (maks 2): hanya yang sudah konfirmasi dikirimi pemberitahuan.
      admins: Array.isArray(a.admins)
        ? a.admins.filter((x) => x && digits(x.phone)).slice(0, 2)
            .map((x) => ({ phone: digits(x.phone), confirmed: x.confirmed === true }))
        : []
    });
  }
  return out;
}

/** Pengaturan pemberitahuan ke nomor Benny: { enabled, phone } (phone digit saja, '' bila kosong). */
function readAdmin(file) {
  try {
    const a = (JSON.parse(fs.readFileSync(file, 'utf8')) || {}).admin || {};
    return { enabled: a.enabled === true, phone: digits(a.phone) };
  } catch {
    return { enabled: false, phone: '' };
  }
}

/**
 * @param {object} p
 * @param {string} p.file              - lokasi accounts.json
 * @param {string} p.defaultAccountId  - ACCOUNT_ID
 * @param {object} p.log
 */
function createAccountRegistry({ file, defaultAccountId, log }) {
  let accounts = readAccountsFile(file, log) || [];
  let admin = readAdmin(file);

  function warnAppConflicts() {
    const owner = new Map();
    for (const a of accounts) {
      for (const app of a.apps) {
        if (owner.has(app) && owner.get(app) !== a.id) {
          log.warn({ app, akun: [owner.get(app), a.id] }, 'App tercantum di dua akun — yang pertama dipakai');
        } else owner.set(app, a.id);
      }
    }
  }
  warnAppConflicts();

  /** Akun pemilik sebuah nama app; tidak tercantum = akun bawaan. */
  function accountOfApp(name) {
    const a = accounts.find((x) => x.apps.includes(name));
    return a ? a.id : defaultAccountId;
  }

  /**
   * Akun untuk pesan keluar dari topik `appName`. Klien wa-api mengirim lewat
   * topik `api` dengan `client_id`, jadi `api/<client_id>` diperiksa lebih dulu.
   */
  function accountForOutbound(appName, clientId) {
    if (clientId) {
      const a = accounts.find((x) => x.apps.includes(`${appName}/${clientId}`));
      if (a) return a.id;
    }
    return accountOfApp(appName);
  }

  function get(id) {
    return accounts.find((a) => a.id === id) || null;
  }

  /** Akun (selain bawaan) yang perlu dijalankan sekarang. */
  function runnable() {
    return accounts.filter((a) => a.id !== defaultAccountId && RUN_STATUSES.has(a.status));
  }

  /** Nomor-nomor gateway yang tercatat (digit), untuk mengabaikan pesan antar-nomor sendiri. */
  function phones() {
    return accounts.map((a) => a.phone).filter(Boolean);
  }

  /** Pantau berkas; panggil onChange() setelah daftar dimuat ulang. */
  function watch(onChange, intervalMs = 2000) {
    fs.watchFile(file, { interval: intervalMs }, (cur, prev) => {
      if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size) return;
      const next = readAccountsFile(file, log);
      if (next === null) return;
      accounts = next;
      admin = readAdmin(file);
      warnAppConflicts();
      log.info({ file, jumlah: accounts.length }, 'accounts.json dimuat ulang');
      try {
        onChange();
      } catch (err) {
        log.error({ err: err.message }, 'Gagal menerapkan accounts.json');
      }
    });
  }

  /** Muat ulang sekarang (setelah gateway sendiri menulis accounts.json). */
  function reload() {
    const next = readAccountsFile(file, log);
    if (next === null) return false;
    accounts = next;
    admin = readAdmin(file);
    warnAppConflicts();
    return true;
  }

  return {
    accountOfApp, accountForOutbound, get, runnable, phones, watch, reload,
    admin: () => ({ ...admin }),
    list: () => accounts.slice()
  };
}

module.exports = { createAccountRegistry, readAccountsFile, readAdmin, digits };
