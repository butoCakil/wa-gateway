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
  migrate(db);
  return db;
}

/**
 * Kolom yang ditambahkan SETELAH tabel dibuat. `CREATE TABLE IF NOT EXISTS`
 * tidak menambah kolom ke tabel yang sudah ada, jadi ditambahkan di sini
 * bila belum ada. Aman dijalankan berulang setiap start.
 */
function migrate(db) {
  const addColumn = (table, column, type) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  // Des 2026 — dukungan media (foto & dokumen)
  addColumn('message_log', 'media_type', 'TEXT');
  addColumn('held_messages', 'media_json', 'TEXT');
  // Des 2026 — pelacakan kegagalan: klien wa-api pengirim (client_id) dan
  // pesan error singkat (mis. dari Baileys saat send_error). Nol/NULL = tidak diketahui.
  addColumn('message_log', 'client_id', 'TEXT');
  addColumn('message_log', 'error', 'TEXT');
}

function getDb() {
  if (!db) throw new Error('Database belum diinisialisasi — panggil initDb() dulu.');
  return db;
}

module.exports = { initDb, getDb };
