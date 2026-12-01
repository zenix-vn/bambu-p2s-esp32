# P2S Bridge — remote control for the Bambu Lab P2S

**[English](#english)** · **[Tiếng Việt](#tiếng-việt)**

```
Phone / browser ──HTTPS──> Server (Node.js, Docker) <──WSS── ESP32-C3 + screen ──MQTT / FTPS (LAN)──> Bambu Lab P2S
```

---

## English

An ESP32-C3 with a 320×240 ST7789 screen sits on the same LAN as a Bambu Lab P2S (Developer / LAN mode).
It reads the printer over MQTT and FTPS and keeps a WebSocket connection to your own internet server,
so you can watch and drive the printer from anywhere — web app (PWA), Android app or Telegram — without Bambu Cloud.

### Features

- **Live status**: progress, time left, layers, temperatures, fans, AMS trays and humidity, HMS errors with descriptions.
- **Controls**: pause / resume / stop (with confirmation), chamber light, speed level, G-code console,
  preheat / cool down / home, AMS load / unload, AMS drying.
- **Printing from three sources**: a file from your phone, a file stored on the server, or a file already on
  the printer's USB drive (with plate thumbnails). Choose plate, AMS tray mapping, bed leveling, timelapse, calibrations.
- **Server-side slicing**: upload `.stl / .obj / .step` (or an unsliced `.3mf`), pick quality, filament and supports;
  Bambu Studio CLI produces a ready `.gcode.3mf`.
- **Print queue** with optional **automatic part removal (harvest)** between jobs.
- **History** with filament use and cost.
- **Camera snapshots** (key frames from the printer's RTSPS stream).
- **Telegram notifications** with photos; bot commands `/status`, `/anh` (photo).
- **Read-only share links** for status + camera.
- **ESP32 screen**: printing (progress ring, thumbnail, finish time), idle clock, done / error, file copy,
  connection problems, setup and info screens with QR codes.
- **OTA firmware updates** from the web app, with automatic rollback.

### Repository layout

| Path | Contents |
|---|---|
| `firmware/` | ESP-IDF 5.5 firmware (PlatformIO). Copy `main/secrets.example.h` to `main/secrets.h` (git-ignored). Version in `version.txt`. |
| `server/` | Node.js server + web app (`public/`), Dockerfile, `docker-compose.yml`, `.env.example` |
| `server/slicer/` | Bambu Studio CLI container used for slicing (internal only) |
| `android/` | Android app (Kotlin, Jetpack Compose, Material 3) |
| `tools/gen_fonts.py` | Generates the screen fonts (Inter, with Vietnamese glyphs) and icons |

### Requirements

- Bambu Lab P2S with **LAN mode + Developer mode** enabled; note its IP, serial number and access code.
- ESP32-C3 board with ST7789 320×240 (pins below), 4 MB flash.
- A Linux server with Docker and a domain with HTTPS (reverse proxy must pass WebSockets on `/ws/`).
- To build: PlatformIO (firmware), Android Studio / JDK 17 (app).

### 1. Server

```bash
cd server
cp .env.example .env        # set ADMIN_PASSWORD (web login) and DEVICE_TOKEN (shared with the ESP32)
docker compose up -d --build   # listens on 127.0.0.1:8460
```

Put a reverse proxy with HTTPS in front of `127.0.0.1:8460` (including WebSocket upgrade on `/ws/`).
Data (uploaded files, history, settings, Telegram config) lives in `server/data/`.

Updating a remote server from your machine:

```bash
cd server && tar czf - --exclude=node_modules --exclude=data --exclude=.env . | \
  ssh -p <SSH_PORT> <server> "cd /opt/p2s-bridge && tar xzf - && docker compose up -d --build"
```

### 2. Firmware

Hardware (ST7789, landscape): SCLK=GPIO2, MOSI=GPIO10, CS=GPIO7, DC=GPIO4, RST=GPIO5, SPI 40 MHz, inverted colors.
BOOT button = GPIO9.

```powershell
cd firmware
copy main\secrets.example.h main\secrets.h   # optional defaults: WiFi, printer IP/serial/access code, server URL, token
pio run                 # build
pio run -t upload       # flash over USB (first time only)
```

**First setup on the device**: hold **BOOT for 5 s** → the ESP32 opens WiFi `P2S-Bridge-XXXX`
(password `12345678`) → browse to `http://192.168.4.1` and enter WiFi, printer IP, serial, access code,
server URL `wss://your-domain/ws/device` and the `DEVICE_TOKEN`.
Once on your network, the same page is at `http://<esp32-ip>/`. A short press on BOOT shows the info screen.

**OTA updates**: bump `firmware/version.txt`, run `pio run`, then in the web app go to
**Log → ESP32 firmware**, upload `firmware/.pio/build/p2s_bridge/firmware.bin` and press **Cập nhật ESP32** (Update ESP32).
If the new build cannot reach the server within 5 minutes, the ESP32 rolls back to the previous one.

### 3. Using it

Open your domain, log in with `ADMIN_PASSWORD` (or use the Android app with the same server URL and password).

- **Status** tab: live view, camera, controls.
- **Print new file**: upload a sliced `.gcode.3mf` (or a model to slice on the server) → copy to the printer → print, or add to the queue.
- **USB**: files on the printer's USB drive (root and `/cache`), newest first → print or delete.
- **History**: past prints, filament and cost.
- **Log**: event log, print settings, Telegram, share links, harvest, ESP32 firmware.

**Telegram**: create a bot with @BotFather, paste the token in **Log → Telegram**, press Start in the bot,
then **Liên kết chat** (Link chat). You get messages when a print starts, finishes, fails or pauses (with a photo), on HMS
warnings, when the connection is lost for more than 2 minutes, and when a file copy completes.

### 4. Automatic part removal (harvest)

Chosen **per print**: the print dialog (web and Android) has a switch "Tự gạt vật khi in xong" (remove the part when done).
When it is on, the server inserts a removal sequence into the print file, just before the final `M18`:

1. fans on, wait for the PEI plate to cool (default 20 min);
2. loosen the part with short nudges (default 3 rounds of 3 mm) from the right, from the left and from the front
   (pushing backwards);
3. push the part to the **left**, over the plate edge, in lanes across its depth, so it drops into the gap between the plate
   and the chamber wall on the camera side.

The nozzle never pushes towards the front: the PEI sheet is held only by magnets and two pins at its back edge, and the first
real test (pushing to the front) dragged the whole sheet out. No need to open the door.

Why it must be inside the job: the stock P2S end G-code turns the motors off (`M18`). Moving afterwards needs homing, and
`G28` probes Z in the middle of the bed, straight into the part.

Before the switch can be used (web app → **Log → Gạt vật**):

1. Tick the checklist: PEI sheet on both back pins, left gap clear, parts on the chamber floor are removed regularly,
   files sliced with bed leveling.
2. With an **empty bed**, run the **dry run**. Everything happens in the air: the nudges, the push to the left, then a slow run
   along the left gap over the allowed Y range. Confirm with **Đường đi đúng** if nothing collides. Changing the push target X
   or the Y range requires a new dry run.

Requirements per file: sliced for the P2S with **bed leveling on** (the part position is read from `G29`), not taller than the
limit (default 30 mm, it has to drop through the gap), inside the allowed Y range and far enough from the right and left edges
for the toolhead to go down beside it. A server file that does not qualify is refused when printing with the switch on; a file
on the printer's USB is downloaded through the ESP32, checked, patched and copied back as `<name>_harvest.gcode.3mf`
(the original is never modified); if it does not qualify it is printed without removal and you get a warning.

While the sweep runs, the status screen (web and app) shows the phase with a countdown: finishing → cooling → removing the
part → done. In the queue, the next file starts automatically after a countdown (default 90 s, can be stopped) only when the
previous print had the removal enabled. A failed print pauses the queue.

### 5. Android app

```powershell
cd android
$env:JAVA_HOME = "C:\Program Files\Android\Android Studio\jbr"
./gradlew assembleRelease
adb install -r app/build/outputs/apk/release/app-release.apk
```

Same API as the web app: live status over WebSocket, camera, controls, printing from phone / server / printer USB,
queue, history, server-side slicing. Opening a `.3mf` / `.stl` shared from another app (Zalo, Drive…) uploads it. The web UI is in Vietnamese; button names are quoted as shown.

### Technical notes

- **Start print**: the P2S accepts `project_file` only with `url: "ftp:///<file>"` (default).
  `file:///sdcard/<file>` makes the printer raise HMS **0500_4002** ("Unsupported print file path or name").
  While a print error is pending, every new `project_file` is refused with `ERROR STATE`; the server therefore
  sends `clean_print_error` first whenever the printer reports an error.
- Printer FTPS (vsftpd, port 990) **requires TLS session reuse** on the data channel → `ftps.c` uses mbedTLS directly.
  Downloads (`RETR`) are refused; only list / upload / delete work.
- The ESP32-C3 has no PSRAM: during uploads the MQTT client is torn down and recreated afterwards.
  Uploads use credit-based flow control (24 KB window); ~115–135 KB/s (20 MB ≈ 3 min), bounded by latency to the server.
- Camera: the P2S streams H.264 1080p over RTSPS `:322`. The ESP32 grabs one key frame (~100 KB) and the server
  converts it to JPEG with ffmpeg (3–8 s per photo). Port 6000 is **not** a P1-style JPEG stream on the P2S.
- Server-side slicing runs the official Bambu Studio Linux CLI in the `p2s-slicer` container (4 GB RAM / 2 CPU,
  not exposed). Thumbnails for models are rendered by the server (`lib/stlthumb.js`).
- Screen debugging: `http://<esp32-ip>/api/mirror?on=1[&screen=N]` streams every draw over USB serial.
- Opening the ESP32's serial port with DTR/RTS asserted resets the chip; disable them when monitoring.

---

## Tiếng Việt

ESP32-C3 có màn hình ST7789 320×240 đặt cùng mạng LAN với máy in Bambu Lab P2S (chế độ LAN / Developer).
Thiết bị đọc máy in qua MQTT và FTPS, đồng thời giữ kết nối WebSocket tới server riêng của bạn trên internet,
nhờ đó bạn theo dõi và điều khiển máy in từ bất cứ đâu — web app (PWA), app Android hoặc Telegram — không cần Bambu Cloud.

### Tính năng

- **Trạng thái trực tiếp**: tiến độ, thời gian còn lại, số lớp, nhiệt độ, quạt, khay và độ ẩm AMS, lỗi HMS kèm mô tả.
- **Điều khiển**: tạm dừng / tiếp tục / dừng (có xác nhận), đèn buồng in, mức tốc độ, gửi G-code,
  làm nóng / làm nguội / về gốc, nạp / rút nhựa AMS, sấy nhựa AMS.
- **In từ 3 nguồn**: file trên điện thoại, file trên server, hoặc file có sẵn trong USB máy in (có ảnh xem trước).
  Chọn plate, map khay AMS, cân bàn, timelapse, hiệu chuẩn.
- **Slice trên server**: tải lên `.stl / .obj / .step` (hoặc `.3mf` chưa slice), chọn chất lượng, loại nhựa, support;
  Bambu Studio CLI xuất ra file `.gcode.3mf` sẵn sàng in.
- **Hàng đợi in**, có thể **tự gạt vật khỏi bàn (harvest)** giữa các lần in.
- **Lịch sử** in kèm lượng nhựa và chi phí.
- **Chụp ảnh camera** (khung hình chính từ luồng RTSPS của máy in).
- **Thông báo Telegram** kèm ảnh; lệnh trong bot `/status`, `/anh`.
- **Link chia sẻ chỉ xem** trạng thái và camera.
- **Màn hình ESP32**: đang in (vòng tiến độ, thumbnail, giờ xong), đồng hồ khi rảnh, hoàn tất / lỗi, đang chép file,
  mất kết nối, màn cài đặt và thông tin có mã QR.
- **Cập nhật firmware qua mạng (OTA)** từ web app, tự quay về bản cũ nếu lỗi.

### Thư mục

| Đường dẫn | Nội dung |
|---|---|
| `firmware/` | Firmware ESP-IDF 5.5 (PlatformIO). Chép `main/secrets.example.h` thành `main/secrets.h` (không commit). Phiên bản ở `version.txt`. |
| `server/` | Server Node.js + web app (`public/`), Dockerfile, `docker-compose.yml`, `.env.example` |
| `server/slicer/` | Container Bambu Studio CLI để slice (chỉ dùng nội bộ) |
| `android/` | App Android (Kotlin, Jetpack Compose, Material 3) |
| `tools/gen_fonts.py` | Sinh font màn hình (Inter, có dấu tiếng Việt) và icon |

### Yêu cầu

- Máy in Bambu Lab P2S bật **LAN mode + Developer mode**; ghi lại IP, số serial và access code.
- Board ESP32-C3 có màn ST7789 320×240 (chân ở dưới), flash 4 MB.
- Server Linux có Docker, tên miền có HTTPS (reverse proxy phải chuyển WebSocket ở `/ws/`).
- Để build: PlatformIO (firmware), Android Studio / JDK 17 (app).

### 1. Server

```bash
cd server
cp .env.example .env        # đặt ADMIN_PASSWORD (mật khẩu web) và DEVICE_TOKEN (dùng chung với ESP32)
docker compose up -d --build   # chạy ở 127.0.0.1:8460
```

Đặt reverse proxy có HTTPS trước `127.0.0.1:8460` (kể cả nâng cấp WebSocket ở `/ws/`).
Dữ liệu (file tải lên, lịch sử, cài đặt, cấu hình Telegram) nằm trong `server/data/`.

Cập nhật server từ máy của bạn:

```bash
cd server && tar czf - --exclude=node_modules --exclude=data --exclude=.env . | \
  ssh -p <SSH_PORT> <server> "cd /opt/p2s-bridge && tar xzf - && docker compose up -d --build"
```

### 2. Firmware

Phần cứng (ST7789, nằm ngang): SCLK=GPIO2, MOSI=GPIO10, CS=GPIO7, DC=GPIO4, RST=GPIO5, SPI 40 MHz, đảo màu.
Nút BOOT = GPIO9.

```powershell
cd firmware
copy main\secrets.example.h main\secrets.h   # giá trị mặc định (tuỳ chọn): WiFi, IP/serial/access code máy in, URL server, token
pio run                 # build
pio run -t upload       # nạp qua USB (chỉ lần đầu)
```

**Cài đặt lần đầu trên thiết bị**: **giữ nút BOOT 5 giây** → ESP32 phát WiFi `P2S-Bridge-XXXX`
(mật khẩu `12345678`) → mở `http://192.168.4.1`, nhập WiFi, IP máy in, serial, access code,
URL server `wss://ten-mien/ws/device` và `DEVICE_TOKEN`.
Khi đã vào mạng, trang này mở ở `http://<ip-esp32>/`. Nhấn nhanh BOOT để xem màn thông tin.

**Cập nhật OTA**: tăng số trong `firmware/version.txt`, chạy `pio run`, rồi trên web app vào
**Nhật ký → Firmware ESP32**, tải lên `firmware/.pio/build/p2s_bridge/firmware.bin` và bấm **Cập nhật ESP32**.
Nếu bản mới không kết nối được server trong 5 phút, ESP32 tự quay về bản cũ.

### 3. Sử dụng

Mở tên miền của bạn, đăng nhập bằng `ADMIN_PASSWORD` (hoặc dùng app Android với cùng URL server và mật khẩu).

- **Trạng thái**: xem trực tiếp, camera, điều khiển.
- **In file mới**: tải lên file `.gcode.3mf` đã slice (hoặc mô hình để slice trên server) → chép vào máy in → in, hoặc thêm vào hàng đợi.
- **USB**: file trong USB máy in (thư mục gốc và `/cache`), mới nhất trước → in hoặc xoá.
- **Lịch sử**: các lần in, lượng nhựa và chi phí.
- **Nhật ký**: nhật ký sự kiện, cài đặt lệnh in, Telegram, link chia sẻ, gỡ vật, firmware ESP32.

**Telegram**: tạo bot bằng @BotFather, dán token vào **Nhật ký → Telegram**, bấm Start trong bot,
rồi bấm **Liên kết chat**. Bạn nhận tin khi bắt đầu in, in xong, in lỗi hoặc tạm dừng (kèm ảnh), khi có cảnh báo HMS,
khi mất kết nối quá 2 phút, và khi chép file xong.

### 4. Tự gạt vật khỏi bàn (harvest)

Chọn **cho từng lần in**: hộp thoại in (web và app Android) có công tắc **Tự gạt vật khi in xong**. Khi bật, server chèn quy trình
gạt vào file in, ngay trước lệnh `M18` cuối cùng:

1. bật quạt, chờ bàn PEI nguội (mặc định 20 phút);
2. đẩy nhẹ cho vật bong khỏi tấm PEI (mặc định 3 vòng, mỗi lần 3 mm): từ bên phải, từ bên trái và từ phía trước đẩy ra sau;
3. đẩy vật sang **trái** qua mép bàn theo nhiều đường, để vật rơi xuống khe giữa bàn và thành máy (phía đặt camera).

Đầu in không bao giờ đẩy ra phía trước: tấm PEI chỉ giữ bằng nam châm và 2 chốt ở mép sau. Lần test thật đầu tiên (đẩy ra trước)
đã kéo cả tấm PEI ra cửa. Không cần mở cửa máy in.

Vì sao phải chèn vào file in: G-code kết thúc của P2S tắt động cơ (`M18`). Muốn di chuyển sau đó phải về gốc, mà `G28` dò trục Z ở
giữa bàn, đâm thẳng vào vật in.

Trước khi dùng được công tắc (web app → **Nhật ký → Gạt vật**):

1. Tick checklist: tấm PEI lắp đúng 2 chốt sau, khe trái thông thoáng, thường xuyên lấy vật rơi dưới đáy buồng in,
   slice có bật bed leveling.
2. Khi **bàn trống**, bấm **Chạy thử trên không**: máy chạy các lần đẩy nhẹ, đẩy sang trái, rồi đi chậm dọc khe trái trong vùng Y
   cho phép, tất cả ở trên cao. Không va chạm gì thì bấm **Đường đi đúng**. Đổi "Đẩy tới X" hoặc vùng Y thì phải chạy thử lại.

Yêu cầu với file: slice cho P2S và **bật bed leveling** (vị trí vật lấy từ dòng `G29`), không cao quá giới hạn (mặc định 30 mm,
vật phải lọt khe), nằm trong vùng Y cho phép và đủ xa mép trái/phải để đầu in hạ xuống cạnh vật. File trên server không đạt sẽ bị
từ chối khi bật công tắc. File trong USB máy in được tải về qua ESP32, kiểm tra, chèn quy trình gạt và chép lại thành
`<tên>_harvest.gcode.3mf` (file gốc giữ nguyên); nếu không đạt thì vẫn in file gốc, không gạt, và có cảnh báo.

Trong lúc gạt, màn hình trạng thái (web và app) hiện giai đoạn kèm đếm ngược: đang kết thúc in → chờ nguội → đang gạt → đã gạt.
Trong hàng đợi, file kế tiếp chỉ tự in sau khi đếm ngược (mặc định 90 giây, có thể dừng) nếu lần in trước có bật gạt vật.
In lỗi thì hàng đợi tự dừng.

### 5. App Android

```powershell
cd android
$env:JAVA_HOME = "C:\Program Files\Android\Android Studio\jbr"
./gradlew assembleRelease
adb install -r app/build/outputs/apk/release/app-release.apk
```

Dùng chung API với web app: trạng thái trực tiếp qua WebSocket, camera, điều khiển, in từ điện thoại / server / USB máy in,
hàng đợi, lịch sử, slice trên server. Mở file `.3mf` / `.stl` được chia sẻ từ app khác (Zalo, Drive…) để tải lên.

### Ghi chú kỹ thuật

- **Lệnh in**: P2S chỉ nhận `project_file` với `url: "ftp:///<file>"` (mặc định).
  `file:///sdcard/<file>` làm máy in báo lỗi HMS **0500_4002** ("Unsupported print file path or name").
  Khi còn lỗi in treo, mọi lệnh `project_file` mới đều bị từ chối với `ERROR STATE`; vì vậy server tự gửi
  `clean_print_error` trước khi in nếu máy in đang báo lỗi.
- FTPS của máy in (vsftpd, cổng 990) **bắt buộc TLS session reuse** cho kênh dữ liệu → `ftps.c` dùng mbedTLS trực tiếp.
  Máy in không cho tải file về (`RETR` bị từ chối), chỉ cho liệt kê / ghi / xoá.
- ESP32-C3 không có PSRAM: khi chép file, client MQTT bị huỷ rồi tạo lại sau đó.
  Truyền file dùng flow-control theo "credit" (cửa sổ 24 KB); tốc độ ~115–135 KB/s (20 MB ≈ 3 phút), giới hạn bởi độ trễ tới server.
- Camera: P2S phát H.264 1080p qua RTSPS `:322`. ESP32 lấy một khung hình chính (~100 KB), server đổi sang JPEG bằng
  ffmpeg (3–8 giây mỗi ảnh). Cổng 6000 trên P2S **không** phải luồng JPEG như dòng P1.
- Slice trên server dùng Bambu Studio CLI bản Linux chính hãng trong container `p2s-slicer` (4 GB RAM / 2 CPU,
  không mở ra ngoài). Ảnh xem trước của mô hình do server tự vẽ (`lib/stlthumb.js`).
- Gỡ lỗi màn hình: `http://<ip-esp32>/api/mirror?on=1[&screen=N]` gửi mọi lần vẽ ra cổng USB serial.
- Mở cổng serial của ESP32 với DTR/RTS bật sẽ reset chip; hãy tắt chúng khi theo dõi log.
