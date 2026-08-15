const { getDb } = require('./connection');

let insertStmt = null;

function logMessage({ direction, phone, app, status }) {
  const db = getDb();
  if (!insertStmt) {
    insertStmt = db.prepare(
      'INSERT INTO message_log (direction, phone_number, app_name, status) VALUES (?, ?, ?, ?)'
    );
  }
  insertStmt.run(direction, phone, app || null, status);
}

module.exports = { logMessage };
