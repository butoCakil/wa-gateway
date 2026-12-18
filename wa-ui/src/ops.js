const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Operasi sistem panel: daftar proses PM2, restart, dan penyuntingan .env gateway.
 *
 * Prinsip keamanan penyuntingan .env:
 *  - Hanya kunci dalam DAFTAR IZIN yang boleh diubah. Kunci seperti MQTT_PASSWORD,
 *    DB_PATH, dan AUTH_DIR SENGAJA tidak bisa disentuh dari panel: salah nilai pada
 *    ketiganya membuat gateway gagal start atau kehilangan session WhatsApp.
 *  - Setiap nilai divalidasi sesuai jenisnya sebelum ditulis.
 *  - Berkas dicadangkan sebelum diubah, dan ditulis secara atomik (tulis sementara
 *    lalu rename) supaya .env tidak pernah setengah tertulis kalau proses terputus.
 */

function pm2List() {
  return new Promise((resolve) => {
    execFile('pm2', ['jlist'], { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const list = JSON.parse(stdout);
        resolve(
          list.map((p) => ({
            name: p.name,
            status: (p.pm2_env && p.pm2_env.status) || 'unknown',
            restarts: (p.pm2_env && p.pm2_env.restart_time) || 0,
            uptimeMs: p.pm2_env && p.pm2_env.pm_uptime ? Date.now() - p.pm2_env.pm_uptime : 0,
            memMb: p.monit ? Math.round((p.monit.memory || 0) / 1048576) : 0,
            cpu: p.monit ? p.monit.cpu || 0 : 0
          }))
        );
      } catch {
        resolve(null);
      }
    });
  });
}

function pm2Restart(name, allowed) {
  return new Promise((resolve) => {
    if (!allowed.includes(name)) return resolve({ ok: false, msg: `Proses ${name} tidak diizinkan` });
    execFile('pm2', ['restart', name, '--update-env'], { timeout: 45000 }, (err, stdout, stderr) => {
      if (err) return resolve({ ok: false, msg: (stderr || err.message).slice(0, 300) });
      resolve({ ok: true, msg: `${name} dijalankan ulang` });
    });
  });
}

// ---------- Pembacaan .env ----------
function readEnvValue(envPath, key) {
  try {
    const line = fs
      .readFileSync(envPath, 'utf8')
      .split('\n')
      .find((l) => l.trim().startsWith(`${key}=`));
    return line ? line.split('=').slice(1).join('=').trim() : null;
  } catch {
    return null;
  }
}

function readEnvAll(envPath) {
  const out = {};
  try {
    for (const l of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const t = l.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i > 0) out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    }
  } catch { /* biarkan kosong */ }
  return out;
}

// ---------- Daftar pengaturan yang boleh diubah dari panel ----------
/**
 * Kunci di luar daftar ini TIDAK bisa disunting lewat panel — termasuk kredensial
 * dan lokasi berkas. Batas min/max dipilih agar nilai yang jelas merusak ditolak
 * sebelum sempat tersimpan.
 */
const EDITABLE = {
  WARMUP_DAILY_LIMIT: {
    label: 'Batas kirim harian',
    type: 'int', min: 0, max: 100000,
    help: 'Total pesan terkirim per hari untuk semua aplikasi. 0 = tanpa batas. ' +
          'Ini pengaman terhadap bug (mis. loop pengiriman), bukan aturan anti-blokir. ' +
          'Setel jauh di atas pemakaian wajar; jangan disetel 0.'
  },
  RATE_LIMIT_PER_MINUTE: {
    label: 'Batas pesan per nomor / menit',
    type: 'int', min: 1, max: 60,
    help: 'Maksimal pesan ke SATU nomor dalam 60 detik. Menahan balasan beruntun ' +
          'yang terlihat seperti bot. Naikkan hanya kalau ada alasan jelas.'
  },
  SEND_DELAY_MIN_MS: {
    label: 'Jeda antar pesan — minimum (ms)',
    type: 'int', min: 0, max: 60000,
    help: 'Jeda acak sebelum tiap pengiriman, meniru pola waktu manusia.'
  },
  SEND_DELAY_MAX_MS: {
    label: 'Jeda antar pesan — maksimum (ms)',
    type: 'int', min: 0, max: 60000,
    help: 'Harus lebih besar atau sama dengan nilai minimum.'
  },
  SESSION_TTL_MINUTES: {
    label: 'Masa aktif sesi aplikasi (menit)',
    type: 'int', min: 0, max: 1440,
    help: '0 = sesi menetap, tidak pernah kedaluwarsa (bawaan). Angka lain = berapa menit ' +
          'sebuah nomor tetap terhubung ke aplikasi yang sama sebelum ditanya ulang. ' +
          'Pengguna bisa berpindah kapan saja dengan /app.'
  },
  MENU_TTL_MINUTES: {
    label: 'Masa berlaku menu pilihan (menit)',
    type: 'int', min: 1, max: 120,
    help: 'Batas waktu menjawab menu pilihan aplikasi sebelum dibatalkan otomatis.'
  },
  ROUTE_QUERY_TIMEOUT_MS: {
    label: 'Batas tunggu jawaban aplikasi (ms)',
    type: 'int', min: 500, max: 15000,
    help: 'Berapa lama gateway menunggu aplikasi menjawab "nomor ini milik kami?". ' +
          'Terlalu pendek membuat menu muncul tanpa perlu; terlalu panjang membuat ' +
          'pengguna menunggu.'
  }
};

