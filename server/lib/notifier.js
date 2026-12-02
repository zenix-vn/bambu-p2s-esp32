// Turns printer status changes into Telegram notifications.
// Every message uses the same card layout:
//   <icon> TITLE                     (bold)
//   Task name                        (bold)
//   ▰▰▰▰▰▰▱▱▱▱ 62%                  (progress, when relevant)
//   ┃ details (blockquote)
//   problems (expandable blockquote with Bambu's original text)
//   [Ảnh camera] [Trạng thái] [Mở web]   (inline buttons)
'use strict';
const fs = require('fs');
const { esc } = require('./telegram');

const STATE_VN = { RUNNING: 'Đang in', PAUSE: 'Tạm dừng', FINISH: 'Hoàn tất', FAILED: 'Lỗi / đã dừng', PREPARE: 'Đang chuẩn bị', SLICING: 'Đang slice', IDLE: 'Sẵn sàng' };
const STATE_ICON = { RUNNING: '🖨', PAUSE: '⏸', FINISH: '✅', FAILED: '❌', PREPARE: '🔥', SLICING: '⚙️', IDLE: '💤' };
const SPEED = ['', 'Im lặng', 'Tiêu chuẩn', 'Thể thao', 'Tốc độ cao'];
const OFFLINE_DELAY = 120e3;

const fmtMin = (m) => (m > 0 ? (m >= 60 ? `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, '0')}m` : `${Math.round(m)}m`) : '—');
const clock = (t) => new Date(t).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });

function bar(pct, n = 12) {
  const f = Math.round((Math.max(0, Math.min(100, pct)) / 100) * n);
  return `<code>${'▰'.repeat(f)}${'▱'.repeat(n - f)}</code> <b>${pct}%</b>`;
}

// nearest coloured circle for a filament colour (hex "RRGGBB[AA]")
const DOTS = [['⚫', 20, 20, 20], ['⚪', 235, 235, 235], ['🔴', 220, 40, 40], ['🟠', 245, 140, 40], ['🟡', 240, 210, 40],
  ['🟢', 40, 170, 80], ['🔵', 40, 110, 220], ['🟣', 140, 70, 200], ['🟤', 130, 85, 50]];
function dot(hex) {
  const h = String(hex || '').replace('#', '');
  if (h.length < 6) return '◽';
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  // greys: pick black/white by brightness
  if (Math.max(r, g, b) - Math.min(r, g, b) < 28) return (r + g + b) / 3 > 110 ? '⚪' : '⚫';
  let best = DOTS[0], bd = 1e9;
  for (const d of DOTS.slice(2)) { const x = (r - d[1]) ** 2 + (g - d[2]) ** 2 + (b - d[3]) ** 2; if (x < bd) { bd = x; best = d; } }
  return best[0];
}

// Telegram HTML card -> plain text for phone notifications (drops the title line and the progress bar)
function htmlToText(html) {
  return String(html)
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<blockquote[^>]*>/g, '\n').replace(/<\/blockquote>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .split('\n').map((l) => l.trim()).filter((l) => l && !/^[▰▱]/.test(l))
    .slice(1).join('\n');
}

