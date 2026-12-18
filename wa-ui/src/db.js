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

const messages = (limit = 100, filter = 'all') => {
  let where = '';
  if (filter === 'in') where = "WHERE direction='inbound'";
  else if (filter === 'out') where = "WHERE direction='outbound'";
  else if (filter === 'fail') where = "WHERE status LIKE 'failed:%'";
  return q(
    `SELECT id, direction, phone_number, app_name, status, created_at
     FROM message_log ${where} ORDER BY id DESC LIMIT ?`,
    [limit]
  );
};

const contacts = (limit = 100) =>
  q(`SELECT im.lid, im.real_phone, im.push_name, im.last_seen_at,
            s.active_app, s.last_activity_at
     FROM identity_map im
     LEFT JOIN sessions s ON s.phone_number = im.lid
     ORDER BY im.last_seen_at DESC LIMIT ?`, [limit]);

const failureBreakdown = () =>
  q(`SELECT status, COUNT(*) c FROM message_log
     WHERE status LIKE 'failed:%' AND created_at >= datetime('now','-7 days')
     GROUP BY status ORDER BY c DESC`);

const perApp = () =>
  q(`SELECT COALESCE(app_name,'(gateway)') app,
            SUM(direction='inbound') masuk,
            SUM(direction='outbound' AND status='sent') keluar
     FROM message_log WHERE created_at >= datetime('now','-7 days')
     GROUP BY app ORDER BY (masuk+keluar) DESC`);

const dailyOut = () =>
  q(`SELECT ${localDate('created_at')} d, COUNT(*) c FROM message_log
     WHERE direction='outbound' AND status='sent' AND created_at >= datetime('now','-14 days')
     GROUP BY d ORDER BY d`);

module.exports = { open, stats, messages, contacts, failureBreakdown, perApp, dailyOut };
