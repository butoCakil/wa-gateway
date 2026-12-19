const { getDb } = require('../db/connection');

/**
 * Antrean tahan (durable, tabel `held_messages`) untuk pesan dari app yang BUKAN
 * sesi aktif pengguna.
 *
 * Aturan (disepakati Nov 2026):
 *  - Sesi menetap di app saat ini. Pesan dari app lain (push/notifikasi) DITAHAN
 *    selama pengguna masih aktif di sesi sekarang.
 *  - Aktif = ada pesan pengguna ke app aktif ATAU pesan dari app aktif ke pengguna
 *    dalam SESSION_IDLE_MINUTES terakhir.
 *  - Setelah tidak aktif, sesi pindah ke app dengan pesan tertahan paling lama dan
 *    semua pesan app itu dikirim. Tidak ada pesan yang dibuang.
 *  - Tertahan >= HOLD_NOTICE_MINUTES: pengguna diberi pilihan satu baris
 *    (1 = buka sekarang, 2 = tunda). Tidak memaksa pindah.
 *  - Tertahan >= HOLD_MAX_MINUTES: dikirim juga, berlabel app, tanpa pindah sesi.
 *  - Pesan `urgent` dan balasan atas pesan pengguna sendiri tidak ditahan.
 *
 * `account_id` disiapkan sejak awal untuk Fase 6 (multi-nomor WhatsApp).
 *
 * Media (Des 2026): pesan foto/dokumen ikut ditahan. Metadatanya disimpan di
 * kolom `media_json`; `text` berisi caption (string kosong bila tanpa caption).
 */
