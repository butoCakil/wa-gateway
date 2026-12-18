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
            cpu: p.monit ? p.monit.cpu || 0 : 0,
            outLog: (p.pm2_env && p.pm2_env.pm_out_log_path) || null,
            errLog: (p.pm2_env && p.pm2_env.pm_err_log_path) || null
          }))
        );
      } catch {
        resolve(null);
      }
    });
  });
}

// Daftar proses dipakai banyak halaman (banner "perlu restart", Ringkasan, Kontrol);
// simpan sebentar supaya tidak memanggil `pm2 jlist` tiap permintaan.
let pm2Cache = { at: 0, value: null };
async function pm2ListCached(ttlMs = 8000) {
  if (Date.now() - pm2Cache.at < ttlMs) return pm2Cache.value;
  const value = await pm2List();
  pm2Cache = { at: Date.now(), value };
  return value;
}

/**
 * Baca N baris terakhir sebuah berkas log, dirapikan dan DISAMARKAN: token pada
 * URL/header dan deretan heksadesimal panjang (token, ID) diganti, supaya log
 * aman ditampilkan/di-screenshot. Baris JSON (pino) diubah menjadi satu baris
 * "waktu LEVEL pesan {rincian}".
 */
const LEVELS = { 10: 'TRACE', 20: 'DEBUG', 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL' };
function maskSecrets(text) {
  return String(text)
    .replace(/([?&](?:token|key|secret|apikey|api_key|password)=)[^&\s"']+/gi, '$1[disamarkan]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi, '$1[disamarkan]')
    .replace(/\b[a-f0-9]{32,}\b(?!\.[a-z0-9])/gi, '[disamarkan]');
}
function tailLog(file, maxLines = 100) {
  if (!file) return { ok: false, msg: 'Lokasi log proses ini tidak diketahui' };
  try {
    const st = fs.statSync(file);
    const size = Math.min(st.size, 128 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, st.size - size);
    fs.closeSync(fd);
    let lines = buf.toString('utf8').split('\n');
    if (st.size > size) lines = lines.slice(1); // baris pertama bisa terpotong
    lines = lines.filter((l) => l.trim()).slice(-maxLines).map((l) => {
      try {
        const j = JSON.parse(l);
        if (j && typeof j === 'object' && j.msg !== undefined) {
          const { level, time, msg, pid, hostname, ...rest } = j;
          const t = time ? new Date(time).toLocaleString('id-ID') : '';
          const extra = Object.keys(rest).length ? ' ' + JSON.stringify(rest) : '';
          return `${t} ${LEVELS[level] || level} ${msg}${extra}`;
        }
      } catch { /* bukan JSON */ }
      return l;
    });
    return { ok: true, lines: lines.map(maskSecrets), file: path.basename(file), size: st.size };
  } catch (err) {
    return { ok: false, msg: err.code === 'ENOENT' ? 'Berkas log belum ada' : err.message };
  }
}

function pm2Restart(name, allowed) {
  return new Promise((resolve) => {
    if (!allowed.includes(name)) return resolve({ ok: false, msg: `Proses ${name} tidak diizinkan` });
    pm2Cache = { at: 0, value: null };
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
 * Definisi ada di registry.js (satu sumber untuk halaman Konfigurasi).
 * Kunci di luar daftar edit TIDAK bisa disunting lewat panel — termasuk
 * kredensial dan lokasi berkas. Batas min/max dipilih agar nilai yang jelas
 * merusak ditolak sebelum sempat tersimpan.
 */
const registry = require('./registry');
const EDITABLE = registry.editableFor('gateway');

/** Validasi satu nilai terhadap definisinya (int / bool). */
function validateDef(def, raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (def.type === 'int') {
    if (!/^-?\d+$/.test(s)) return { ok: false, msg: `${def.label}: harus berupa angka` };
    const n = parseInt(s, 10);
    if (n < def.min || n > def.max) {
      return { ok: false, msg: `${def.label}: nilai harus antara ${def.min} dan ${def.max}` };
    }
    return { ok: true, value: String(n) };
  }
  if (def.type === 'bool') {
    if (s !== '0' && s !== '1') return { ok: false, msg: `${def.label}: harus 0 atau 1` };
    return { ok: true, value: s };
  }
  return { ok: false, msg: `${def.label}: jenis nilai tidak bisa diubah dari panel` };
}

function validateValue(key, raw, allowed = EDITABLE) {
  const def = allowed[key];
  if (!def) return { ok: false, msg: `Pengaturan ${key} tidak bisa diubah dari panel` };
  return validateDef(def, raw);
}

// ---------- Penulisan .env yang aman ----------
/**
 * Menulis beberapa kunci sekaligus. Baris yang sudah ada diganti di tempatnya
 * (komentar dan urutan berkas terjaga); kunci baru ditambahkan di akhir.
 */
function writeEnvValues(envPath, pairs, allowed = EDITABLE) {
  const keys = Object.keys(pairs);
  if (!keys.length) return { ok: false, msg: 'Tidak ada yang diubah' };

  for (const k of keys) if (!allowed[k]) return { ok: false, msg: `Kunci ${k} tidak diizinkan` };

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
    // Buang baris kosong di ujung supaya kunci baru tidak terpisah oleh baris kosong,
    // dan pastikan berkas diakhiri baris baru (agar `echo >> .env` tidak menyambung).
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    for (const k of sisa) out.push(`${k}=${pairs[k]}`);
    out.push('');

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
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    for (const k of sisa) out.push(`${k}=${nilai[k]}`);
    out.push('');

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
  pm2List, pm2ListCached, pm2Restart, tailLog, maskSecrets,
  readEnvValue, readEnvAll,
  EDITABLE, validateDef, validateValue, writeEnvValues,
  readApps, writeApps, APP_NAME_RE, generateToken
};