function validateValue(key, raw) {
  const def = EDITABLE[key];
  if (!def) return { ok: false, msg: `Pengaturan ${key} tidak bisa diubah dari panel` };
  const s = String(raw == null ? '' : raw).trim();
  if (def.type === 'int') {
    if (!/^-?\d+$/.test(s)) return { ok: false, msg: `${def.label}: harus berupa angka` };
    const n = parseInt(s, 10);
    if (n < def.min || n > def.max) {
      return { ok: false, msg: `${def.label}: nilai harus antara ${def.min} dan ${def.max}` };
    }
    return { ok: true, value: String(n) };
  }
  return { ok: true, value: s };
}

/** Simpan batas kirim harian (dipakai form di halaman Kontrol). */
function writeDailyLimit(envPath, raw) {
  const v = validateValue('WARMUP_DAILY_LIMIT', raw);
  if (!v.ok) return v;
  return writeEnvValues(envPath, { WARMUP_DAILY_LIMIT: v.value });
}

// ---------- Penulisan .env yang aman ----------
/**
 * Menulis beberapa kunci sekaligus. Baris yang sudah ada diganti di tempatnya
 * (komentar dan urutan berkas terjaga); kunci baru ditambahkan di akhir.
 */
function writeEnvValues(envPath, pairs) {
  const keys = Object.keys(pairs);
  if (!keys.length) return { ok: false, msg: 'Tidak ada yang diubah' };

  for (const k of keys) if (!EDITABLE[k]) return { ok: false, msg: `Kunci ${k} tidak diizinkan` };

  try {
    const raw = fs.readFileSync(envPath, 'utf8');

    // Cadangkan sebelum menyentuh apa pun
    const backup = `${envPath}.bak-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}`;
    fs.writeFileSync(backup, raw, { mode: 0o600 });

    const lines = raw.split('\n');
    const sisa = new Set(keys);
    const out = lines.map((l) => {
      const t = l.trim();
      if (!t || t.startsWith('#')) return l;
      const i = t.indexOf('=');
      if (i <= 0) return l;
      const k = t.slice(0, i).trim();
      if (sisa.has(k)) {
        sisa.delete(k);
        return `${k}=${pairs[k]}`;
      }
      return l;
    });
    for (const k of sisa) out.push(`${k}=${pairs[k]}`);

    // Tulis atomik: berkas sementara lalu rename, supaya .env tidak pernah
    // dalam keadaan setengah tertulis kalau proses terhenti di tengah.
    const tmp = path.join(path.dirname(envPath), `.env.tmp-${process.pid}`);
    fs.writeFileSync(tmp, out.join('\n'), { mode: 0o600 });
    fs.renameSync(tmp, envPath);

    return { ok: true, msg: `${keys.length} pengaturan disimpan`, backup: path.basename(backup) };
  } catch (err) {
    return { ok: false, msg: err.message };
  }
}

// ---------- Manajemen aplikasi ----------
/**
 * Nama app menjadi bagian dari topic MQTT. Satu tingkat bersarang diizinkan
 * (`api/presensi`) supaya klien API bisa terdaftar dengan nama aslinya sambil
 * tetap tercakup satu aturan ACL: `wa/inbound/api/+`.
 */
const APP_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,31}(\/[a-z0-9][a-z0-9_-]{1,31})?$/;

function readApps(envPath) {
  const raw = readEnvValue(envPath, 'REGISTERED_APPS') || '';
  const names = raw.split(',').map((s) => s.trim()).filter(Boolean);
  let labels = {};
  try {
    labels = JSON.parse(readEnvValue(envPath, 'APP_LABELS_JSON') || '{}');
  } catch { labels = {}; }
  return names.map((n) => ({ name: n, label: labels[n] || n }));
}

