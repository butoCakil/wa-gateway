/**
 * Mock subscriber untuk uji end-to-end Fase 2 (tanpa aplikasi nyata).
 *
 * Jalankan:  node test/mock-app.js <nama_app> [--all]
 *   <nama_app>  : harus salah satu dari REGISTERED_APPS (default: kitacatat)
 *   --all       : jawab "is_user: true" untuk SEMUA pengirim (untuk uji routing)
 *                 tanpa --all: hanya kenal nomor di env MOCK_KNOWN (dipisah koma)
 *
 * Pencocokan MOCK_KNOWN memakai `phone_number` (nomor asli dari senderPn) —
 * meniru cara app nyata mengenali user lewat nomor HP.
 */
require('dotenv').config();
const mqtt = require('mqtt');

const appName = process.argv[2] || 'kitacatat';
const knowAll = process.argv.includes('--all');
const known = (process.env.MOCK_KNOWN || '')
  .split(',')
  .map((s) => s.trim().replace(/\D/g, ''))
  .filter(Boolean);

const client = mqtt.connect(process.env.MQTT_URL, {
  username: process.env.MQTT_USERNAME || undefined,
  password: process.env.MQTT_PASSWORD || undefined,
  clientId: `mock-${appName}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`
});

client.on('connect', () => {
  console.log(`[mock:${appName}] terhubung ke broker`);
  console.log(`[mock:${appName}] mode: ${knowAll ? 'kenal SEMUA' : `kenal nomor: ${known.join(', ') || '(kosong)'}`}`);
  client.subscribe([
    `wa/route/query/${appName}`,
    `wa/inbound/${appName}`,
    `wa/outbound/${appName}/ack`,
    'wa/gateway/status'
  ]);
});

client.on('message', (topic, buf) => {
  let p;
  try { p = JSON.parse(buf.toString()); } catch { return; }

  if (topic === `wa/route/query/${appName}`) {
    const phone = p.phone_number ? String(p.phone_number).replace(/\D/g, '') : null;
    const isUser = knowAll || (phone !== null && known.includes(phone));
    console.log(
      `[mock:${appName}] route query | from=${p.from} phone=${phone || 'TIDAK ADA'} -> is_user=${isUser}`
    );
    client.publish(
      `wa/route/reply/${appName}`,
      JSON.stringify({ request_id: p.request_id, is_user: isUser })
    );
    return;
  }

  if (topic === `wa/inbound/${appName}`) {
    console.log(`[mock:${appName}] inbound | from=${p.from} phone=${p.phone_number || 'TIDAK ADA'}: ${p.text}`);
    client.publish(
      `wa/outbound/${appName}`,
      JSON.stringify({
        to: p.from, // WAJIB pakai `from` apa adanya, bukan phone_number
        text: `[${appName}] menerima: "${p.text}" (nomor terdeteksi: ${p.phone_number || 'tidak tersedia'})`,
        request_id: `mock-${Date.now()}`
      })
    );
    return;
  }

  if (topic === `wa/outbound/${appName}/ack`) {
    console.log(`[mock:${appName}] ack:`, p);
    return;
  }

  if (topic === 'wa/gateway/status') {
    console.log(`[mock:${appName}] gateway status:`, p.status);
  }
});
