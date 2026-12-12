const mqtt = require('mqtt');

/**
 * Koneksi ke MQTT broker existing di X200MA.
 * Gateway subscribe:
 *   - wa/outbound/+        (permintaan kirim dari app)
 *   - wa/route/reply/#     (jawaban app atas routing query; app bersarang
 *                           seperti api/superapp memakai 5 segmen, jadi `#`, bukan `+`)
 * LWT (last will): wa/gateway/status = offline (retained) — sesuai aturan monitoring bagian 7.
 */
function createMqttClient(config, log) {
  const client = mqtt.connect(config.mqtt.url, {
    clientId: `${config.mqtt.clientId}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
    username: config.mqtt.username,
    password: config.mqtt.password,
    reconnectPeriod: 5000,
    will: {
      topic: 'wa/gateway/status',
      payload: JSON.stringify({ status: 'offline', timestamp: null, reason: 'lwt' }),
      qos: 1,
      retain: true
    }
  });

  let handlers = { onOutbound: null, onRouteReply: null };

  client.on('connect', () => {
    log.info({ url: config.mqtt.url }, 'MQTT terhubung');
    client.subscribe(['wa/outbound/+', 'wa/route/reply/#'], { qos: 1 }, (err) => {
      if (err) log.error({ err }, 'Gagal subscribe topic outbound/route');
    });
  });

  client.on('error', (err) => log.error({ err: err.message }, 'MQTT error'));
  client.on('offline', () => log.warn('MQTT offline — mencoba reconnect...'));

  client.on('message', (topic, payloadBuf) => {
    let payload;
    try {
      payload = JSON.parse(payloadBuf.toString('utf8'));
    } catch {
      log.warn({ topic }, 'Payload bukan JSON valid — diabaikan');
      return;
    }

    const parts = topic.split('/');
    // wa/outbound/{app_name}  (tepat 3 segmen — /ack tidak akan match wildcard +)
    if (parts.length === 3 && parts[0] === 'wa' && parts[1] === 'outbound') {
      if (handlers.onOutbound) handlers.onOutbound(parts[2], payload);
      return;
    }
    // wa/route/reply/{app_name}  atau  wa/route/reply/{app}/{id}  (mis. api/superapp).
    // Nama app = semua segmen setelah `reply`, digabung kembali dengan '/'.
    if (parts.length >= 4 && parts[0] === 'wa' && parts[1] === 'route' && parts[2] === 'reply') {
      if (handlers.onRouteReply) handlers.onRouteReply(parts.slice(3).join('/'), payload);
    }
  });

  return {
    raw: client,
    setHandlers(h) {
      handlers = { ...handlers, ...h };
    },
    publish(topic, obj, opts = {}) {
      client.publish(topic, JSON.stringify(obj), { qos: 1, ...opts });
    },
    end() {
      return new Promise((resolve) => client.end(false, {}, resolve));
    }
  };
}

module.exports = { createMqttClient };
