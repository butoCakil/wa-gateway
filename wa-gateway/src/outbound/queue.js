const { logMessage } = require('../db/messageLog');
const { lookupLid } = require('../db/identityMap');

/**
 * Antrian outbound tunggal — SEMUA pesan keluar lewat sini, sehingga:
 *  - Delay acak 1-3 detik antar pesan (aturan bagian 7) selalu berlaku
 *  - Rate limit per nomor + warm-up + cek inbound-history dipaksakan di 1 titik
 *  - Tidak ada jalur broadcast: 1 request = 1 nomor tujuan (by design)
 *
 * Status ack: sent | failed | queued (sesuai desain bagian 4).
 * 'queued' dikirim saat kena rate limit per-nomor dan pesan di-retry otomatis.
 *
 * Media (Des 2026): item boleh membawa `media: {type:'image'|'document', id,
 * mimetype, filename}`. `id` adalah berkas di MEDIA_DIR/outbound/ (ditulis
 * wa-api); `text` dipakai sebagai caption. Media melewati jeda, rate limit,
 * dan batas harian yang sama dengan teks.
 */
function createOutboundQueue({ config, publishers, limiter, log, mediaStore }) {
  let sock = null;
  const queue = [];
  // Alasan akun tidak bisa mengirim (mis. 'account_offline' saat nomor logout
  // atau dinonaktifkan). Null = tunggu soket seperti biasa.
  let offlineReason = null;
  let running = false;
  const MAX_ATTEMPTS = 5;
  // Setiap baris log milik akun WA antrean ini.
  const logOut = (o) => logMessage({ ...o, account: config.accountId });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function toJid(to) {
    const s = String(to || '').trim();
    if (!s) return null;
    if (s.includes('@')) return s; // sudah JID/LID lengkap (app membalas ke `from` apa adanya)

    const digits = s.replace(/\D/g, '');
    if (!digits) return null;

    // App (mis. kitaCatat) membalas ke NOMOR. WhatsApp kini memakai LID sebagai
    // identifier percakapan; kirim ke <nomor>@s.whatsapp.net bisa gagal cek
    // no_inbound_history karena riwayat tersimpan di bawah LID. Jadi:
    // terjemahkan nomor -> LID yang pernah tercatat di identity_map bila ada.
    const lid = lookupLid(digits);
    if (lid) return lid;

    // Belum pernah tercatat -> fallback ke format nomor klasik (best-effort)
    return `${digits}@s.whatsapp.net`;
  }

  function setSocket(s) {
    sock = s;
    offlineReason = null;
    kick();
  }

  /** Tandai akun tidak bisa mengirim: pesan di antrean dan yang datang kemudian langsung gagal. */
  function setOffline(reason) {
    offlineReason = reason || 'account_offline';
    sock = null;
    kick();
  }

  function isOffline() {
    return !!offlineReason;
  }

  function clearSocket() {
    sock = null;
  }

  function enqueue(item) {
    // item: { app?, clientId?, to, text, media?, request_id?, system?, onDone?(status) }
    queue.push({ ...item, attempts: item.attempts || 0 });
    kick();
  }

  function sendSystem(to, text) {
    enqueue({ to, text, system: true });
  }

  /** Panggil item.onDone(status) bila ada: 'sent' atau 'failed:<alasan>'. */
  function done(item, status) {
    if (typeof item.onDone !== 'function') return;
    try {
      item.onDone(status);
    } catch (err) {
      log.error({ err: err.message }, 'onDone error');
    }
  }

  function ack(item, status, reason) {
    if (item.app && item.request_id) {
      const payload = { request_id: item.request_id, status };
      if (reason) payload.reason = reason;
      publishers.outboundAck(item.app, payload);
    }
  }

  function kick() {
    if (running) return;
    running = true;
    loop()
      .catch((err) => log.error({ err: err.message }, 'Outbound loop error'))
      .finally(() => {
        running = false;
        if (queue.length) kick();
      });
  }

  async function loop() {
    while (queue.length) {
      if (!sock) {
        if (offlineReason) {
          // Akun logout/dinonaktifkan: gagal segera, JANGAN dialihkan ke nomor lain.
          const item = queue.shift();
          logOut({
            direction: 'outbound',
            phone: String(item.to || ''),
            app: item.app || 'gateway',
            status: `failed:${offlineReason}`,
            mediaType: item.media ? item.media.type : null,
            clientId: item.clientId
          });
          ack(item, 'failed', offlineReason);
          done(item, `failed:${offlineReason}`);
          continue;
        }
        // koneksi WA belum siap — tunggu tanpa membuang antrian
        await sleep(1000);
        continue;
      }

      const item = queue.shift();

      // item retry yang belum waktunya -> taruh lagi di belakang, tunggu sebentar
      if (item.nextAttemptAt && Date.now() < item.nextAttemptAt) {
        queue.push(item);
        if (queue.every((q) => q.nextAttemptAt && Date.now() < q.nextAttemptAt)) {
          const soonest = Math.min(...queue.map((q) => q.nextAttemptAt));
          await sleep(Math.min(Math.max(soonest - Date.now(), 250), 5000));
        }
        continue;
      }

      const jid = toJid(item.to);
      if (!jid) {
        ack(item, 'failed', 'invalid_destination');
        done(item, 'failed:invalid_destination');
        continue;
      }

      // Media: pastikan berkasnya ada SEBELUM memakai jatah rate limit.
      let content;
      if (item.media) {
        content = buildMediaContent(item);
        if (!content) {
          logOut({
            direction: 'outbound',
            phone: jid,
            app: item.app || 'gateway',
            status: 'failed:media_missing',
            mediaType: item.media.type,
            clientId: item.clientId
          });
          ack(item, 'failed', 'media_missing');
          done(item, 'failed:media_missing');
          log.warn({ to: jid, app: item.app, media: item.media.id }, 'Berkas media tidak ditemukan');
          continue;
        }
      } else {
        content = { text: String(item.text || '') };
      }
      const mediaType = item.media ? item.media.type : null;

      const check = limiter.checkOutbound(jid, { bypassPerNumber: !!item.system });
      if (!check.allowed) {
        if (check.reason === 'rate_limited' && item.attempts < MAX_ATTEMPTS) {
          item.attempts += 1;
          item.nextAttemptAt = Date.now() + Math.max(check.retryInMs || 60000, 1000);
          if (!item.queuedAckSent) {
            ack(item, 'queued', 'rate_limited');
            item.queuedAckSent = true;
          }
          queue.push(item);
          continue;
        }
        logOut({
          direction: 'outbound',
          phone: jid,
          app: item.app || 'gateway',
          status: `failed:${check.reason}`,
          mediaType,
          clientId: item.clientId
        });
        ack(item, 'failed', check.reason);
        done(item, `failed:${check.reason}`);
        log.warn({ to: jid, app: item.app, reason: check.reason }, 'Outbound ditolak');
        continue;
      }

      // Jeda acak SEBELUM kirim (dipindah dari setelah-kirim; efek spasi
      // antar pesan tetap sama untuk antrian berturut-turut, tapi kini
      // pengguna benar-benar melihat jedanya — sebagai status "mengetik").
      const delay =
        config.sendDelayMinMs +
        Math.random() * Math.max(config.sendDelayMaxMs - config.sendDelayMinMs, 0);

      if (config.showTyping) {
        // Non-blocking dengan sengaja: gagal menampilkan status mengetik
        // (mis. WiFi X200MA sempat putus) TIDAK BOLEH menahan pengiriman
        // pesan. Ini kosmetik, bukan bagian dari alur inti.
        sock.sendPresenceUpdate('composing', jid).catch((err) =>
          log.warn({ err: err.message, to: jid }, 'Gagal menampilkan status mengetik')
        );
      }
      await sleep(delay);

      try {
        await sock.sendMessage(jid, content);
        logOut({
          direction: 'outbound',
          phone: jid,
          app: item.app || 'gateway',
          status: 'sent',
          mediaType,
          clientId: item.clientId
        });
        ack(item, 'sent');
        log.info({ to: jid, app: item.app || 'gateway', mediaType }, 'Pesan terkirim');
        done(item, 'sent');
      } catch (err) {
        if (config.showTyping) {
          // Hentikan status "mengetik" yang menggantung kalau pengiriman gagal.
          sock.sendPresenceUpdate('paused', jid).catch(() => {});
        }
        logOut({
          direction: 'outbound',
          phone: jid,
          app: item.app || 'gateway',
          status: 'failed:send_error',
          mediaType,
          clientId: item.clientId,
          error: err && err.message
        });
        ack(item, 'failed', 'send_error');
        log.error({ to: jid, err: err.message }, 'Gagal kirim pesan');
        done(item, 'failed:send_error');
      }
    }
  }

  /**
   * Susun konten Baileys untuk media. Baileys membaca berkas lokal lewat
   * `{ url: path }`. Mengembalikan null bila berkas tidak ada / ID tidak valid.
   */
  function buildMediaContent(item) {
    const m = item.media;
    const p = mediaStore && mediaStore.outboundPath(m.id);
    if (!p) return null;
    const caption = item.text ? String(item.text) : undefined;
    if (m.type === 'image') {
      return { image: { url: p }, caption, mimetype: m.mimetype || undefined };
    }
    if (m.type === 'document') {
      return {
        document: { url: p },
        mimetype: m.mimetype || 'application/octet-stream',
        fileName: m.filename || m.id,
        caption
      };
    }
    return null;
  }

  return { setSocket, clearSocket, setOffline, isOffline, enqueue, sendSystem, resolveJid: toJid };
}

module.exports = { createOutboundQueue };