function createHoldQueue({ config, sessionStore, outbound, publishers, isRecentlyForwarded, log }) {
  const db = getDb();
  const account = config.accountId;
  const idleMs = config.sessionIdleMinutes * 60 * 1000;
  const noticeMs = config.holdNoticeMinutes * 60 * 1000;
  const maxMs = config.holdMaxMinutes * 60 * 1000;
  const MAX_ATTEMPTS = 5;

  const insStmt = db.prepare(
    `INSERT INTO held_messages (account_id, lid, session_app, from_app, text, media_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const lidsStmt = db.prepare('SELECT DISTINCT lid FROM held_messages WHERE account_id = ?');
  const rowsStmt = db.prepare(
    'SELECT * FROM held_messages WHERE account_id = ? AND lid = ? ORDER BY id'
  );
  const countStmt = db.prepare(
    'SELECT COUNT(*) AS c FROM held_messages WHERE account_id = ? AND lid = ?'
  );
  const delStmt = db.prepare('DELETE FROM held_messages WHERE id = ?');
  const bumpStmt = db.prepare('UPDATE held_messages SET attempts = attempts + 1 WHERE id = ?');
  const noticeStmt = db.prepare(
    `UPDATE held_messages SET notice_sent_at = ?
     WHERE account_id = ? AND lid = ? AND session_app = ?`
  );
  const snoozeStmt = db.prepare(
    `UPDATE held_messages SET snoozed = 1
     WHERE account_id = ? AND lid = ? AND session_app = ?`
  );

  const inflight = new Set(); // id baris yang sedang di antrian kirim

  const list = (lid) => rowsStmt.all(account, lid);
  const countHeld = (lid) => countStmt.get(account, lid).c;
  const ts = (s) => {
    const n = Date.parse(s);
    return Number.isFinite(n) ? n : 0;
  };
  const label = (app) => config.appLabel(app);
  const parseMedia = (row) => {
    if (!row.media_json) return undefined;
    try {
      return JSON.parse(row.media_json);
    } catch {
      return undefined;
    }
  };
  const switchLine = (app) =>
    `Beralih ke ${label(app)}. Ketik /app untuk pilih aplikasi lain.`;

  /** Kirim baris-baris tertahan lewat antrian outbound; hapus dari DB hanya setelah terkirim. */
  function enqueueRows(lid, rows, { labelled = false } = {}) {
    for (const row of rows) {
      if (inflight.has(row.id)) continue;
      inflight.add(row.id);
      const media = parseMedia(row);
      let text = row.text;
      if (labelled) text = row.text ? `[${label(row.session_app)}]\n${row.text}` : `[${label(row.session_app)}]`;
      outbound.enqueue({
        app: row.from_app || undefined,
        // klien wa-api pengirim = bagian setelah 'api/' pada session_app
        clientId: row.from_app && String(row.session_app).startsWith(`${row.from_app}/`)
          ? String(row.session_app).slice(row.from_app.length + 1) : undefined,
        to: lid,
        text,
        media,
        onDone(status) {
          inflight.delete(row.id);
          if (status === 'sent') {
            delStmt.run(row.id);
            return;
          }
          // Kegagalan sementara (koneksi): coba lagi di tick berikutnya, dengan batas.
          if (status === 'failed:send_error' && row.attempts + 1 < MAX_ATTEMPTS) {
            bumpStmt.run(row.id);
            return;
          }
          delStmt.run(row.id);
          log.warn({ lid, app: row.session_app, status }, 'Pesan tertahan gagal dikirim — dibuang');
        }
      });
    }
  }

  /**
   * Pindahkan sesi ke `app` (bila belum) dan kirim semua pesan tertahannya.
   * @returns {boolean} true bila ada pesan yang dilepas
   */
  function releaseApp(lid, app, { notice = true } = {}) {
    const rows = list(lid).filter((r) => r.session_app === app && !inflight.has(r.id));
    if (rows.length === 0) return false;
    const s = sessionStore.get(lid);
    if (!s || s.app !== app) {
      sessionStore.setActiveApp(lid, app);
      if (notice) outbound.sendSystem(lid, switchLine(app));
      log.info({ lid, app, held: rows.length }, 'Sesi berpindah — pesan tertahan dikirim');
    } else {
      sessionStore.touch(lid);
    }
    enqueueRows(lid, rows);
    return true;
  }

  /**
   * Keputusan untuk pesan keluar dari sebuah app (bukan pesan sistem gateway).
   * @param {{app:string, sessionApp:string|null, clientId?:string, to:string, text:string, media?:object, request_id?:string, urgent?:boolean}} item
   * @returns {'direct'|'held'}
   */
  function handlePush(item) {
    const jid = outbound.resolveJid(item.to);
    const sa = item.sessionApp;
    const direct = () =>
      outbound.enqueue({
        app: item.app,
        clientId: item.clientId,
        to: item.to,
        text: item.text,
        media: item.media,
        request_id: item.request_id
      });

    // Tanpa tujuan terpetakan atau tanpa identitas sesi: biarkan antrian yang memutuskan.
    if (!jid || !sa) {
      direct();
      return 'direct';
    }

    const s = sessionStore.get(jid);

    if (s && s.app === sa) {
      sessionStore.touch(jid); // pesan dari app aktif = aktivitas
      direct();
      return 'direct';
    }

    // Urgent / balasan atas pesan pengguna sendiri: kirim tanpa memindah sesi
    // (kecuali pengguna belum punya sesi sama sekali).
    if (item.urgent || isRecentlyForwarded(jid, sa)) {
      if (!s) sessionStore.setActiveApp(jid, sa);
      direct();
      return 'direct';
    }

    const idle = !s || Date.now() - s.lastMs >= idleMs;
    if (idle && countHeld(jid) === 0) {
      if (s) outbound.sendSystem(jid, switchLine(sa));
      sessionStore.setActiveApp(jid, sa);
      log.info({ jid, from: s && s.app, to: sa }, 'Sesi berpindah — pengguna tidak aktif');
      direct();
      return 'direct';
    }

    insStmt.run(
      account,
      jid,
      sa,
      item.app || null,
      String(item.text || ''),
      item.media ? JSON.stringify(item.media) : null,
      new Date().toISOString()
    );
    log.info({ jid, app: sa, active: s && s.app }, 'Pesan ditahan — pengguna masih aktif di sesi lain');
    if (item.request_id && item.app) {
      publishers.outboundAck(item.app, {
        request_id: item.request_id,
        status: 'queued',
        reason: 'held'
      });
    }
    return 'held';
  }

  /** Dipanggil router setelah pengguna memilih app lewat menu: lepas pesan app itu. */
  function onSwitched(lid, app) {
    releaseApp(lid, app, { notice: false });
  }

  /**
   * Jawaban "1"/"2" atas pemberitahuan pesan tertunda.
   * @returns {boolean} true bila pesan sudah ditangani (jangan diteruskan ke app)
   */
  function handleNoticeReply(lid, text) {
    const t = String(text || '').trim();
    if (t !== '1' && t !== '2') return false;
    const now = Date.now();
    const open = list(lid).filter(
      (r) => r.notice_sent_at && !r.snoozed && now - ts(r.notice_sent_at) < idleMs
    );
    if (open.length === 0) return false;
    const latest = open.reduce((a, b) => (ts(b.notice_sent_at) >= ts(a.notice_sent_at) ? b : a));
    const app = latest.session_app;
    if (t === '1') {
      releaseApp(lid, app);
    } else {
      snoozeStmt.run(account, lid, app);
      outbound.sendSystem(
        lid,
        `Baik. Pesan dari ${label(app)} dikirim setelah ${config.sessionIdleMinutes} menit tidak aktif.`
      );
    }
    return true;
  }

  function tick() {
    const now = Date.now();
    for (const { lid } of lidsStmt.all(account)) {
      let rows = list(lid);

      // 1. Pengaman: terlalu lama tertahan -> kirim berlabel, tanpa pindah sesi.
      const kadaluarsa = rows.filter((r) => now - ts(r.created_at) >= maxMs);
      if (kadaluarsa.length) {
        enqueueRows(lid, kadaluarsa, { labelled: true });
        const ids = new Set(kadaluarsa.map((r) => r.id));
        rows = rows.filter((r) => !ids.has(r.id));
      }
      if (rows.length === 0) continue;

      const s = sessionStore.get(lid);

      // 2. Sisa pesan app yang kini justru sesi aktif (mis. sisa setelah restart).
      if (s && rows.some((r) => r.session_app === s.app)) {
        releaseApp(lid, s.app, { notice: false });
        rows = rows.filter((r) => r.session_app !== s.app);
        if (rows.length === 0) continue;
      }

      const first = rows[0];
      const idle = !s || now - s.lastMs >= idleMs;

      // 3. Tidak aktif -> pindah ke app dengan pesan tertahan paling lama.
      if (idle) {
        releaseApp(lid, first.session_app);
        continue;
      }

      // 4. Masih aktif: setelah cukup lama, beri pilihan satu kali per app.
      const appRows = rows.filter((r) => r.session_app === first.session_app);
      const noticeOpen = rows.some(
        (r) => r.notice_sent_at && !r.snoozed && now - ts(r.notice_sent_at) < idleMs
      );
      if (
        !noticeOpen &&
        !appRows.some((r) => r.notice_sent_at) &&
        now - ts(first.created_at) >= noticeMs
      ) {
        noticeStmt.run(new Date().toISOString(), account, lid, first.session_app);
        outbound.sendSystem(
          lid,
          `Ada pesan tertunda dari ${label(first.session_app)}. ` +
            `Ketik 1 untuk membukanya sekarang, atau 2 (ditunda) otomatis dikirim setelah ` +
            `${config.sessionIdleMinutes} menit tidak aktif.`
        );
        log.info({ lid, app: first.session_app }, 'Pemberitahuan pesan tertunda dikirim');
      }
    }
  }

  let timer = null;
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function start() {
    const every = Math.max(config.holdTickSeconds, 5) * 1000;
    setTimeout(safeTick, 10 * 1000); // pulihkan sisa antrean setelah restart
    timer = setInterval(safeTick, every);
    return timer;
  }

  function safeTick() {
    try {
      tick();
    } catch (err) {
      log.error({ err: err.message }, 'holdQueue tick error');
    }
  }

  return { handlePush, handleNoticeReply, onSwitched, tick, start, stop, countHeld };
}

module.exports = { createHoldQueue };
