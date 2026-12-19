# Pembaruan VM dengan `perbarui`

Perintah `perbarui` di VM (`ben@ben-x200ma`) menarik `main` dari GitHub ke `~/wa-main`,
membandingkannya dengan kode yang berjalan, lalu menerapkan perubahan dengan aman.

## Pemasangan (sekali saja)

```bash
cd ~/wa-main && git pull
bash ~/wa-main/deploy/perbarui.sh --pasang --dasar <commit yang terakhir dipasang>
source ~/.bashrc
perbarui --cek
```

## Pemakaian

| Perintah | Fungsi |
|---|---|
| `perbarui` | Terapkan pembaruan (cadangan, salin, cek sintaks, restart berurutan, health check) |
| `perbarui --cek` | Tampilkan rencana saja, tidak mengubah apa pun |
| `perbarui --sinkron` | Kumpulkan berkas VM yang beda dari repo ke `~/sinkron-<waktu>.tgz` untuk dimasukkan ke repo lewat PR |
| `perbarui --rollback` | Kembalikan berkas pembaruan terakhir dari cadangan |
| `perbarui --ya` | Jangan bertanya saat paket npm berubah |

## Aturan per berkas

Dibandingkan dengan commit acuan (commit yang terakhir diterapkan):

- VM sama dengan acuan, repo berubah: ditimpa versi repo.
- Hanya VM yang berubah: **dipertahankan** dan masuk daftar untuk disinkronkan ke repo.
- Keduanya berubah: VM dipertahankan, versi repo disimpan sebagai `<berkas>.repo-baru`.

Tidak pernah disentuh: `.env`, `clients.json`, `data/`, `auth_session/`, `accounts.json`, `registrations-keputusan.json`, `auth_akun/`, `node_modules`, log, `wa-media`.

## Pengaman

- Cadangan `~/cadangan-wa-<waktu>.tgz` (izin 600, 5 terakhir disimpan).
- `node --check` semua berkas JS sebelum menimpa apa pun.
- Restart berurutan: wa-gateway, wa-api, wa-ui, wa-watchdog (hanya yang berkasnya berubah).
  Bila `ecosystem.config.js` berubah, proses di-`delete` lalu `start` (lihat `docs/operasional.md`, Jebakan 1).
- Pemeriksaan: proses PM2 online dan tidak restart berulang, serta `/health` wa-api.
  Bila gagal, berkas dikembalikan otomatis dan layanan di-restart.
- Batas: `node_modules` tidak dikembalikan oleh rollback bila paket npm berubah.