function writeApps(envPath, apps) {
  // Nama aplikasi menjadi bagian dari topic MQTT, jadi formatnya dibatasi ketat.
  for (const a of apps) {
    if (!APP_NAME_RE.test(a.name)) {
      return {
        ok: false,
        msg: `Nama "${a.name}" tidak valid. Gunakan huruf kecil, angka, - atau _ (2–32 karakter).`
      };
    }
  }
  const names = apps.map((a) => a.name);
  if (new Set(names).size !== names.length) return { ok: false, msg: 'Ada nama aplikasi yang sama' };

  const labels = {};
  for (const a of apps) labels[a.name] = (a.label || a.name).slice(0, 60);

  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    const backup = `${envPath}.bak-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}`;
    fs.writeFileSync(backup, raw, { mode: 0o600 });

    const sisa = new Set(['REGISTERED_APPS', 'APP_LABELS_JSON']);
    const nilai = {
      REGISTERED_APPS: names.join(','),
      APP_LABELS_JSON: JSON.stringify(labels)
    };
    const out = raw.split('\n').map((l) => {
      const t = l.trim();
      if (!t || t.startsWith('#')) return l;
      const i = t.indexOf('=');
      if (i <= 0) return l;
      const k = t.slice(0, i).trim();
      if (sisa.has(k)) { sisa.delete(k); return `${k}=${nilai[k]}`; }
      return l;
    });
    for (const k of sisa) out.push(`${k}=${nilai[k]}`);

    const tmp = path.join(path.dirname(envPath), `.env.tmp-${process.pid}`);
    fs.writeFileSync(tmp, out.join('\n'), { mode: 0o600 });
    fs.renameSync(tmp, envPath);
    return { ok: true, msg: 'Daftar aplikasi disimpan' };
  } catch (err) {
    return { ok: false, msg: err.message };
  }
}

/** Token acak untuk aplikasi baru. HEX, bukan base64: aman di query string. */
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// ---------- Klien API (dipakai bersama wa-api lewat clients.json) ----------
const apistore = require('./apistore');

const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

function bacaKlien(file) {
  return apistore.bacaBerkas(file).clients;
}

/**
 * Menyimpan daftar klien. Berkas ditulis atomik dan dicadangkan, karena
 * wa-api membacanya terus-menerus — berkas rusak berarti seluruh integrasi mati.
 */
function simpanKlien(file, clients) {
  try {
    if (fs.existsSync(file)) {
      const cadangan = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}`;
      fs.copyFileSync(file, cadangan);
    }
    apistore.tulisBerkas(file, { clients });
    return { ok: true };
  } catch (err) {
    return { ok: false, msg: err.message };
  }
}

// Format 'fonnte_like' HANYA untuk migrasi klien dari bridge khusus
// (kitaCatat, AdaptLearn) — aplikasi itu mendeteksi Whacenter lewat
// isset($data['from']), jadi payload generik wa-api (yang menyertakan
// 'from') akan salah tafsir. 'generic' adalah pilihan yang benar untuk
// SEMUA klien baru.
const PAYLOAD_FORMATS = ['generic', 'fonnte_like'];

function validasiKlien({ id, label, numbers, webhook_url, route_check_url, payload_format }) {
  if (!CLIENT_ID_RE.test(String(id || ''))) {
    return { ok: false, msg: 'ID aplikasi: huruf kecil, angka, - atau _ (2–32 karakter)' };
  }
  if (!String(label || '').trim()) return { ok: false, msg: 'Nama tampilan wajib diisi' };

  for (const u of [webhook_url, route_check_url]) {
    if (u && !/^https?:\/\//.test(u)) {
      return { ok: false, msg: 'URL harus diawali http:// atau https://' };
    }
  }
  const format = String(payload_format || 'generic').trim();
  if (!PAYLOAD_FORMATS.includes(format)) {
    return { ok: false, msg: `Format payload tidak dikenal: ${format}` };
  }
  const nomor = String(numbers || '')
    .split(/[\s,;]+/).map(apistore.normalisasiNomor).filter(Boolean);
  for (const n of nomor) {
    if (n.length < 10 || n.length > 15) return { ok: false, msg: `Nomor "${n}" tidak masuk akal panjangnya` };
  }
  return { ok: true, numbers: nomor, payload_format: format };
}

module.exports = {
  bacaKlien, simpanKlien, validasiKlien, CLIENT_ID_RE, PAYLOAD_FORMATS,
  hashToken: apistore.hashToken,
  newApiToken: apistore.newToken,
  tokenPrefix: apistore.tokenPrefix,
  normalisasiNomor: apistore.normalisasiNomor,
  pm2List, pm2Restart,
  readEnvValue, readEnvAll,
  EDITABLE, validateValue, writeEnvValues, writeDailyLimit,
  readApps, writeApps, APP_NAME_RE, generateToken
};
