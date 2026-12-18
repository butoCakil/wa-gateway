const ops = require('./ops');
const registry = require('./registry');

const unquote = (v) => {
  const s = String(v == null ? '' : v).trim();
  return s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))
    ? s.slice(1, -1) : s;
};

/**
 * Menyusun nilai efektif semua pengaturan per proses.
 *
 * Aturan sumber (sama dengan perilaku kode): nilai kosong di .env dianggap tidak
 * diisi dan jatuh ke bawaan kode. Yang ditampilkan adalah isi BERKAS .env; proses
 * yang belum di-restart sejak berkas diubah masih memakai nilai lama.
 * Rahasia tidak pernah dikembalikan: hanya `secretLen` (jumlah karakter).
 *
 * @param envPaths  { gateway, api, watchdog } lokasi berkas .env (boleh kosong)
 * @param procEnv   process.env milik panel (sumber untuk proses 'ui')
 */
function build(envPaths, procEnv) {
  return registry.SERVICES.map((svc) => {
    const path = svc.envKey ? (envPaths[svc.id] || '') : '';
    let values = null;
    let sourceLabel = '.env';
    let available = true;
    let reason = null;

    if (svc.id === 'ui') {
      values = procEnv;
      sourceLabel = 'lingkungan proses (.env panel)';
    } else if (!path) {
      available = false;
      reason = `Lokasi .env ${svc.title} belum diatur. Isi ${svc.envKey} di .env panel.`;
    } else {
      values = ops.readEnvAll(path);
      if (!Object.keys(values).length) {
        available = false;
        reason = `Berkas ${path} tidak terbaca atau kosong.`;
      }
    }

    const rows = svc.keys.map((def) => {
      const raw = available ? unquote(values[def.key]) : '';
      const set = raw !== '';
      const hasDef = def.def !== null && def.def !== undefined;
      const effective = set ? raw : (hasDef ? def.def : '');
      let source;
      if (!available) source = 'tidak diketahui';
      else if (set) source = sourceLabel;
      else if (hasDef) source = 'bawaan kode';
      else source = def.required ? 'belum diisi (wajib)' : 'belum diisi';
      const secret = def.type === 'secret';
      return {
        def,
        source,
        set,
        missingRequired: available && !set && !hasDef && !!def.required,
        // Rahasia: nilai tidak pernah dikirim ke browser.
        effective: secret ? '' : effective,
        secretLen: secret && set ? raw.length : 0,
        changed: available && set && hasDef && raw !== def.def
      };
    });
    return { ...svc, path, available, reason, rows };
  });
}

module.exports = { build, unquote };
