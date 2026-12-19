const Database = require('better-sqlite3');

/**
 * Akses BACA-SAJA ke database gateway. Sengaja readonly: panel tidak boleh
 * mengubah data operasional gateway. Gateway memakai WAL, jadi pembacaan
 * bersamaan aman tanpa mengganggu penulisan.
 */
let db = null;

function open(dbPath) {
  db = new Database(dbPath, { readonly: true, fileMustExist: true });
  return db;
}

function q(sql, params = []) {
  try {
    return db.prepare(sql).all(params);
  } catch (err) {
    return { error: err.message };
  }
}
function one(sql, params = []) {
  try {
    return db.prepare(sql).get(params);
  } catch {
    return null;
  }
}

/**
 * Awal "hari ini" menurut zona waktu operator. created_at di message_log
 * disimpan UTC (CURRENT_TIMESTAMP), sedangkan batas harian gateway harus
 * berganti pada tengah malam lokal. Offset (jam dari UTC) dibaca dari
 * DAY_UTC_OFFSET_HOURS; bawaan 7 (WIB). Nilai harus sama dengan di gateway.
 */
function dayOffsetHours() {
  const n = parseInt(process.env.DAY_UTC_OFFSET_HOURS || '', 10);
  return Number.isFinite(n) && n >= -12 && n <= 14 ? n : 7;
}
const startOfToday = () => {
  const h = dayOffsetHours();
  return `datetime('now','${h >= 0 ? '+' : ''}${h} hours','start of day','${-h >= 0 ? '+' : ''}${-h} hours')`;
};
const localDate = (col) => {
  const h = dayOffsetHours();
  return `date(${col},'${h >= 0 ? '+' : ''}${h} hours')`;
};

const stats = () => ({
  sentToday: (one(
    `SELECT COUNT(*) c FROM message_log WHERE direction='outbound' AND status='sent' AND created_at >= ${startOfToday()}`
  ) || {}).c || 0,
  failedToday: (one(
    `SELECT COUNT(*) c FROM message_log WHERE direction='outbound' AND status LIKE 'failed:%' AND created_at >= ${startOfToday()}`
  ) || {}).c || 0,
  inToday: (one(
    `SELECT COUNT(*) c FROM message_log WHERE direction='inbound' AND created_at >= ${startOfToday()}`
  ) || {}).c || 0,
  contacts: (one('SELECT COUNT(*) c FROM identity_map') || {}).c || 0,
  activeSessions: (one(
    // sessions.last_activity_at ditulis gateway dalam format ISO ('...T...Z'), jadi
    // pembandingnya juga harus ISO; format datetime() SQLite (spasi) membuat
    // semua sesi pada tanggal UTC yang sama ikut terhitung.
    "SELECT COUNT(*) c FROM sessions WHERE active_app IS NOT NULL AND last_activity_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 minutes')"
  ) || {}).c || 0,
  totalOut: (one("SELECT COUNT(*) c FROM message_log WHERE direction='outbound'") || {}).c || 0
});

/**
 * Kolom client_id/error ditambahkan gateway lewat migrasi (Des 2026). Panel
 * membuka database read-only dan bisa berjalan sebelum gateway di-restart,
 * jadi keberadaan kolom dicek dulu; selama belum ada, nilainya NULL.
 */
let knownCols = [];
function hasCol(name) {
  if (!knownCols.includes(name)) {
    try {
      knownCols = db.prepare('PRAGMA table_info(message_log)').all().map((c) => c.name);
    } catch { knownCols = []; }
  }
  return knownCols.includes(name);
}

// Nama / nomor asli untuk sebuah tujuan, dicocokkan lewat LID atau nomor telepon.
const MATCH_IDENTITY = `(im.lid = m.phone_number OR im.real_phone =
  CASE WHEN instr(m.phone_number,'@') > 0 THEN substr(m.phone_number,1,instr(m.phone_number,'@')-1) ELSE m.phone_number END)`;

