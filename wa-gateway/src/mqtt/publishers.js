/**
 * Helper publish ke tiap topic — struktur payload sesuai desain bagian 4.
 */
function createPublishers(mqttClient) {
  return {
    status(status, extra = {}) {
      mqttClient.publish(
        'wa/gateway/status',
        { status, timestamp: new Date().toISOString(), ...extra },
        { retain: true }
      );
    },
    inboundRaw(msg) {
      mqttClient.publish('wa/inbound/raw', msg);
    },
    // QR pairing — retained, supaya panel bisa menampilkannya di browser.
    // Dikosongkan begitu tersambung agar kode kedaluwarsa tidak tertinggal.
    qr(qrString) {
      mqttClient.publish('wa/gateway/qr', { qr: qrString || null, timestamp: new Date().toISOString() }, { retain: true });
    },
    inboundApp(appName, msg) {
      mqttClient.publish(`wa/inbound/${appName}`, msg);
    },
    routeQuery(appName, payload) {
      mqttClient.publish(`wa/route/query/${appName}`, payload);
    },
    outboundAck(appName, payload) {
      mqttClient.publish(`wa/outbound/${appName}/ack`, payload);
    }
  };
}

module.exports = { createPublishers };
