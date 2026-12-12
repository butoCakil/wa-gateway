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
 */
function createOutboundQueue({ config, publishers, limiter, log }) {
  let sock = null;
  const queue = [];
  let running = false;
  const MAX_ATTEMPTS = 5;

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
    kick();
  }

  function clearSocket() {
    sock = null;
  }

  function enqueue(item) {
    // item: { app?, to, text, request_id?, system?, onDone?(status) }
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
        logMessage({
          direction: 'outbound',
          phone: jid,
          app: item.app || 'gateway',
          status: `failed:${check.reason}`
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
        await sock.sendMessage(jid, { text: String(item.text || '') });
        logMessage({
          direction: 'outbound',
          phone: jid,
          app: item.app || 'gateway',
          status: 'sent'
        });
        ack(item, 'sent');
        log.info({ to: jid, app: item.app || 'gateway' }, 'Pesan terkirim');
        done(item, 'sent');
      } catch (err) {
        if (config.showTyping) {
          // Hentikan status "mengetik" yang menggantung kalau pengiriman gagal.
          sock.sendPresenceUpdate('paused', jid).catch(() => {});
        }
        logMessage({
          direction: 'outbound',
          phone: jid,
          app: item.app || 'gateway',
          status: 'failed:send_error'
        });
        ack(item, 'failed', 'send_error');
        log.error({ to: jid, err: err.message }, 'Gagal kirim pesan');
        done(item, 'failed:send_error');
      }
    }
  }

  return { setSocket, clearSocket, enqueue, sendSystem, resolveJid: toJid };
}

module.exports = { createOutboundQueue };
