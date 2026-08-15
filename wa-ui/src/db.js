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

const stats = () => ({
  sentToday: (one(
    "SELECT COUNT(*) c FROM message_log WHERE direction='outbound' AND status='sent' AND created_at >= datetime('now','start of day')"
  ) || {}).c || 0,
  failedToday: (one(
    "SELECT COUNT(*) c FROM message_log WHERE direction='outbound' AND status LIKE 'failed:%' AND created_at >= datetime('now','start of day')"
  ) || {}).c || 0,
  inToday: (one(
    "SELECT COUNT(*) c FROM message_log WHERE direction='inbound' AND created_at >= datetime('now','start of day')"
  ) || {}).c || 0,
  contacts: (one('SELECT COUNT(*) c FROM identity_map') || {}).c || 0,
  activeSessions: (one(
    "SELECT COUNT(*) c FROM sessions WHERE active_app IS NOT NULL AND last_activity_at >= datetime('now','-30 minutes')"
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
  q(`SELECT date(created_at) d, COUNT(*) c FROM message_log
     WHERE direction='outbound' AND status='sent' AND created_at >= datetime('now','-13 days')
     GROUP BY d ORDER BY d`);

module.exports = { open, stats, messages, contacts, failureBreakdown, perApp, dailyOut };
