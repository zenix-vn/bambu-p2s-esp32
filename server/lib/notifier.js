// Turns printer status changes into Telegram notifications.
'use strict';
const fs = require('fs');
const { esc } = require('./telegram');

const STATE_VN = { RUNNING: 'Đang in', PAUSE: 'Tạm dừng', FINISH: 'Hoàn tất', FAILED: 'Lỗi / đã dừng', PREPARE: 'Chuẩn bị', SLICING: 'Đang slice', IDLE: 'Sẵn sàng' };
const OFFLINE_DELAY = 120e3;

const fmtMin = (m) => (m > 0 ? (m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}m`) : '—');
const clock = (t) => new Date(t).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });
const hex = (n) => '0x' + (+n >>> 0).toString(16).toUpperCase().padStart(8, '0');

class Notifier {
  constructor(tg, { stateFile, thumbFor, baseUrl, log, liveShot, describe, settings }) {
    this.liveShot = liveShot;
    this.describe = describe || (() => []);
    this.settings = settings || {};
    this.lastHumAlert = {};
    this.tg = tg;
    this.thumbFor = thumbFor;
    this.baseUrl = baseUrl;
    this.log = log || (() => {});
    this.stateFile = stateFile;
    this.persist = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}; // { startAt, task }
    this.prev = null;
    this.devTimer = null;
    this.devAlerted = false;
    this.prTimer = null;
    this.prAlerted = false;
    this.lastHmsAlert = 0;
  }

  savePersist() {
    try { fs.writeFileSync(this.stateFile, JSON.stringify(this.persist)); } catch {}
  }

  footer() {
    return `\n<a href="${this.baseUrl}">Mở P2S Bridge</a>`;
  }

  summary(p) {
    const lines = [];
    if (p.task) lines.push(`📄 ${esc(p.task)}`);
    if (p.layers) lines.push(`📊 ${p.pct}% · lớp ${p.layer}/${p.layers}`);
    if (p.remain > 0 && (p.state === 'RUNNING' || p.state === 'PAUSE')) lines.push(`⏳ Còn ${fmtMin(p.remain)} · xong lúc ~${clock(Date.now() + p.remain * 60e3)}`);
    lines.push(`🌡 Đầu phun ${Math.round(p.noz)}/${p.nozT}° · bàn ${Math.round(p.bed)}/${p.bedT}° · buồng ${p.cham}°`);
    return lines.join('\n');
  }

  problems(p) {
    const list = this.describe(p);
    if (!list.length) return '';
    return '\n' + list.slice(0, 4).map((x) => `⚠ ${x.vi ? esc(x.vi) + '\n   ' : ''}<i>${esc(x.en || 'không có mô tả')}</i> <code>${x.code}</code>`).join('\n');
  }

  plateOf(p) {
    const m = String(p.file || '').match(/plate_(\d+)\.gcode/);
    return m ? +m[1] : 1;
  }

  // photo: false | 'thumb' (model preview) | 'live' (camera snapshot, falls back to thumb)
  async send(event, title, body, photo, p) {
    if (!this.tg.ready() || !this.tg.cfg.enabled || (event && !this.tg.cfg.events[event])) return;
    const html = `<b>${title}</b>\n${body}${this.footer()}`;
    let file = null;
    if (photo === 'live' && this.liveShot) file = await this.liveShot().catch(() => null);
    if (!file && photo && p) file = this.thumbFor(p.task, this.plateOf(p));
    const ok = await this.tg.notify(event, html, file);
    if (ok) this.log(`Telegram: ${title}`);
  }

  onStatus(p) {
    if (!p) return;
    // printer connection watch (ignore intentional MQTT pause during uploads)
    const prOnline = !!p.online || !!p.paused;
    if (!prOnline && !this.prTimer && !this.prAlerted) {
      this.prTimer = setTimeout(() => {
        this.prTimer = null;
        this.prAlerted = true;
        this.send('offline', '📡 Mất kết nối máy in', 'ESP32 vẫn online nhưng không kết nối được MQTT tới máy in hơn 2 phút (máy in tắt, đổi IP hoặc mất WiFi?).');
      }, OFFLINE_DELAY);
    } else if (prOnline) {
      clearTimeout(this.prTimer);
      this.prTimer = null;
      if (this.prAlerted) {
        this.prAlerted = false;
        this.send('offline', '📡 Máy in đã kết nối lại', '');
      }
    }
    if (!p.have || !p.online || !p.state) return;

    const prev = this.prev;
    this.prev = { state: p.state, hms: p.hms || 0, err: p.err || 0 };
    if (!prev) return; // first sample after (re)start: just learn the state

    const s = p.state, ps = prev.state;
    if (s !== ps) {
      if (s === 'RUNNING' && ps !== 'PAUSE') {
        this.persist = { startAt: Date.now(), task: p.task };
        this.savePersist();
        this.send('start', '🖨 Bắt đầu in', this.summary(p), 'thumb', p);
      } else if (s === 'RUNNING' && ps === 'PAUSE') {
        this.send('resume', '▶ Tiếp tục in', this.summary(p), false, p);
      } else if (s === 'PAUSE') {
        this.send('pause', '⏸ Máy in đã tạm dừng', this.summary(p) + (this.problems(p) || (p.err ? `\n⚠ Mã lỗi ${hex(p.err)}` : '')), 'live', p);
      } else if (s === 'FINISH' && ['RUNNING', 'PAUSE', 'PREPARE'].includes(ps)) {
        const dur = this.persist.startAt && this.persist.task === p.task ? Math.round((Date.now() - this.persist.startAt) / 60e3) : 0;
        const body = (p.task ? `📄 ${esc(p.task)}\n` : '') + (dur ? `⏱ Thời gian in: ${fmtMin(dur)}\n` : '') + '🧹 Nhớ lấy vật in ra khỏi bàn trước khi in tiếp.';
        this.send('finish', '✅ In xong!', body, 'live', p);
        this.persist = {};
        this.savePersist();
      } else if (s === 'FAILED') {
        const why = this.problems(p) || (p.err ? `\n⚠ Mã lỗi ${hex(p.err)}` : '\n(Lệnh in bị dừng hoặc gặp lỗi)');
        this.send('failed', '❌ In thất bại / đã dừng', this.summary(p) + why, 'live', p);
        this.persist = {};
        this.savePersist();
      }
    }
    // new HMS warnings while printing (throttled)
    if ((p.hms || 0) > prev.hms && s !== 'PAUSE' && s !== 'FAILED' && Date.now() - this.lastHmsAlert > 5 * 60e3) {
      this.lastHmsAlert = Date.now();
      this.send('hms', '⚠ Cảnh báo HMS mới', `Máy in báo ${p.hms} cảnh báo.${this.problems(p)}\n` + this.summary(p), false, p);
    }
    // humid AMS (firmware >= 1.3 reports the raw % as "hr"), at most every 12 h per AMS
    const lim = +this.settings.amsHumidityAlert || 0;
    if (lim > 0) (p.ams || []).forEach((a, i) => {
      if (a.hr >= lim && Date.now() - (this.lastHumAlert[i] || 0) > 12 * 3600e3) {
        this.lastHumAlert[i] = Date.now();
        this.send('humidity', `💧 AMS ${i + 1} đang ẩm (${a.hr}%)`, `Độ ẩm trong AMS ${i + 1} là ${a.hr}% (ngưỡng ${lim}%). Nên sấy nhựa hoặc thay gói hút ẩm.`);
      }
    });
  }

  onDevice(online) {
    if (!online && !this.devTimer && !this.devAlerted) {
      this.devTimer = setTimeout(() => {
        this.devTimer = null;
        this.devAlerted = true;
        this.send('offline', '🔌 ESP32 mất kết nối', 'Server không nhận được tín hiệu từ ESP32 hơn 2 phút (mất điện, mất WiFi hoặc mất internet?).');
      }, OFFLINE_DELAY);
    } else if (online) {
      clearTimeout(this.devTimer);
      this.devTimer = null;
      if (this.devAlerted) {
        this.devAlerted = false;
        this.send('offline', '🔌 ESP32 đã kết nối lại', '');
      }
    }
  }

  onUpload(job) {
    if (job.status === 'done') {
      this.send('upload', job.print ? '📥 Đã chép file & gửi lệnh in' : '📥 Đã chép file vào máy in', `📄 ${esc(job.printerName)} (${(job.size / 1048576).toFixed(1)} MB)`);
    } else if (job.status === 'error') {
      this.send('upload', '📥 Chép file thất bại', `📄 ${esc(job.printerName)}\n⚠ ${esc(job.err || '')}`);
    }
  }

  statusText(p, device) {
    if (!device.online) return '🔌 ESP32 đang offline.';
    if (!p) return 'Chưa có dữ liệu từ máy in.';
    if (p.paused) return '📥 ESP32 đang chép file vào máy in, trạng thái tạm ngừng cập nhật.';
    if (!p.online) return '📡 ESP32 online nhưng chưa kết nối được máy in.';
    return `<b>${STATE_VN[p.state] || esc(p.state)}</b>\n${this.summary(p)}${this.problems(p)}`;
  }
}

module.exports = { Notifier };