/** Pesan terbaru. opts: { filter: all|in|out|fail, client, q } */
const messages = (limit = 100, opts = {}) => {
  const o = typeof opts === 'string' ? { filter: opts } : opts;
  const where = [];
  const params = [];
  if (o.filter === 'in') where.push("m.direction='inbound'");
  else if (o.filter === 'fwd') where.push("m.direction='forward'");
  else if (o.filter === 'out') where.push("m.direction='outbound'");
  else if (o.filter === 'fail') where.push("m.status LIKE 'failed:%'");
  if (o.filter !== 'fwd') where.push("m.direction != 'forward'"); // baris penerusan hanya untuk statistik
  if (o.client && hasCol('client_id')) { where.push('m.client_id = ?'); params.push(o.client); }
  if (o.account && hasCol('account_id')) { where.push('m.account_id = ?'); params.push(o.account); }
  if (o.q) {
    where.push(`(m.phone_number LIKE ? OR EXISTS (SELECT 1 FROM identity_map im WHERE ${MATCH_IDENTITY}
      AND (im.push_name LIKE ? OR im.real_phone LIKE ?)))`);
    const like = `%${String(o.q).replace(/[%_]/g, '')}%`;
    params.push(like, like, like);
  }
  const clientCol = hasCol('client_id') ? 'm.client_id' : 'NULL';
  const errorCol = hasCol('error') ? 'm.error' : 'NULL';
  return q(
    `SELECT m.id, m.direction, m.phone_number, m.app_name, m.status, m.created_at,
            ${clientCol} AS client_id, ${errorCol} AS error,
            (SELECT im.push_name FROM identity_map im WHERE ${MATCH_IDENTITY} ORDER BY im.last_seen_at DESC LIMIT 1) AS push_name,
            (SELECT im.real_phone FROM identity_map im WHERE ${MATCH_IDENTITY} ORDER BY im.last_seen_at DESC LIMIT 1) AS real_phone
     FROM message_log m ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY m.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, o.offset || 0]
  );
};

/** Daftar klien wa-api yang pernah tercatat, untuk filter. */
const clientIds = () =>
  hasCol('client_id')
    ? q("SELECT DISTINCT client_id c FROM message_log WHERE client_id IS NOT NULL ORDER BY c").map((r) => r.c)
    : [];

/**
 * Kegagalan 7 hari dikelompokkan per penyebab, tujuan, dan klien — untuk
 * melacak sistem mana yang terus mengirim ke tujuan bermasalah.
 */
const failuresByTarget = () =>
  q(`SELECT m.status, m.phone_number, ${hasCol('client_id') ? 'm.client_id' : 'NULL'} AS client_id,
            COUNT(*) c, MIN(m.created_at) first_at, MAX(m.created_at) last_at,
            (SELECT im.push_name FROM identity_map im WHERE ${MATCH_IDENTITY} ORDER BY im.last_seen_at DESC LIMIT 1) AS push_name
     FROM message_log m
     WHERE m.status LIKE 'failed:%' AND m.created_at >= datetime('now','-7 days')
     GROUP BY m.status, m.phone_number, client_id
     ORDER BY c DESC, last_at DESC LIMIT 30`);

/** Tujuan yang gagal berulang (>= minCount) dalam jendela jam terakhir — untuk peringatan di Ringkasan. */
const repeatedFailures = (hours = 24, minCount = 3) =>
  q(`SELECT status, phone_number, ${hasCol('client_id') ? 'client_id' : 'NULL'} AS client_id, COUNT(*) c, MAX(created_at) last_at
     FROM message_log
     WHERE status LIKE 'failed:%' AND created_at >= datetime('now', ?)
     GROUP BY status, phone_number, client_id HAVING c >= ?
     ORDER BY c DESC`, [`-${parseInt(hours, 10)} hours`, minCount]);

/** extraLids: LID yang juga dianggap cocok (mis. yang catatannya memuat kata pencarian). */
const contacts = (limit = 100, search = '', extraLids = []) => {
  const lids = extraLids.slice(0, 200);
  const where = search
    ? `WHERE (im.real_phone LIKE ? OR im.push_name LIKE ? OR im.lid LIKE ?${lids.length ? ` OR im.lid IN (${lids.map(() => '?').join(',')})` : ''})`
    : '';
  const like = `%${String(search).replace(/[%_]/g, '')}%`;
  return q(`SELECT im.lid, im.real_phone, im.push_name, im.last_seen_at,
            s.active_app, s.last_activity_at,
            (SELECT COUNT(*) FROM message_log m WHERE m.phone_number = im.lid AND m.direction='inbound') masuk,
            (SELECT COUNT(*) FROM message_log m WHERE m.phone_number = im.lid AND m.direction='outbound' AND m.status='sent') keluar
     FROM identity_map im
     LEFT JOIN sessions s ON s.phone_number = im.lid
     ${where}
     ORDER BY im.last_seen_at DESC LIMIT ?`, search ? [like, like, like, ...lids, limit] : [limit]);
};

const contactExists = (lid) => !!one('SELECT 1 x FROM identity_map WHERE lid = ?', [lid]);

const failureBreakdown = () =>
  q(`SELECT status, COUNT(*) c FROM message_log
     WHERE status LIKE 'failed:%' AND created_at >= datetime('now','-7 days')
     GROUP BY status ORDER BY c DESC`);

const perApp = () =>
  // app_name kosong = pesan masuk yang belum dicatat app tujuannya; 'gateway' = pesan
  // sistem gateway sendiri (menu pilihan, pemberitahuan). Dilabeli agar tidak membingungkan.
  q(`SELECT CASE WHEN app_name IS NULL THEN 'Masuk (belum dirouting)'
                 WHEN app_name = 'gateway' THEN 'Pesan sistem gateway'
                 ELSE app_name END app,
            SUM(direction='inbound') masuk,
            SUM(direction='outbound' AND status='sent') keluar
     FROM message_log WHERE created_at >= datetime('now','-7 days')
     GROUP BY app ORDER BY (masuk+keluar) DESC`);

const dailyOut = () =>
  q(`SELECT ${localDate('created_at')} d, COUNT(*) c FROM message_log
     WHERE direction='outbound' AND status='sent' AND created_at >= datetime('now','-14 days')
     GROUP BY d ORDER BY d`);

/** Pesan tertahan di antrean gateway (tabel held_messages). */
const heldStats = () => {
  const r = one('SELECT COUNT(*) c, MIN(created_at) oldest FROM held_messages');
  return r ? { count: r.c || 0, oldest: r.oldest || null } : null;
};

/** Terkirim / gagal per klien wa-api, 7 hari — untuk tabel Integrasi. */
/** Pemakaian hari ini per nomor gateway (account_id): terkirim, gagal, masuk. */
const accountStatsToday = () => {
  if (!hasCol('account_id')) return {};
  const out = {};
  for (const r of q(`SELECT account_id a,
        SUM(direction='outbound' AND status='sent') terkirim,
        SUM(direction='outbound' AND status LIKE 'failed:%') gagal,
        SUM(direction='inbound') masuk
      FROM message_log WHERE created_at >= ${startOfToday()} GROUP BY account_id`)) {
    out[r.a] = { terkirim: r.terkirim || 0, gagal: r.gagal || 0, masuk: r.masuk || 0 };
  }
  return out;
};

/** Permintaan pendaftaran nomor mitra (tabel dibuat gateway; kosong bila gateway belum dimigrasi). */
const registrations = () => {
  const rows = q(`SELECT id, code, jid, phone, step, answers, status, account_id, note, created_at, updated_at
                    FROM registrations ORDER BY id DESC LIMIT 100`);
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => {
    let answers = {};
    try { answers = JSON.parse(r.answers || '{}'); } catch { /* biarkan kosong */ }
    return { ...r, answers };
  });
};

const clientStats = () => {
  if (!hasCol('client_id')) return {};
  const rows = q(`SELECT client_id, SUM(status='sent') ok, SUM(status LIKE 'failed:%') gagal
                  FROM message_log WHERE direction='outbound' AND client_id IS NOT NULL
                    AND created_at >= datetime('now','-7 days') GROUP BY client_id`);
  return Array.isArray(rows) ? Object.fromEntries(rows.map((r) => [r.client_id, r])) : {};
};


/**
 * Deret waktu untuk grafik Ringkasan. range: '24j' (24 jam, per jam) atau '14h'
 * (14 hari, per hari); keduanya memakai zona waktu operator (DAY_UTC_OFFSET_HOURS).
 * app: '' = semua, '_none' = pesan masuk belum dirouting, selain itu = nama app.
 * Mengembalikan semua keranjang waktu (yang kosong bernilai 0) agar grafiknya utuh.
 */
function appFilter(app) {
  if (!app) return { sql: '', params: [] };
  if (app === '_none') return { sql: ' AND app_name IS NULL', params: [] };
  return { sql: ' AND app_name = ?', params: [app] };
}
const pad2 = (n) => String(n).padStart(2, '0');
const isoLocal = (ms) => new Date(ms).toISOString();

/**
 * Garis rata-rata untuk grafik: nilai rata-rata TIAP TITIK sumbu X.
 *  - grafik 24 jam: rata-rata tiap jam dalam sehari, dari 14 hari penuh sebelum hari ini;
 *  - grafik 14 hari: rata-rata tiap hari dalam pekan (Sen..Min), dari 8 pekan penuh sebelum hari ini.
 * Hari yang belum berjalan (hari ini) tidak ikut agar rata-rata tidak turun karena data belum lengkap.
 * Bila data baru ada sejak N hari, pembaginya N (bukan seluruh jendela).
 * Mengembalikan { masuk:[], keluar:[], gagal:[], note } sejajar dengan keys.
 */
function baseline(hourly, keys, app) {
  const off = dayOffsetHours();
  const sg = (n) => `${n >= 0 ? '+' : ''}${n}`;
  const days = hourly ? 14 : 56;
  const win = one(`SELECT datetime('now','${sg(off)} hours','start of day','-${days} days','${sg(-off)} hours') s,
                          datetime('now','${sg(off)} hours','start of day','${sg(-off)} hours') e`);
  const zero = () => keys.map(() => 0);
  const empty = { masuk: zero(), keluar: zero(), gagal: zero(),
    note: hourly ? 'rata-rata tiap jam, dari 14 hari sebelumnya' : 'rata-rata tiap hari dalam pekan, dari 8 pekan sebelumnya' };
  if (!win) return empty;
  const f = appFilter(app);
  const bucket = hourly
    ? `strftime('%H', created_at,'${sg(off)} hours')`
    : `date(created_at,'${sg(off)} hours')`;
  const rows = q(
    `SELECT ${bucket} b, SUM(direction='${app ? 'forward' : 'inbound'}') masuk,
            SUM(direction='outbound' AND status='sent') keluar,
            SUM(direction='outbound' AND status LIKE 'failed:%') gagal
     FROM message_log WHERE created_at >= ? AND created_at < ?${f.sql} GROUP BY b`, [win.s, win.e, ...f.params]);
  const first = one('SELECT MIN(created_at) f FROM message_log WHERE created_at >= ? AND created_at < ?', [win.s, win.e]);
  if (!Array.isArray(rows) || !first || !first.f) return empty;
  const toMs = (t) => Date.parse(t.replace(' ', 'T') + 'Z');
  const wsMs = toMs(win.s), weMs = toMs(win.e);
  const firstDay = Math.max(wsMs, Math.floor((toMs(first.f) + off * 3600e3) / 86400e3) * 86400e3 - off * 3600e3);
  const m = new Map(rows.map((r) => [r.b, r]));
  const cols = ['masuk', 'keluar', 'gagal'];
  const res = { masuk: zero(), keluar: zero(), gagal: zero(), note: empty.note };

  if (hourly) {
    const nDays = Math.max(1, Math.round((weMs - firstDay) / 86400e3));
    keys.forEach((k, i) => {
      const r = m.get(k.key.slice(11)) || {};
      cols.forEach((c) => { res[c][i] = (r[c] || 0) / nDays; });
    });
  } else {
    const sum = Array.from({ length: 7 }, () => ({ masuk: 0, keluar: 0, gagal: 0 }));
    const cnt = Array(7).fill(0);
    for (let t = firstDay; t < weMs; t += 86400e3) {
      const d = new Date(t + off * 3600e3).toISOString().slice(0, 10);
      const wd = new Date(d + 'T00:00:00Z').getUTCDay();
      cnt[wd] += 1;
      const r = m.get(d) || {};
      cols.forEach((c) => { sum[wd][c] += r[c] || 0; });
    }
    keys.forEach((k, i) => {
      const wd = new Date(k.key + 'T00:00:00Z').getUTCDay();
      cols.forEach((c) => { res[c][i] = cnt[wd] ? sum[wd][c] / cnt[wd] : 0; });
    });
  }
  return res;
}

function series(range, app) {
  const off = dayOffsetHours();
  const nowLocal = Date.now() + off * 3600e3;
  const hourly = range !== '14h';
  const n = hourly ? 24 : 14;
  const keys = [];
  if (hourly) {
    const base = Math.floor(nowLocal / 3600e3) * 3600e3;
    for (let i = n - 1; i >= 0; i--) {
      const t = isoLocal(base - i * 3600e3);
      keys.push({ key: `${t.slice(0, 10)} ${t.slice(11, 13)}`, label: t.slice(11, 13), full: `${t.slice(8, 10)}/${t.slice(5, 7)} ${t.slice(11, 13)}:00` });
    }
  } else {
    const base = Math.floor(nowLocal / 86400e3) * 86400e3;
    for (let i = n - 1; i >= 0; i--) {
      const t = isoLocal(base - i * 86400e3);
      keys.push({ key: t.slice(0, 10), label: t.slice(8, 10), full: `${t.slice(8, 10)}/${t.slice(5, 7)}` });
    }
  }
  const since = hourly
    ? `datetime(strftime('%Y-%m-%d %H:00:00','now'),'-23 hours')`
    : `datetime('now','${off >= 0 ? '+' : ''}${off} hours','start of day','-13 days','${-off >= 0 ? '+' : ''}${-off} hours')`;
  const bucket = hourly
    ? `strftime('%Y-%m-%d %H', created_at, '${off >= 0 ? '+' : ''}${off} hours')`
    : `date(created_at, '${off >= 0 ? '+' : ''}${off} hours')`;
  const f = appFilter(app);
  const rows = q(
    `SELECT ${bucket} b, SUM(direction='${app ? 'forward' : 'inbound'}') masuk,
            SUM(direction='outbound' AND status='sent') keluar,
            SUM(direction='outbound' AND status LIKE 'failed:%') gagal
     FROM message_log WHERE created_at >= ${since}${f.sql} GROUP BY b`, f.params);
  const m = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.b, r]));
  const out = keys.map((k) => {
    const r = m.get(k.key) || {};
    return { label: k.label, full: k.full, masuk: r.masuk || 0, keluar: r.keluar || 0, gagal: r.gagal || 0 };
  });
  const sum = (c) => out.reduce((a, x) => a + x[c], 0);
  const base = baseline(hourly, keys, app);
  return {
    range: hourly ? '24j' : '14h', unit: hourly ? 'jam' : 'hari', points: out, base,
    total: { masuk: sum('masuk'), keluar: sum('keluar'), gagal: sum('gagal') },
    avg: { masuk: sum('masuk') / n, keluar: sum('keluar') / n, gagal: sum('gagal') / n }
  };
}

/**
 * Pemakaian per aplikasi untuk periode grafik. Pesan masuk per aplikasi dihitung dari
 * baris direction='forward' (dicatat gateway saat pesan diteruskan); keluar dan gagal
 * dari baris outbound. Mengembalikan juga total pesan masuk (baris 'inbound') sebagai
 * pembanding, karena satu pesan masuk bisa diteruskan ke beberapa aplikasi.
 */
function usageByApp(range) {
  const off = dayOffsetHours();
  const since = range === '14h'
    ? `datetime('now','${off >= 0 ? '+' : ''}${off} hours','start of day','-13 days','${-off >= 0 ? '+' : ''}${-off} hours')`
    : `datetime('now','-24 hours')`;
  const rows = q(
    `SELECT app_name,
            SUM(direction='forward') masuk,
            SUM(direction='outbound' AND status='sent') keluar,
            SUM(direction='outbound' AND status LIKE 'failed:%') gagal
     FROM message_log WHERE created_at >= ${since} AND app_name IS NOT NULL GROUP BY app_name`);
  const tot = one(`SELECT SUM(direction='inbound') masuk FROM message_log WHERE created_at >= ${since}`) || {};
  return {
    apps: (Array.isArray(rows) ? rows : []).map((r) => ({
      key: r.app_name, masuk: r.masuk || 0, keluar: r.keluar || 0, gagal: r.gagal || 0
    })),
    inboundTotal: tot.masuk || 0
  };
}

/** Nama app yang pernah muncul di log 30 hari terakhir (untuk melengkapi daftar terdaftar). */
const appsSeen = () => {
  const rows = q("SELECT DISTINCT app_name FROM message_log WHERE app_name IS NOT NULL AND created_at >= datetime('now','-30 days')");
  return (Array.isArray(rows) ? rows : []).map((r) => r.app_name);
};

module.exports = { registrations, accountStatsToday, hasCol, series, usageByApp, appsSeen, contactExists, heldStats, clientStats, open, stats, messages, clientIds, failuresByTarget, repeatedFailures, contacts, failureBreakdown, perApp, dailyOut };
