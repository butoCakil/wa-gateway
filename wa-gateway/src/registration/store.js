const { getDb } = require('../db/connection');

/**
 * Tabel `registrations`: satu baris per permintaan pendaftaran nomor mitra.
 * Jawaban wawancara disimpan sebagai JSON di kolom `answers`.
 */
const ACTIVE_INTERVIEW = "('interview')";

const parse = (r) => (r ? { ...r, answers: JSON.parse(r.answers || '{}') } : null);

function createRegistrationStore() {
  const db = getDb();
  const q = {
    insert: db.prepare(
      "INSERT INTO registrations (jid, phone, step, answers, status) VALUES (?, ?, ?, ?, 'interview')"
    ),
    byId: db.prepare('SELECT * FROM registrations WHERE id = ?'),
    byCode: db.prepare('SELECT * FROM registrations WHERE code = ?'),
    interviewOf: db.prepare(`SELECT * FROM registrations WHERE jid = ? AND status IN ${ACTIVE_INTERVIEW} ORDER BY id DESC LIMIT 1`),
    byAccount: db.prepare('SELECT * FROM registrations WHERE account_id = ? ORDER BY id DESC LIMIT 1'),
    open: db.prepare("SELECT * FROM registrations WHERE status IN ('interview','pending','approved')"),
    recentByJid: db.prepare("SELECT COUNT(*) c FROM registrations WHERE jid = ? AND created_at >= datetime('now', ?)"),
    countStatus: db.prepare('SELECT COUNT(*) c FROM registrations WHERE status = ?'),
    openByPhone: db.prepare(
      "SELECT * FROM registrations WHERE phone = ? AND status IN ('interview','pending','approved') LIMIT 1"
    ),
    staleInterviews: db.prepare(
      `SELECT * FROM registrations WHERE status IN ${ACTIVE_INTERVIEW} AND updated_at < datetime('now', ?)`
    ),
    pending: db.prepare("SELECT * FROM registrations WHERE status = 'pending' ORDER BY id"),
    decisionSeen: db.prepare('SELECT 1 FROM registration_decisions WHERE id = ?'),
    decisionMark: db.prepare('INSERT OR IGNORE INTO registration_decisions (id) VALUES (?)')
  };

  function patch(id, fields) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = @${k}`).join(', ');
    const params = { id };
    for (const k of keys) params[k] = k === 'answers' ? JSON.stringify(fields[k]) : fields[k];
    db.prepare(`UPDATE registrations SET ${sets}, updated_at = datetime('now') WHERE id = @id`).run(params);
  }

  return {
    create: ({ jid, phone, step, answers = {} }) =>
      parse(q.byId.get(q.insert.run(jid, phone || null, step, JSON.stringify(answers)).lastInsertRowid)),
    get: (id) => parse(q.byId.get(id)),
    byCode: (code) => parse(q.byCode.get(String(code || '').toUpperCase())),
    interviewOf: (jid) => parse(q.interviewOf.get(jid)),
    byAccount: (accountId) => parse(q.byAccount.get(accountId)),
    openByPhone: (phone) => parse(q.openByPhone.get(phone)),
    openRegs: () => q.open.all().map(parse),
    countRecent: (jid, hours) => q.recentByJid.get(jid, `-${Math.floor(hours)} hours`).c,
    countPending: () => q.countStatus.get('pending').c,
    pending: () => q.pending.all().map(parse),
    /** Wawancara yang sudah lebih dari `minutes` menit tanpa jawaban. */
    staleInterviews: (minutes) => q.staleInterviews.all(`-${Math.floor(minutes)} minutes`).map(parse),
    patch,
    decisionSeen: (id) => !!q.decisionSeen.get(id),
    decisionMark: (id) => q.decisionMark.run(id)
  };
}

module.exports = { createRegistrationStore };
