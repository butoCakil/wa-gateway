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
  else if (o.filter === 'out') where.push("m.direction='outbound'");
  else if (o.filter === 'fail') where.push("m.status LIKE 'failed:%'");
  if (o.client && hasCol('client_id')) { where.push('m.client_id = ?'); params.push(o.client); }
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
const clientStats = () => {
  if (!hasCol('client_id')) return {};
  const rows = q(`SELECT client_id, SUM(status='sent') ok, SUM(status LIKE 'failed:%') gagal
                  FROM message_log WHERE direction='outbound' AND client_id IS NOT NULL
                    AND created_at >= datetime('now','-7 days') GROUP BY client_id`);
  return Array.isArray(rows) ? Object.fromEntries(rows.map((r) => [r.client_id, r])) : {};
};

module.exports = { contactExists, heldStats, clientStats, open, stats, messages, clientIds, failuresByTarget, repeatedFailures, contacts, failureBreakdown, perApp, dailyOut };
