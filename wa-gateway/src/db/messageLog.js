const { getDb } = require('./connection');

let insertStmt = null;

/** mediaType: null untuk teks, 'image' / 'document' untuk media. */
function logMessage({ direction, phone, app, status, mediaType }) {
  const db = getDb();
  if (!insertStmt) {
    insertStmt = db.prepare(
      'INSERT INTO message_log (direction, phone_number, app_name, status, media_type) VALUES (?, ?, ?, ?, ?)'
    );
  }
  insertStmt.run(direction, phone, app || null, status, mediaType || null);
}

module.exports = { logMessage };