class Notifier {
  constructor(tg, { stateFile, thumbFor, metaFor, baseUrl, log, liveShot, describe, settings, onEvent }) {
    this.tg = tg;
    this.onEvent = onEvent || (() => {});
    this.thumbFor = thumbFor;
    this.metaFor = metaFor || (() => null);
    this.baseUrl = baseUrl;
    this.log = log || (() => {});
    this.liveShot = liveShot;
    this.describe = describe || (() => []);
    this.settings = settings || {};
    this.stateFile = stateFile;
    this.persist = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}; // { startAt, task }
    this.prev = null;
    this.devTimer = null;
    this.devAlerted = false;
    this.prTimer = null;
    this.prAlerted = false;
    this.lastHmsAlert = 0;
    this.lastHumAlert = {};
  }

  savePersist() { try { fs.writeFileSync(this.stateFile, JSON.stringify(this.persist)); } catch {} }

  plateOf(p) {
    const m = String(p.file || '').match(/plate_(\d+)\.gcode/);
    return m ? +m[1] : 1;
  }

  buttons(withPhoto = true) {
    const row = [];
    if (withPhoto) row.push({ text: '📷 Ảnh camera', callback_data: 'snap' });
    row.push({ text: '📊 Trạng thái', callback_data: 'status' });
    return [row, [{ text: '🌐 Mở P2S Bridge', url: this.baseUrl }]];
  }

  // ------------------------------------------------------------ building blocks
  head(icon, title, task) {
    return `${icon} <b>${esc(title)}</b>` + (task ? `\n<b>${esc(task)}</b>` : '');
  }

  temps(p) {
    return `🌡 Đầu phun <b>${Math.round(p.noz)}°</b>/${Math.round(p.nozT)} · Bàn <b>${Math.round(p.bed)}°</b>/${Math.round(p.bedT)} · Buồng <b>${Math.round(p.cham)}°</b>`;
  }

  ams(p) {
    const trays = [];
    (p.ams || []).forEach((a, ai) => (a.tr || []).forEach((t, ti) => { if (t.p) trays.push({ ...t, idx: ai * 4 + ti }); }));
    if (!trays.length) return '';
    return '🎨 ' + trays.map((t) => `${p.trayNow === t.idx ? '▸' : ''}${dot(t.c)} ${esc(t.t)}`).join('  ');
  }

  progress(p) {
    const lines = [bar(p.pct || 0)];
    const q = [];
    if (p.remain > 0) q.push(`⏳ Còn <b>${fmtMin(p.remain)}</b> · xong lúc <b>${clock(Date.now() + p.remain * 60e3)}</b>`);
    if (p.layers) q.push(`🧱 Lớp <b>${p.layer}</b>/${p.layers}` + (p.spd ? ` · tốc độ ${SPEED[p.spd] || ''}` : ''));
    q.push(this.temps(p));
    const a = this.ams(p);
    if (a) q.push(a);
    return lines.join('\n') + `\n<blockquote>${q.join('\n')}</blockquote>`;
  }

  problems(p) {
    const list = this.describe(p);
    if (!list.length) return '';
    return '\n' + list.slice(0, 3).map((x) =>
      `⚠️ <b>${esc(x.module)}</b>${x.vi ? ': ' + esc(x.vi) : ''}\n<blockquote expandable><i>${esc(x.en || 'Không có mô tả')}</i>\n<code>${esc(x.code)}</code></blockquote>`,
    ).join('\n');
  }

  planned(p) {
    const m = this.metaFor(p.task, this.plateOf(p));
    if (!m) return '';
    const parts = [];
    if (m.prediction) parts.push(`⏱ Dự kiến <b>${fmtMin(m.prediction / 60)}</b>`);
    if (m.weight) parts.push(`🧵 <b>${Math.round(m.weight)} g</b>${m.filaments && m.filaments.length ? ' ' + m.filaments.map((f) => `${dot(f.color)} ${esc(f.type)}`).join(' ') : ''}`);
    return parts.length ? parts.join('\n') : '';
  }

  // photo: false | 'thumb' (model preview) | 'live' (camera snapshot, falls back to thumb)
  // data: extra fields for the app event; data.tgButtons: an extra row of Telegram buttons (not sent to the app)
  async send(event, title, html, photo, p, withPhotoButton = true, data = null) {
    const { tgButtons, ...extra } = data || {};
    // every event also goes to the app (push notification), whatever the Telegram settings are
    try { this.onEvent({ event: event || 'info', title, text: htmlToText(html), task: (p && p.task) || '', live: photo === 'live', data: extra }); } catch {}
    if (!this.tg.ready() || !this.tg.cfg.enabled || (event && !this.tg.cfg.events[event])) return;
    let file = null;
    if (photo === 'live' && this.liveShot) file = await this.liveShot().catch(() => null);
    if (!file && photo && p) file = this.thumbFor(p.task, this.plateOf(p));
    const btns = this.buttons(withPhotoButton);
    if (tgButtons) btns.unshift(tgButtons);
    const ok = await this.tg.notify(event, html, file, btns);
    if (ok) this.log(`Telegram: ${title}`);
  }

  // ------------------------------------------------------------ events
  onStatus(p) {
    if (!p) return;
    const prOnline = !!p.online || !!p.paused; // paused = MQTT stopped on purpose during uploads
    if (!prOnline && !this.prTimer && !this.prAlerted) {
      this.prTimer = setTimeout(() => {
        this.prTimer = null;
        this.prAlerted = true;
        this.send('offline', 'Mất kết nối máy in', this.head('📡', 'Mất kết nối máy in') +
          '\n<blockquote>ESP32 vẫn online nhưng không kết nối được tới máy in hơn 2 phút.\nMáy in tắt, đổi IP hoặc mất WiFi?</blockquote>', false, null, false);
      }, OFFLINE_DELAY);
    } else if (prOnline) {
      clearTimeout(this.prTimer);
      this.prTimer = null;
      if (this.prAlerted) { this.prAlerted = false; this.send('offline', 'Máy in kết nối lại', this.head('📡', 'Máy in đã kết nối lại'), false, null, false); }
    }
    if (!p.have || !p.online || !p.state) return;

    const prev = this.prev;
    this.prev = { state: p.state, hms: p.hms || 0 };
    if (!prev) return; // first sample after (re)start: only learn the state

    const s = p.state, ps = prev.state;
    if (s !== ps) {
      if (s === 'RUNNING' && ps !== 'PAUSE') {
        this.persist = { startAt: Date.now(), task: p.task };
        this.savePersist();
        const plan = this.planned(p);
        this.send('start', 'Bắt đầu in', this.head('🖨', 'Bắt đầu in', p.task) + (plan ? `\n<blockquote>${plan}</blockquote>` : '') + '\n' + this.progress(p), 'thumb', p);
      } else if (s === 'RUNNING' && ps === 'PAUSE') {
        this.send('resume', 'Tiếp tục in', this.head('▶️', 'Tiếp tục in', p.task) + '\n' + this.progress(p), false, p);
      } else if (s === 'PAUSE') {
        this.send('pause', 'Tạm dừng', this.head('⏸', 'Máy in đã tạm dừng', p.task) + '\n' + this.progress(p) + this.problems(p), 'live', p);
      } else if (s === 'FINISH' && ['RUNNING', 'PAUSE', 'PREPARE'].includes(ps)) {
        const dur = this.persist.startAt && this.persist.task === p.task ? (Date.now() - this.persist.startAt) / 60e3 : 0;
        const m = this.metaFor(p.task, this.plateOf(p));
        const q = [];
        if (dur) q.push(`⏱ Thời gian in <b>${fmtMin(dur)}</b>`);
        if (m && m.weight) q.push(`🧵 Nhựa <b>${Math.round(m.weight)} g</b>`);
        q.push(`🏁 Kết thúc lúc <b>${clock(Date.now())}</b>`);
        this.send('finish', 'In xong', this.head('✅', 'In xong', p.task) + `\n${bar(100)}\n<blockquote>${q.join('\n')}</blockquote>\n🧹 Lấy sản phẩm ra khỏi bàn trước khi in tiếp.`, 'live', p);
        this.persist = {};
        this.savePersist();
      } else if (s === 'FAILED') {
        this.send('failed', 'In thất bại', this.head('❌', 'In thất bại hoặc đã bị dừng', p.task) + '\n' + this.progress(p) + (this.problems(p) || '\n<i>Không có mã lỗi: có thể lệnh in đã được dừng bằng tay.</i>'), 'live', p);
        this.persist = {};
        this.savePersist();
      }
    }
    if ((p.hms || 0) > prev.hms && s !== 'PAUSE' && s !== 'FAILED' && Date.now() - this.lastHmsAlert > 5 * 60e3) {
      this.lastHmsAlert = Date.now();
      this.send('hms', 'Cảnh báo HMS', this.head('⚠️', `Máy in báo ${p.hms} cảnh báo`, p.task) + this.problems(p) + '\n' + this.progress(p), false, p);
    }
    const lim = +this.settings.amsHumidityAlert || 0;
    if (lim > 0) (p.ams || []).forEach((a, i) => {
      if (a.hr >= lim && Date.now() - (this.lastHumAlert[i] || 0) > 12 * 3600e3) {
        this.lastHumAlert[i] = Date.now();
        this.send('humidity', 'AMS ẩm', this.head('💧', `AMS ${i + 1} đang ẩm`) +
          `\n<blockquote>Độ ẩm <b>${a.hr}%</b> (ngưỡng ${lim}%) · nhiệt độ ${a.tp}°C\nNên sấy nhựa hoặc thay gói hút ẩm.</blockquote>`, false, null, false);
      }
    });
  }

  onDevice(online) {
    if (!online && !this.devTimer && !this.devAlerted) {
      this.devTimer = setTimeout(() => {
        this.devTimer = null;
        this.devAlerted = true;
        this.send('offline', 'ESP32 mất kết nối', this.head('🔌', 'ESP32 mất kết nối') +
          '\n<blockquote>Server không nhận được tín hiệu từ ESP32 hơn 2 phút.\nMất điện, mất WiFi hoặc mất internet?</blockquote>', false, null, false);
      }, OFFLINE_DELAY);
    } else if (online) {
      clearTimeout(this.devTimer);
      this.devTimer = null;
      if (this.devAlerted) { this.devAlerted = false; this.send('offline', 'ESP32 kết nối lại', this.head('🔌', 'ESP32 đã kết nối lại'), false, null, false); }
    }
  }

  onUpload(job) {
    const size = `${(job.size / 1048576).toFixed(1)} MB`;
    if (job.status === 'done') {
      this.send('upload', 'Đã chép file', this.head('📥', job.print ? 'Đã chép file & gửi lệnh in' : 'Đã chép file vào máy in', job.printerName) + `\n<blockquote>📦 ${size}</blockquote>`, false, null, false);
    } else if (job.status === 'error') {
      this.send('upload', 'Chép file lỗi', this.head('📥', 'Chép file thất bại', job.printerName) + `\n<blockquote>⚠️ ${esc(job.err || '')}</blockquote>`, false, null, false);
    }
  }

  statusText(p, device) {
    if (!device.online) return this.head('🔌', 'ESP32 đang offline');
    if (!p) return this.head('⏳', 'Chưa có dữ liệu từ máy in');
    if (p.paused) return this.head('📥', 'ESP32 đang chép file vào máy in') + '\n<i>Trạng thái máy in tạm ngừng cập nhật.</i>';
    if (!p.online) return this.head('📡', 'Chưa kết nối được máy in');
    const busy = ['RUNNING', 'PAUSE', 'PREPARE'].includes(p.state);
    const head = this.head(STATE_ICON[p.state] || '🖨', STATE_VN[p.state] || p.state, busy || p.state === 'FINISH' ? p.task : '');
    if (busy) return head + '\n' + this.progress(p) + this.problems(p);
    const q = [this.temps(p)];
    const a = this.ams(p);
    if (a) q.push(a);
    return head + `\n<blockquote>${q.join('\n')}</blockquote>` + this.problems(p);
  }
}

module.exports = { Notifier, bar, dot, htmlToText };
