const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

let db = null;

function initDb(dbPath) {
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);
  return db;
}

function getDb() {
  if (!db) throw new Error('Database belum diinisialisasi — panggil initDb() dulu.');
  return db;
}

module.exports = { initDb, getDb };
