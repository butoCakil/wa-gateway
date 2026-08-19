/**
 * Ekstraksi pesan masuk dari event Baileys -> payload standar desain bagian 4:
 * { from, phone_number, timestamp, text, message_id }
 *
 * PENTING soal identifier (hasil temuan riil di X200MA, Agu 2026):
 * WhatsApp kini mengirim `key.remoteJid` berformat LID (mis. 100055...@lid),
 * yang menyembunyikan nomor telepon. Nomor asli tersedia di `key.senderPn`
 * (mis. 6282241863393@s.whatsapp.net) — tapi keberadaannya TIDAK dijamin
 * ke depan, karena LID justru dirancang untuk menyembunyikan nomor.
 *
 * Maka pembagian perannya:
 *  - `from`         = LID/JID apa adanya. Identifier TEKNIS: tujuan balasan,
 *                     key rate-limit, key session. Selalu ada & stabil.
 *  - `phone_number` = nomor bersih hasil ekstraksi senderPn (digit saja),
 *                     atau null kalau tidak tersedia. Untuk app mencocokkan
 *                     dengan database user-nya.
 *
 * Aplikasi WAJIB membalas memakai `from` apa adanya (bukan phone_number).
 */
function extractText(message) {
  if (!message) return null;
  if (message.ephemeralMessage) return extractText(message.ephemeralMessage.message);
  if (message.viewOnceMessageV2) return extractText(message.viewOnceMessageV2.message);
  return (
    message.conversation ||
    (message.extendedTextMessage && message.extendedTextMessage.text) ||
    (message.imageMessage && message.imageMessage.caption) ||
    (message.videoMessage && message.videoMessage.caption) ||
    null
  );
}

/**
 * Ambil nomor telepon (digit saja) dari key.senderPn bila tersedia.
 * Mengembalikan null kalau tidak ada — pemanggil harus siap menerima null.
 */
function extractPhoneNumber(key) {
  if (!key) return null;
  const candidate = key.senderPn || key.participantPn || null;
  if (!candidate) return null;
  const digits = String(candidate).split('@')[0].split(':')[0].replace(/\D/g, '');
  return digits || null;
}

function registerMessageHandler(sock, { onMessage, log, markAsRead = true }) {
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try {
        if (!m.key || m.key.fromMe) continue;
        const jid = m.key.remoteJid || '';
        // hanya chat personal — abaikan grup, status, newsletter
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter')) {
          continue;
        }

        // Tandai dibaca SEBELUM diproses — meniru urutan manusia (baca dulu,
        // baru balas beberapa saat kemudian via jeda kirim acak yang sudah
        // ada di queue.js). Berlaku untuk semua pesan personal, termasuk
        // yang belum ditangani isinya (stiker/audio), karena manusia tetap
        // "melihat" pesan semacam itu sebelum memutuskan tidak membalasnya.
        //
        // SENGAJA tidak di-await: kegagalan menandai dibaca (mis. jaringan
        // sempat putus) TIDAK BOLEH menghentikan atau menunda pemrosesan
        // pesan. Ini kosmetik di sisi WhatsApp, bukan bagian dari alur inti.
        if (markAsRead) {
          sock.readMessages([m.key]).catch((err) =>
            log.warn({ err: err.message, from: jid }, 'Gagal menandai pesan dibaca')
          );
        }

        const text = extractText(m.message);
        if (!text) continue; // non-teks (stiker, audio, dll) belum ditangani di fase ini

        const tsSec = Number(m.messageTimestamp) || Math.floor(Date.now() / 1000);
        onMessage({
          from: jid,
          phone_number: extractPhoneNumber(m.key),
          text,
          timestamp: new Date(tsSec * 1000).toISOString(),
          message_id: m.key.id,
          push_name: m.pushName || null
        });
      } catch (err) {
        log.error({ err: err.message }, 'Gagal memproses pesan masuk');
      }
    }
  });
}

module.exports = { registerMessageHandler, extractText, extractPhoneNumber };
