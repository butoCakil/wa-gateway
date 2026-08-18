# Dokumentasi WA Gateway

| Berkas | Baca kalau ingin tahu |
|---|---|
| [`arsitektur.md`](arsitektur.md) | Bagaimana sistem bekerja dan mengapa dirancang begitu |
| [`operasional.md`](operasional.md) | **Ada masalah? Mulai dari sini.** Diagnosa, jebakan, perintah harian |
| [`integrasi.md`](integrasi.md) | Menghubungkan aplikasi baru |
| [`perjalanan.md`](perjalanan.md) | Riwayat pembangunan, termasuk yang gagal dan sebabnya |
| [`roadmap.md`](roadmap.md) | Status sekarang dan rencana ke depan |

## Ringkasan sistem

Satu nomor WhatsApp (`6285111308087`) melayani beberapa aplikasi internal sekaligus.
Berjalan di satu mesin (X200MA, Zorin OS 17.3) sebagai enam proses PM2.

```
                                   X200MA
   WhatsApp ─── wa-gateway ───┬── MQTT ──── wa-api ──┬──→ kitaCatat
                              │                      ├──→ AdaptLearn PRE
                              │                      ├──→ Presensi
                              │                      └──→ aplikasi lain
                     wa-watchdog · wa-ui                  (HTTP + token)
```

Sejak 18 Agu 2026 **semua aplikasi memakai jalur yang sama** (wa-api). Tidak ada lagi
bridge khusus per aplikasi — kitaCatat dan AdaptLearn diperlakukan persis seperti
aplikasi baru mana pun.

## Prinsip yang tidak dinegosiasikan

1. **Hanya membalas yang memulai kontak.** Ini yang membedakan sistem ini dari pengirim
   spam. Berlaku di semua jalur, termasuk API. Tidak ada pengecualian.
2. **Tidak ada jalur broadcast.** Satu permintaan = satu nomor tujuan.
3. **Jeda acak antar pesan** dan batas per nomor per menit.
4. **Setiap komponen punya kredensial MQTT sendiri** dengan ACL sempit.
5. **Panel tidak bisa mengubah yang berbahaya.** Kredensial dan lokasi berkas hanya
   lewat SSH.

## Kalau Anda baru membaca ini setelah lama

Tiga hal yang paling sering menyelamatkan waktu:

```bash
# 1. Apakah .env benar-benar terpakai? (angka harus SAMA)
for d in wa-gateway wa-api wa-watchdog wa-ui; do
  n=$(grep -cE '^[A-Z0-9_]+=' ~/$d/.env)
  inj=$(pm2 logs $d --lines 20 --nostream 2>/dev/null | grep -o 'injected env ([0-9]*)' | tail -1)
  echo "$d: .env=$n  $inj"
done

# 2. Apakah tiap proses memakai user MQTT yang benar?
sudo tail -30 /var/log/mosquitto/mosquitto.log | grep "New client" | tail -6

# 3. Apakah batas memori PM2 sesuai berkas config?
for p in wa-gateway wa-api wa-watchdog wa-ui; do
  v=$(pm2 describe $p 2>/dev/null | grep -i "max memory restart" | grep -o '[0-9]\+')
  echo "$p: $((v/1048576)) MB"
done
```

Ketiganya lahir dari insiden nyata. Penjelasannya di [`operasional.md`](operasional.md).
