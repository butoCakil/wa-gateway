-- Skema sesuai desain bagian 6, dengan penyesuaian LID (temuan Agu 2026):
--   kolom `phone_number` di kedua tabel berisi IDENTIFIER TEKNIS (LID/JID),
--   sedangkan nomor telepon asli disimpan terpisah di kolom `real_phone`
--   karena WhatsApp kini menyembunyikan nomor di balik LID.

CREATE TABLE IF NOT EXISTS sessions (
  phone_number TEXT PRIMARY KEY,          -- LID/JID (identifier teknis)
  active_app   TEXT,
  last_activity_at DATETIME,
  created_at   DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS rate_limits (
  phone_number TEXT PRIMARY KEY,          -- LID/JID (identifier teknis)
  message_count_window INTEGER DEFAULT 0,
  window_started_at DATETIME
);

CREATE TABLE IF NOT EXISTS message_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT CHECK(direction IN ('inbound','outbound','forward')),  -- forward = pesan diteruskan ke app (statistik)
  phone_number TEXT,                      -- LID/JID (identifier teknis)
  app_name TEXT,
  status TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Pemetaan LID <-> nomor telepon asli, diisi setiap kali senderPn tersedia.
-- Berguna untuk audit dan untuk memulihkan nomor kalau WhatsApp berhenti
-- mengirim senderPn di kemudian hari (data lama tetap tersimpan).
CREATE TABLE IF NOT EXISTS identity_map (
  lid          TEXT PRIMARY KEY,
  real_phone   TEXT,
  push_name    TEXT,
  first_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_seen_at  DATETIME
);

CREATE INDEX IF NOT EXISTS idx_message_log_phone_dir ON message_log(phone_number, direction);
CREATE INDEX IF NOT EXISTS idx_message_log_created ON message_log(created_at);
CREATE INDEX IF NOT EXISTS idx_identity_map_phone ON identity_map(real_phone);

-- Antrean pesan tertahan (durable, bertahan saat restart).
-- `session_app` = app asal pesan (mis. api/superapp). `account_id` disiapkan
-- sejak awal untuk Fase 6 (multi-nomor WhatsApp).
CREATE TABLE IF NOT EXISTS held_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL DEFAULT 'default',
  lid TEXT NOT NULL,                 -- tujuan (LID/JID)
  session_app TEXT NOT NULL,
  from_app TEXT,                     -- topik pengirim (api, dll) untuk ack
  text TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  notice_sent_at DATETIME,
  snoozed INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_held_lid ON held_messages(account_id, lid);

-- Kolom tambahan Des 2026 (media) TIDAK ditulis di sini, melainkan di
-- migrate() pada db/connection.js, supaya database lama ikut mendapatkannya:
--   message_log.media_type    TEXT  (null = teks, 'image', 'document')
--   held_messages.media_json  TEXT  (JSON {type,id,mimetype,filename} atau null)

-- Multi-nomor tahap 1 (Des 2026), juga di migrate() pada db/connection.js:
--   message_log.account_id  TEXT NOT NULL DEFAULT 'default' (+ indeks)
--   sessions & rate_limits  dibangun ulang dengan kunci (account_id, phone_number)

-- Pendaftaran nomor mitra lewat chat (multi-nomor tahap 5, Des 2026).
-- Satu baris = satu permintaan. `step` = langkah wawancara berikutnya;
-- `status`: interview | pending (menunggu Benny) | approved (menunggu tautan) |
-- active | rejected | cancelled | expired. `answers` = JSON isian wawancara.
CREATE TABLE IF NOT EXISTS registrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE,                  -- kode permintaan pendek (mis. K7M2); null selama wawancara
  jid TEXT NOT NULL,                 -- chat pendaftar (LID/JID), tujuan balasan
  phone TEXT,                        -- nomor bot calon (digit)
  step TEXT NOT NULL,
  answers TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  account_id TEXT,
  note TEXT,                         -- catatan terakhir (mis. alasan edit ditolak)
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  decided_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_registrations_jid ON registrations(jid, status);
CREATE INDEX IF NOT EXISTS idx_registrations_status ON registrations(status);

-- Keputusan dari panel (berkas registrations-keputusan.json) yang sudah dijalankan.
CREATE TABLE IF NOT EXISTS registration_decisions (
  id TEXT PRIMARY KEY,
  applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
