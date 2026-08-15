# WA Gateway

Gateway WhatsApp self-hosted untuk aplikasi internal. Satu nomor WhatsApp melayani
beberapa aplikasi sekaligus, dengan routing otomatis, pemantauan, dan panel operator.

**Non-komersial, penggunaan internal.** Bukan produk seperti Fonnte atau WhaCenter.

## Komponen

| Folder | Peran |
|---|---|
| `wa-gateway/` | Koneksi WhatsApp (Baileys), routing antar aplikasi, aturan anti-blokir |
| `wa-api/` | Pintu masuk HTTP tetap untuk aplikasi mana pun — kirim pesan & terima webhook |
| `wa-ui/` | Panel operator web: pemantauan, pengaturan, manajemen integrasi |
| `wa-watchdog/` | Lima lapis deteksi masalah + alert Telegram + healthchecks.io |
| `kitacatat-bridge/` | Jembatan ke kitaCatat (PHP, shared hosting) |
| `elearning-bridge/` | Jembatan ke AdaptLearn PRE (PHP, VPS) |

Seluruh komponen berkomunikasi lewat MQTT (Mosquitto) di mesin yang sama.

## Arsitektur singkat

```
                                    X200MA
  WhatsApp ──── wa-gateway ──┬── MQTT ──┬── kitacatat-bridge ──→ kitaCatat
                             │          ├── elearning-bridge ──→ AdaptLearn PRE
                             │          └── wa-api ──────────→ aplikasi lain
                             │                                  (HTTP + token)
                        wa-watchdog, wa-ua
```

## Prinsip desain

1. **Hanya membalas yang memulai kontak.** Aturan utama yang membedakan sistem ini dari
   pengirim spam. Tidak bisa dilewati lewat jalur mana pun, termasuk API.
2. **Tidak ada jalur broadcast.** Satu permintaan = satu nomor tujuan.
3. **Jeda acak antar pesan** dan batas per nomor per menit.
4. **Setiap komponen punya kredensial MQTT sendiri** dengan ACL sempit.
5. **Panel hanya bisa mengubah yang aman.** Kredensial dan lokasi berkas tidak bisa
   disunting dari antarmuka web.

## Menghubungkan aplikasi baru

1. Pasang Tailscale di mesin aplikasi
2. Panel → Integrasi → buat token
3. Minta nomor penerima mengirim satu pesan ke nomor bot (sekali seumur hidup)
4. `POST http://<ip-tailscale>:8093/send` dengan Bearer token

Panduan lengkap beserta contoh kode ada di halaman **Integrasi** pada panel.

## Konfigurasi

Setiap folder memuat `.env.example`. Salin menjadi `.env` dan isi sesuai lingkungan.
Berkas `.env`, `auth_session/`, dan `clients.json` **tidak pernah disertakan** dalam
repositori ini.

## Dokumentasi

Dokumen desain, roadmap, dan catatan pelajaran ada di `docs/`.
