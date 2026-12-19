const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

let db = null;

/**
 * @param {string} dbPath
 * @param {object} [opts]
 * @param {string} [opts.accountId] - akun WA proses ini (ACCOUNT_ID). Dipakai
 *   untuk mengisi kolom `account_id` pada baris lama saat migrasi multi-nomor.
 */
function initDb(dbPath, { accountId = 'default' } = {}) {
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);
  migrate(db, accountId);
  return db;
}

/**
 * Kolom yang ditambahkan SETELAH tabel dibuat. `CREATE TABLE IF NOT EXISTS`
 * tidak menambah kolom ke tabel yang sudah ada, jadi ditambahkan di sini
 * bila belum ada. Aman dijalankan berulang setiap start.
 */
function migrate(db, accountId) {
  const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all();
  const addColumn = (table, column, type) => {
    const cols = columns(table).map((c) => c.name);
    if (cols.includes(column)) return false;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    return true;
  };
  // Des 2026 — dukungan media (foto & dokumen)
  addColumn('message_log', 'media_type', 'TEXT');
  addColumn('held_messages', 'media_json', 'TEXT');
  // Des 2026 — pelacakan kegagalan: klien wa-api pengirim (client_id) dan
  // pesan error singkat (mis. dari Baileys saat send_error). Nol/NULL = tidak diketahui.
  addColumn('message_log', 'client_id', 'TEXT');
  addColumn('message_log', 'error', 'TEXT');

  // Des 2026 — multi-nomor (tahap 1): setiap baris milik satu akun WA.
  // Baris lama diisi dengan akun proses ini, sama seperti held_messages.
  if (addColumn('message_log', 'account_id', "TEXT NOT NULL DEFAULT 'default'") && accountId !== 'default') {
    db.prepare('UPDATE message_log SET account_id = ?').run(accountId);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_message_log_account ON message_log(account_id, direction, created_at)');

  // Des 2026 — perbaikan: gateway mencatat pesan yang diteruskan ke app sebagai
  // direction='forward' (statistik per app di panel), tetapi CHECK lama hanya
  // mengizinkan inbound/outbound sehingga catatan itu selalu ditolak.
  allowForwardDirection(db);

  // sessions & rate_limits: kunci utama menjadi (account_id, phone_number),
  // supaya satu pengguna bisa punya sesi terpisah di tiap nomor gateway.
  // SQLite tidak bisa mengubah kunci utama, jadi tabel dibangun ulang.
  rebuildWithAccount(db, columns, accountId, 'sessions', `
    CREATE TABLE sessions_baru (
      account_id   TEXT NOT NULL DEFAULT 'default',
      phone_number TEXT NOT NULL,
      active_app   TEXT,
      last_activity_at DATETIME,
      created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, phone_number)
    )`, 'phone_number, active_app, last_activity_at, created_at');
  rebuildWithAccount(db, columns, accountId, 'rate_limits', `
    CREATE TABLE rate_limits_baru (
      account_id   TEXT NOT NULL DEFAULT 'default',
      phone_number TEXT NOT NULL,
      message_count_window INTEGER DEFAULT 0,
      window_started_at DATETIME,
      PRIMARY KEY (account_id, phone_number)
    )`, 'phone_number, message_count_window, window_started_at');
}

/** Bangun ulang message_log bila CHECK direction belum mengizinkan 'forward'. Satu transaksi. */
function allowForwardDirection(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='message_log'").get();
  if (!row || !/CHECK\s*\(\s*direction/i.test(row.sql) || /'forward'/.test(row.sql)) return;
  const cols = db.prepare('PRAGMA table_info(message_log)').all().map((c) => c.name).join(', ');
  const sqlBaru = row.sql
    .replace(/^CREATE TABLE\s+("?message_log"?)/i, 'CREATE TABLE message_log_baru')
    .replace(/CHECK\s*\(\s*direction\s+IN\s*\([^)]*\)\s*\)/i, "CHECK(direction IN ('inbound','outbound','forward'))");
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='message_log' AND sql IS NOT NULL").all();
  db.transaction(() => {
    db.exec(sqlBaru);
    db.exec(`INSERT INTO message_log_baru (${cols}) SELECT ${cols} FROM message_log`);
    db.exec('DROP TABLE message_log');
    db.exec('ALTER TABLE message_log_baru RENAME TO message_log');
    for (const ix of indexes) db.exec(ix.sql);
  })();
}

/** Bangun ulang `table` dengan kolom account_id bila belum ada. Satu transaksi. */
function rebuildWithAccount(db, columns, accountId, table, createSql, cols) {
  if (columns(table).some((c) => c.name === 'account_id')) return;
  db.transaction(() => {
    db.exec(createSql);
    db.prepare(`INSERT INTO ${table}_baru (account_id, ${cols}) SELECT ?, ${cols} FROM ${table}`).run(accountId);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}_baru RENAME TO ${table}`);
  })();
}

function getDb() {
  if (!db) throw new Error('Database belum diinisialisasi — panggil initDb() dulu.');
  return db;
}

module.exports = { initDb, getDb };
