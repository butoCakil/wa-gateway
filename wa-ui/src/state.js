const fs = require('fs');
const path = require('path');

/**
 * Riwayat status gateway ("denyut") — 48 entri terakhir.
 * Dipakai strip denyut di panel: sekali lihat terlihat apakah gateway stabil
 * atau naik-turun. Disimpan ke berkas agar bertahan melewati restart UI.
 */
const PULSE_FILE = path.join(__dirname, '..', 'pulse.json');
const MAX = 48;

let pulse = [];
try {
  const raw = JSON.parse(fs.readFileSync(PULSE_FILE, 'utf8'));
  if (Array.isArray(raw)) pulse = raw.slice(-MAX);
} catch { pulse = []; }

let current = { status: 'unknown', reason: '', at: null };
let qr = null;          // string QR terakhir (kalau gateway minta pairing)
let qrAt = null;

function record(status, reason) {
  current = { status, reason: reason || '', at: new Date().toISOString() };
  const last = pulse[pulse.length - 1];
  // Simpan hanya kalau berubah atau sudah lewat 5 menit, supaya strip tidak
  // penuh oleh heartbeat identik.
  const changed = !last || last.status !== status;
  const stale = last && Date.now() - Date.parse(last.at) > 5 * 60 * 1000;
  if (changed || stale) {
    pulse.push({ status, reason: reason || '', at: current.at });
    if (pulse.length > MAX) pulse = pulse.slice(-MAX);
    try { fs.writeFileSync(PULSE_FILE, JSON.stringify(pulse)); } catch { /* abaikan */ }
  }
}

function setQr(value) {
  qr = value || null;
  qrAt = value ? new Date().toISOString() : null;
}

module.exports = {
  record,
  setQr,
  getCurrent: () => current,
  getPulse: () => pulse.slice(),
  getQr: () => ({ qr, qrAt })
};
