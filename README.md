# P2S Bridge — ESP32-C3 + màn hình cho Bambu Lab P2S

ESP32-C3 (màn hình ST7789 320×240) nằm cùng mạng LAN với máy in P2S (Developer mode), đọc trạng thái
máy in qua MQTT/FTPS và nối với server internet `https://bambu.zenix.vn`, để điện thoại có thể:

- xem trạng thái (tiến độ, thời gian còn lại, nhiệt độ, quạt, AMS, cảnh báo HMS)
- tạm dừng / tiếp tục / dừng, bật tắt đèn, đổi tốc độ, gửi G-code
- tải file `.3mf` (đã slice) lên → chép vào thẻ nhớ máy in → in ngay (chọn plate, map khay AMS, tuỳ chọn)
- duyệt / in / xoá file có sẵn trên thẻ nhớ

```
Điện thoại ──HTTPS──> bambu.zenix.vn (Node.js, Docker) <──WSS── ESP32-C3 ──MQTT/FTPS (LAN)──> P2S
```

## Thư mục

| Đường dẫn | Nội dung |
|---|---|
| `firmware/` | Firmware ESP-IDF 5.5 (PlatformIO). `main/secrets.h` chứa WiFi/access code/token (không commit) |
| `server/` | Server Node.js + web app (PWA) cho điện thoại, Dockerfile, docker-compose |
| `tools/gen_fonts.py` | Sinh font bitmap có dấu tiếng Việt (DejaVu Sans) cho màn hình |
| `backup/original_flash_4MB.bin` | Bản sao lưu firmware cũ ("Zenix Clock") |

## Phần cứng (đọc ra từ firmware cũ)

ST7789 320×240 ngang: SCLK=GPIO2, MOSI=GPIO10, CS=GPIO7, DC=GPIO4, RST=GPIO5, SPI 40 MHz, invert màu.
Nút BOOT = GPIO9: **nhấn** = trang thông tin thiết bị, **giữ 5 giây** = chế độ cấu hình
(WiFi `P2S-Bridge-XXXX`, mật khẩu `12345678`, mở `http://192.168.4.1`).
Trang cấu hình cũng mở được ở `http://<IP của ESP32>/` khi đã vào mạng.

## Build & nạp firmware

```powershell
cd firmware
pio run                     # build
pio run -t upload           # nạp (COM5)
```
Nạp nhanh chỉ phần app: `python -m esptool --chip esp32c3 --port COM5 write-flash -z 0x10000 .pio/build/p2s_bridge/firmware.bin`
Khôi phục firmware cũ: `python -m esptool --chip esp32c3 --port COM5 write-flash 0x0 backup/original_flash_4MB.bin`

## Server (VPS: `ssh -p <SSH_PORT> <vps>`)

- Code: `/opt/p2s-bridge`, chạy `docker compose up -d --build` → `127.0.0.1:8460`
- `.env`: `ADMIN_PASSWORD` (mật khẩu web), `DEVICE_TOKEN` (trùng `DEF_DEVICE_TOKEN` trong firmware)
- OpenLiteSpeed vhost: `/usr/local/lsws/conf/vhosts/bambu.zenix.vn/` (proxy + websocket `/ws/`),
  chứng chỉ Let's Encrypt (certbot webroot, tự gia hạn)
- Cập nhật server từ máy này:
  ```bash
  cd server && tar czf - --exclude=node_modules --exclude=data --exclude=.env . | \
    ssh -p <SSH_PORT> <vps> "cd /opt/p2s-bridge && tar xzf - && docker compose up -d --build"
  ```

## Thông báo Telegram

Tab **Nhật ký → Thông báo Telegram**: tạo bot với @BotFather, dán token, bấm Start trong bot rồi bấm
**Liên kết chat**. Báo khi: bắt đầu in, in xong / in lỗi / tạm dừng (kèm **ảnh camera**), cảnh báo HMS,
mất kết nối > 2 phút, chép file. Lệnh trong bot: `/status`, `/anh`. Token lưu ở `/opt/p2s-bridge/data/telegram.json`.

## Camera

P2S phát H.264 1080p qua RTSPS `:322` (LIVE555, digest auth). ESP32 không chuyển được video liên tục,
nên khi cần nó lấy **một khung hình chính** (~100 KB) gửi lên server, server dùng ffmpeg đổi sang JPEG.
Mỗi ảnh mất 3–8 giây. (Cổng 6000 trên P2S không phải luồng JPEG như dòng P1.)

## Cập nhật firmware qua mạng (OTA)

1. Sửa phiên bản trong `firmware/version.txt`, chạy `pio run`.
2. Web app → **Nhật ký → Firmware ESP32** → tải lên `firmware/.pio/build/p2s_bridge/firmware.bin` → **Cập nhật ESP32**.
3. Nếu bản mới không kết nối được server trong 5 phút, ESP32 tự quay về bản cũ (rollback).

## Tự gạt sản phẩm khi in xong (harvest) — dùng cho hàng đợi in

Khi bật, server chèn vào cuối G-code của mỗi file trong hàng đợi (ngay trước `M18`) một đoạn:
bật quạt và chờ bàn PEI nguội → nâng đầu phun cao hơn vật 10mm → với từng làn: đi tới **phía sau**
vật, hạ đầu phun xuống (mặc định 2mm), gạt thẳng ra mép trước (Y=-5) rồi nâng lên. In xong, máy
chụp ảnh gửi Telegram, đếm ngược (mặc định 90 giây, có nút "Dừng hàng đợi") rồi tự in file kế tiếp.

Vì sao phải chèn vào file: G-code kết thúc của P2S tắt động cơ (`M18`); sau đó muốn di chuyển phải
về gốc, mà `G28` dò trục Z ở giữa bàn — đâm thẳng vào vật in.

Điều kiện an toàn (server tự kiểm tra, file không đạt sẽ chờ dọn bàn bằng tay):
- File slice cho P2S, có bed leveling (để biết vị trí vật), vật cao ≤ 60mm, nằm trước Y=200.
- Phải tick đủ checklist (tháo/mở cửa trước, tắt phát hiện cửa mở, có thùng hứng phía trước)
  và **chạy thử trên không** khi bàn trống, quan sát đường đi đúng, rồi mới bật được.
- Tính năng tắt mặc định. In lỗi (FAILED) thì hàng đợi tự dừng, không gạt.

## Ghi chú kỹ thuật

- FTPS của máy in (vsftpd, cổng 990) **bắt buộc TLS session reuse** cho kênh dữ liệu → `ftps.c` dùng mbedTLS trực tiếp.
- Máy in không cho tải file về (RETR bị từ chối), chỉ cho ghi/liệt kê/xoá.
- Khi chép file, ESP32 tạm huỷ client MQTT để có đủ RAM (C3 không có PSRAM), chép xong tự kết nối lại.
  Truyền file dùng flow-control theo "credit" (cửa sổ 24 KB) vì callback WebSocket chạy trong lúc giữ lock của client.
  Tốc độ đo được ~115–135 KB/s (20 MB ≈ 3 phút), giới hạn bởi độ trễ tới VPS chứ không phải máy in.
- Lệnh in (`project_file`) do server tạo; nếu máy in không nhận đường dẫn `file:///sdcard/...`,
  đổi sang `ftp:///...` trong tab **Nhật ký → Cài đặt lệnh in** (không cần nạp lại firmware).
