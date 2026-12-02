// P2S Bridge server
//  - ESP32 connects to  /ws/device  (Authorization: Bearer DEVICE_TOKEN)
//  - Phone / browser uses the web app at  /  (password login) + /ws/client for live updates
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const { parse3mf } = require('./lib/threemf');
const { Telegram } = require('./lib/telegram');
const { Notifier } = require('./lib/notifier');
const { Ai, ISSUE_VN, actionText } = require('./lib/ai');
const { readSettings } = require('./lib/threemf');
const { Hms } = require('./lib/hms');
const { History } = require('./lib/history');
const harvest = require('./lib/harvest');
const { PrinterMeta } = require('./lib/printermeta');
const { stlToPng } = require('./lib/stlthumb');

// ---------------------------------------------------------------- config
const PORT = +process.env.PORT || 8460;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const DEVICE_TOKEN = process.env.DEVICE_TOKEN || '';
const MAX_UPLOAD = (+process.env.MAX_UPLOAD_MB || 300) * 1024 * 1024;
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://bambu.zenix.vn';
const SLICER_URL = process.env.SLICER_URL || '';
if (!ADMIN_PASSWORD || !DEVICE_TOKEN) {
  console.error('ADMIN_PASSWORD và DEVICE_TOKEN là bắt buộc (biến môi trường).');
  process.exit(1);
}
const FILES_DIR = path.join(DATA_DIR, 'files');
const FW_FILE = path.join(DATA_DIR, 'firmware.bin');
const FW_META = path.join(DATA_DIR, 'firmware.json');
const fwMeta = () => (fs.existsSync(FW_META) ? JSON.parse(fs.readFileSync(FW_META, 'utf8')) : null);
// Validate an ESP-IDF app image and read its embedded esp_app_desc_t
function parseFirmware(buf) {
  if (buf.length < 256 || buf[0] !== 0xe9) throw new Error('Không phải file firmware ESP32 (.bin của app)');
  if (buf.readUInt32LE(32) !== 0xabcd5432) throw new Error('File không có thông tin phiên bản (app descriptor)');
  const str = (o, n) => buf.toString('utf8', o, o + n).replace(/\0.*$/s, '');
  const project = str(80, 32);
  if (project !== 'p2s_bridge') throw new Error(`Firmware của dự án khác ("${project}")`);
  return { version: str(48, 32), project, built: `${str(128, 16)} ${str(112, 16)}`, size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16), uploadedAt: now() };
}
fs.mkdirSync(FILES_DIR, { recursive: true });
const secretFile = path.join(DATA_DIR, 'secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'));
const SECRET = fs.readFileSync(secretFile, 'utf8').trim();
const settingsFile = path.join(DATA_DIR, 'settings.json');
const settings = Object.assign(
  { urlMode: 'ftp', defaultBedLeveling: true, defaultTimelapse: false, defaultFlowCali: false, defaultVibrationCali: false,
    filamentPrice: 350000, autoLightOffMin: 0, amsHumidityAlert: 40 },
  fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {}
);
const hvWasV = settings.harvest && settings.harvest.v;
settings.harvest = harvest.migrate(settings.harvest);
if (hvWasV !== settings.harvest.v && fs.existsSync(settingsFile)) fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
const saveSettings = () => fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

// ---------------------------------------------------------------- state
const state = {
  device: { online: false, hello: null, lastSeen: 0, connectedAt: 0, remote: '' },
  status: null,
  statusAt: 0,
  printerFiles: {},  // path -> { items, at }
  jobs: [],          // newest first, max 60
  log: [],           // newest last, max 300
};
let deviceWs = null;
const clients = new Set();
const pending = new Map(); // id -> { resolve, reject, timer, items }
let mqttSeq = 1000;

const uid = () => crypto.randomBytes(6).toString('hex');
const now = () => Date.now();

function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const c of clients) if (c.readyState === 1) c.send(s);
}
function log(text, level = 'info') {
  const line = { at: now(), level, text };
  state.log.push(line);
  if (state.log.length > 300) state.log.shift();
  broadcast({ t: 'log', line });
  console.log(new Date().toISOString(), level, text);
}
function deviceSend(obj) {
  if (!deviceWs || deviceWs.readyState !== 1) return false;
  deviceWs.send(JSON.stringify(obj));
  return true;
}
function publicJob(j) {
  const { stream, ...rest } = j;
  return rest;
}
function updateJob(j, patch) {
  const before = j.status;
  Object.assign(j, patch, { updatedAt: now() });
  broadcast({ t: 'job', job: publicJob(j) });
  if (j.type === 'upload' && !j.fetch && before !== j.status && (j.status === 'done' || j.status === 'error')) notifier.onUpload(j);
  if (j.queueEntry && before !== 'error' && j.status === 'error') {
    // put the file back at the front and stop the queue so nothing else starts unattended
    state.queue.items.unshift(j.queueEntry);
    state.queue.paused = true;
    queueStarting = null;
    saveQueue();
    tg.notify(null, `⚠ <b>Hàng đợi tạm dừng</b>\n${escHtml(j.printerName)}: ${escHtml(j.err || '')}`).catch(() => {});
  }
}
function newJob(type, title, extra = {}) {
  const j = { id: uid(), type, title, status: 'queued', createdAt: now(), updatedAt: now(), ...extra };
  state.jobs.unshift(j);
  if (state.jobs.length > 60) state.jobs.pop();
  broadcast({ t: 'job', job: publicJob(j) });
  return j;
}

// ---------------------------------------------------------------- camera snapshot
const SNAP_FILE = path.join(DATA_DIR, 'snapshot.jpg');
let snapRx = null;       // { id, chunks, size } while the device streams a key frame
let snapPromise = null;  // de-duplicates concurrent requests
if (fs.existsSync(SNAP_FILE)) state.snapshot = { at: fs.statSync(SNAP_FILE).mtimeMs, size: fs.statSync(SNAP_FILE).size };

function h264ToJpeg(h264) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0', '-frames:v', '1',
      '-vf', 'scale=1280:-2', '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1']);
    const out = [], errs = [];
    ff.stdout.on('data', (d) => out.push(d));
    ff.stderr.on('data', (d) => errs.push(d));
    ff.on('error', reject);
    ff.on('close', () => {
      const jpg = Buffer.concat(out);
      if (jpg.length > 1000) resolve(jpg);
      else reject(new Error('Giải mã ảnh lỗi: ' + Buffer.concat(errs).toString().slice(0, 200)));
    });
    ff.stdin.on('error', () => {});
    ff.stdin.end(h264);
  });
}

// Ask the ESP32 for one camera key frame and turn it into /data/snapshot.jpg
function takeSnapshot(maxAgeMs = 0) {
  if (maxAgeMs && state.snapshot && now() - state.snapshot.at < maxAgeMs) return Promise.resolve(state.snapshot);
  if (snapPromise) return snapPromise;
  if (state.jobs.some((j) => j.type === 'upload' && j.status === 'running')) return Promise.reject(new Error('Đang chép file vào máy in, thử lại sau'));
  snapPromise = (async () => {
    const id = uid();
    const t0 = now();
    const r = await deviceRequest({ t: 'snap', id }, 40000);
    const chunks = snapRx && snapRx.id === id ? snapRx.chunks : [];
    snapRx = null;
    if (!r.ok) throw new Error('Chụp ảnh lỗi: ' + (r.err || ''));
    const jpg = await h264ToJpeg(Buffer.concat(chunks));
    fs.writeFileSync(SNAP_FILE, jpg);
    state.snapshot = { at: now(), size: jpg.length, ms: now() - t0 };
    broadcast({ t: 'camera', snapshot: state.snapshot });
    return state.snapshot;
  })().finally(() => { snapPromise = null; });
  return snapPromise;
}

// ---------------------------------------------------------------- telegram notifications
const normTask = (n) => String(n || '').normalize('NFC').replace(/(\.gcode)?\.3mf$/i, '').trim().toLowerCase();
// metadata of a .3mf on the printer whose file name matches the task name
// the task name from the printer may be cut short (firmware keeps ~95 bytes): accept a prefix match
const sameTask = (a, b) => a === b || (Math.min(a.length, b.length) >= 12 && (a.startsWith(b) || b.startsWith(a)));
function printerMetaForTask(task) {
  if (!task || typeof pmeta === 'undefined') return null;
  const t = normTask(task);
  for (const [p, m] of Object.entries(pmeta.map)) {
    if (!m.ok) continue;
    const n = normTask(p.slice(p.lastIndexOf('/') + 1));
    if (sameTask(n, t)) return m;
  }
  return null;
}
function thumbFor(task, plate) {
  if (!task) return null;
  const f = listFiles().find((x) => sameTask(normTask(x.name), normTask(task)));
  if (f && f.thumbs && f.thumbs.length) return path.join(FILES_DIR, `${f.id}_p${f.thumbs.includes(plate) ? plate : f.thumbs[0]}.png`);
  const m = printerMetaForTask(task);
  if (m && m.thumbs && m.thumbs.length) return pmeta.thumbFile(m, m.thumbs.includes(plate) ? plate : m.thumbs[0]);
  return null;
}
function planFor(task, plate) {
  const f = listFiles().find((x) => sameTask(normTask(x.name), normTask(task)));
  const plates = (f && f.plates) || (printerMetaForTask(task) || {}).plates || [];
  return plates.find((p) => p.index === plate) || plates[0] || null;
}
const tg = new Telegram(path.join(DATA_DIR, 'telegram.json'), async (cmd) => {
  if (cmd === '/anh' || cmd === '/photo' || cmd === '/cam') {
    await tg.send('📷 Đang chụp ảnh…');
    await takeSnapshot(5000);
    await tg.sendPhoto(notifier.statusText(state.status, state.device).slice(0, 1000), SNAP_FILE, tg.cfg.chatId, notifier.buttons(false));
  } else if (cmd === '/status' || cmd === '/trangthai') {
    const p = state.status;
    const photo = p && p.task ? thumbFor(p.task, notifier.plateOf(p)) : null;
    const html = notifier.statusText(p, state.device);
    if (photo && html.length <= 1000) await tg.sendPhoto(html, photo, tg.cfg.chatId, notifier.buttons());
    else await tg.send(html, tg.cfg.chatId, notifier.buttons());
  } else {
    await tg.send(`<b>P2S Bridge</b>
/status — trạng thái máy in hiện tại
/anh — chụp ảnh camera máy in

Thông báo tự động: bắt đầu in, in xong, in lỗi, tạm dừng, cảnh báo HMS, mất kết nối, chép file.`);
  }
});
// ---------------------------------------------------------------- app events (push notifications for the Android app)
// Kept in a small ring so a phone that was offline can fetch what it missed (GET /api/events?since=<id>).
const EVENTS_FILE = path.join(DATA_DIR, 'events.json');
const events = (() => { try { return JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8')); } catch { return []; } })();
let eventsSaveTimer = null;
function saveEvents() {
  clearTimeout(eventsSaveTimer);
  eventsSaveTimer = setTimeout(() => { try { fs.writeFileSync(EVENTS_FILE, JSON.stringify(events)); } catch {} }, 500);
}
function pushEvent({ event, title, text, task, live, data }) {
  const last = events.length ? events[events.length - 1].id : 0;
  const ev = { id: Math.max(now(), last + 1), at: now(), event, title, text, task, ...(data && Object.keys(data).length ? { data } : {}) };
  events.push(ev);
  if (events.length > 100) events.splice(0, events.length - 100);
  saveEvents();
  broadcast({ t: 'event', ev });
  // attach a camera photo when the event asks for one (finish, failed, pause)
  if (live && state.device.online) takeSnapshot(10000).then((sn) => {
    ev.photoAt = sn.at;
    saveEvents();
    broadcast({ t: 'event', ev });
  }).catch(() => {});
}

const notifier = new Notifier(tg, { onEvent: pushEvent, stateFile: path.join(DATA_DIR, 'notify-state.json'), thumbFor, metaFor: (t, pl) => planFor(t, pl), baseUrl: PUBLIC_URL, log: (t) => log(t),
  liveShot: () => takeSnapshot(10000).then(() => SNAP_FILE), describe: (p) => (p && p.problems) || [], settings });

// ---------------------------------------------------------------- HMS, history, queue, shares
const hms = new Hms(path.join(DATA_DIR, 'hms_22E.json'));
function findFileForTask(task) {
  if (!task) return null;
  const norm = (n) => String(n).normalize('NFC').replace(/(\.gcode)?\.3mf$/i, '').trim().toLowerCase();
  return listFiles().find((x) => norm(x.name) === norm(task) || norm(x.name).endsWith(norm(task))) || null;
}
const history = new History(path.join(DATA_DIR, 'history.json'), {
  metaFor: (task, plate) => {
    const f = findFileForTask(task);
    if (!f) return null;
    return { fileId: f.id, hasThumb: (f.thumbs || []).length > 0, plate: (f.plates || []).find((x) => x.index === plate) || (f.plates || [])[0] };
  },
});

// print queue: next file starts only after someone confirms the bed is clear
const QUEUE_FILE = path.join(DATA_DIR, 'queue.json');
state.queue = Object.assign({ items: [], waitingClear: false, paused: false },
  fs.existsSync(QUEUE_FILE) ? JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')) : {});
let queueStarting = null;
function saveQueue() {
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(state.queue));
  broadcast({ t: 'queue', queue: state.queue });
}
const IDLE_STATES = ['IDLE', 'FINISH', 'FAILED'];
const uploadBusy = () => state.jobs.some((j) => (j.type === 'upload' || j.type === 'ota') && (j.status === 'running' || j.status === 'queued'));
function queueTick(p) {
  const q = state.queue;
  if (!q.items.length || q.paused || !p || !p.online || p.paused || !state.device.online) return;
  if (queueStarting) {
    if (['RUNNING', 'PREPARE'].includes(p.state) || now() - queueStarting > 10 * 60e3) queueStarting = null;
    return;
  }
  if (q.autoAt) {
    if (now() < q.autoAt) return;
    q.autoAt = 0;
    try { queueGo(); } catch (err) {
      q.paused = true; saveQueue();
      log('Hàng đợi: không tự in tiếp được: ' + err.message, 'warn');
      tg.notify(null, `⚠ <b>Hàng đợi tạm dừng</b>\n${escHtml(err.message)}`).catch(() => {});
    }
    return;
  }
  if (!IDLE_STATES.includes(p.state) || uploadBusy() || q.waitingClear) return;
  q.waitingClear = true;
  saveQueue();
  const next = q.items[0];
  log(`Hàng đợi: máy in rảnh, chờ xác nhận dọn bàn để in "${next.name}"`);
  tg.sendButtons(`🧹 <b>Hàng đợi in</b>\nMáy in đang rảnh. File kế tiếp: <b>${escHtml(next.name)}</b> (plate ${next.plate})\n` +
    `Còn ${q.items.length} file trong hàng đợi.\nHãy dọn bàn in rồi bấm nút bên dưới.`,
    [[{ text: '✅ Đã dọn bàn — in tiếp', callback_data: 'queue_go' }], [{ text: '⏸ Tạm dừng hàng đợi', callback_data: 'queue_pause' }]]).catch(() => {});
}
// The sweep is chosen per print (options.harvest). It can be used once the checklist is confirmed and a
// supervised dry run went fine.
const harvestReady = () => { const h = settings.harvest; return !!(h.ack && h.dryRunOk); };
const NOT_READY = 'Chức năng gạt vật chưa sẵn sàng: xác nhận checklist và chạy thử (app: Cài đặt → Gạt vật, web: Nhật ký → Gạt vật)';
const taskOf = (name) => String(name || '').replace(/(\.gcode)?\.3mf$/i, '');
// remember which print carries a sweep (by its task name, persisted with the queue)
function markHarvest(printerName) { state.queue.hv = { task: taskOf(printerName), at: now() }; saveQueue(); }

// Where a print with a sweep is after its last layer, for the apps:
//   finishing (stock end G-code) -> cooling (wait for the PEI plate) -> sweeping -> done -> next (auto-continue)
// The sweep G-code reports minutes left with M73 R (cool+1 ... 1 = removing the part, 0 = done). `left` is
// seconds, so phones do not depend on the server clock.
const hvTrack = { remain: null, at: 0, cooled: false, doneAt: 0 };
function harvestView(p) {
  const q = state.queue;
  const t = now();
  if (q.autoAt && q.autoAt > t && !q.paused)
    return { phase: 'next', left: Math.ceil((q.autoAt - t) / 1000), next: q.items[0]?.name || '' };
  const mine = !!(q.hv && p && p.task && taskOf(p.task) === q.hv.task);
  const active = p && ['RUNNING', 'PAUSE'].includes(p.state);
  if (!mine || !active || !(p.layers > 0 && p.layer >= p.layers && p.pct >= 100)) {
    if (mine && active) { hvTrack.remain = null; hvTrack.cooled = false; } // still printing
    if (hvTrack.doneAt && p && p.state === 'FINISH' && t - hvTrack.doneAt < 30 * 60e3) return { phase: 'done', ago: Math.round((t - hvTrack.doneAt) / 1000) };
    if (p && ['RUNNING', 'PREPARE'].includes(p.state)) hvTrack.doneAt = 0;
    return null;
  }
  const r = +p.remain || 0;
  if (r !== hvTrack.remain) { hvTrack.remain = r; hvTrack.at = t; }
  const since = (t - hvTrack.at) / 1000;
  const coolMin = Math.max(0, Math.round(settings.harvest.coolMin));
  if (r >= 2) {
    hvTrack.cooled = true;
    return { phase: 'cooling', left: Math.max(0, Math.round((r - 1) * 60 - since)), total: coolMin * 60 };
  }
  if (r === 1 || hvTrack.cooled) {
    hvTrack.doneAt = t; // shown as "done" once the printer reports FINISH
    return { phase: 'sweeping' };
  }
  return { phase: 'finishing', coolMin };
}

// Server file + sweep: patch a copy and send it to the printer, printing right after. Throws when the file
// cannot be harvested (the caller decides whether to print without the sweep).
function startHarvestCopy(meta, plate, options) {
  if (!harvestReady()) throw new Error(NOT_READY);
  const src = path.join(FILES_DIR, meta.id + '.3mf');
  if (harvest.analyze3mf(src, plate).harvested) {
    const job = startCopy(meta, { print: true, plate, options });
    markHarvest(job.printerName);
    return job;
  }
  const dst = path.join(FILES_DIR, `${meta.id}_h${plate}.3mf`);
  const r = harvest.inject3mf(path.join(FILES_DIR, meta.id + '.3mf'), dst, plate, settings.harvest);
  const job = startCopy(meta, { print: true, plate, options, filePath: dst, size: r.size });
  markHarvest(job.printerName);
  log(`Đã chèn quy trình gạt vật (${r.lanes} đường gạt) vào "${meta.name}"`);
  return job;
}

// Server file -> new server file <name>_harvest.gcode.3mf with the sweep in plate N (same thumbnails).
function makeHarvestFile(meta, plate) {
  if (!harvestReady()) throw new Error(NOT_READY);
  if (HARVEST_NAME.test(meta.name)) throw new Error('File này đã là bản có gạt vật');
  const id = uid();
  const dst = path.join(FILES_DIR, id + '.3mf');
  const r = harvest.inject3mf(path.join(FILES_DIR, meta.id + '.3mf'), dst, plate, settings.harvest);
  for (const n of meta.thumbs || []) {
    const f = path.join(FILES_DIR, `${meta.id}_p${n}.png`);
    if (fs.existsSync(f)) fs.copyFileSync(f, path.join(FILES_DIR, `${id}_p${n}.png`));
  }
  const nm = { ...meta, id, name: harvestCopyName(meta.name), size: r.size, uploadedAt: now(), harvestOf: meta.id, harvestPlate: plate,
    plates: (meta.plates || []).map((x) => ({ ...x, sliced: x.index === plate })) };
  delete nm.slicedFrom;
  fs.writeFileSync(path.join(FILES_DIR, id + '.json'), JSON.stringify(nm));
  broadcast({ t: 'files_server', files: listFiles() });
  log(`Đã tạo "${nm.name}" (plate ${plate}, ${r.lanes} đường gạt, nhựa ${(r.info.materials || []).join('/') || '?'})`);
  return nm;
}

// USB file + sweep (background): download, patch, copy back as <name>_harvest.gcode.3mf and print that.
// direct(harvested) prints the original instead; returns the copy job, or null when direct() was used.
async function startUsbHarvest(usbPath, plate, options, direct) {
  if (!harvestReady()) throw new Error(NOT_READY);
  const it = await printerItem(usbPath);
  const file = await fetchPrinterFile(it, 'Tải từ USB & chèn gạt: ' + it.name);
  const info = harvest.analyze3mf(file, plate);
  if (info.harvested) { markHarvest(it.name); await direct(true); return null; } // already a _harvest copy
  const dst = file.replace(/\.3mf$/, `_h${plate}.3mf`);
  let r;
  try {
    r = harvest.inject3mf(file, dst, plate, settings.harvest);
  } catch (err) {
    log(`Không gạt được "${it.name}": ${err.message}. In file gốc, cần dọn bàn bằng tay`, 'warn');
    tg.notify(null, `⚠ <b>Không gạt vật được</b>\n${escHtml(it.name)}: ${escHtml(err.message)}\nVẫn in file gốc, hãy dọn bàn bằng tay.`).catch(() => {});
    await direct(false);
    return null;
  }
  const name = harvestCopyName(it.name);
  log(`Đã chèn quy trình gạt vật (${r.lanes} đường gạt), chép bản sao "${name}" vào USB`);
  const job = startCopy({ id: 'usb', name, size: r.size, kind: 'print' }, { print: true, plate, options, filePath: dst, size: r.size, printerName: name });
  markHarvest(name);
  return job;
}
setInterval(() => queueTick(state.status), 5000).unref();

// called when a print closes in the history
function queueOnPrintEnd(rec) {
  const q = state.queue;
  const cur = q.current;
  q.current = null;
  if (q.hv) { if (rec.result === 'ok') hvTrack.doneAt = now(); q.hv = null; }
  if (!cur) return saveQueue();
  if (rec.result !== 'ok') {
    q.paused = true;
    saveQueue();
    if (q.items.length) tg.notify(null, `⚠ <b>Hàng đợi tạm dừng</b>\nLệnh in "${escHtml(cur.name)}" không hoàn tất. Kiểm tra máy in rồi bật lại hàng đợi.`).catch(() => {});
    return;
  }
  if (cur.harvest && q.items.length && !q.paused) {
    const sec = Math.max(30, +settings.harvest.autoContinueSec || 90);
    q.autoAt = now() + sec * 1000;
    q.waitingClear = false;
    saveQueue();
    log(`Hàng đợi: đã gạt sản phẩm, tự in "${q.items[0].name}" sau ${sec} giây`);
    takeSnapshot(5000).then(() => tg.sendPhoto(`🧹 <b>Đã gạt sản phẩm</b>\nFile kế tiếp <b>${escHtml(q.items[0].name)}</b> sẽ tự bắt đầu sau ${sec} giây.\nNếu bàn chưa sạch, bấm "Dừng hàng đợi".`, SNAP_FILE))
      .catch(() => {})
      .finally(() => tg.sendButtons(`⏳ In tiếp sau ${sec} giây`, [[{ text: '⛔ Dừng hàng đợi', callback_data: 'queue_pause' }, { text: '▶ In ngay', callback_data: 'queue_now' }]]).catch(() => {}));
  } else saveQueue();
}

function queueGo() {
  const q = state.queue;
  if (!q.items.length) throw new Error('Hàng đợi trống');
  const p = state.status;
  if (!p || !p.online || !IDLE_STATES.includes(p.state)) throw new Error('Máy in chưa rảnh');
  if (uploadBusy()) throw new Error('Đang có file khác được chép');
  const e = q.items[0];
  if (e.source === 'printer') {
    q.items.shift();
    q.waitingClear = false; q.paused = false; q.autoAt = 0;
    q.current = { name: e.name, harvest: false, at: now() };
    queueStarting = now();
    saveQueue();
    const fail = (err) => {
      q.items.unshift(e); q.paused = true; q.current = null; queueStarting = null; saveQueue();
      log(`Hàng đợi tạm dừng: ${err.message}`, 'error');
      tg.notify(null, `⚠ <b>Hàng đợi tạm dừng</b>\n${escHtml(e.name)}: ${escHtml(err.message)}`).catch(() => {});
    };
    // print the file that is already on the printer
    const direct = (harvested) => {
      const i = e.path.lastIndexOf('/');
      q.current.harvest = !!harvested;
      saveQueue();
      log(`Hàng đợi: in "${e.path}" từ bộ nhớ máy in`);
      return sendPrint(printPayload(e.name, i > 0 ? e.path.slice(0, i) : '/', e.plate, e.options || {}));
    };
    if (!(e.options && e.options.harvest)) { direct(false).catch(fail); return { printerName: e.name, id: e.id }; }
    log(`Hàng đợi: chuẩn bị gạt vật cho "${e.path}" (tải về từ USB)`);
    startUsbHarvest(e.path, e.plate, e.options, direct).then((job) => {
      if (!job) return;
      q.current.harvest = true;
      queueStarting = now();
      job.queueEntry = e;
      saveQueue();
    }).catch(fail);
    return { printerName: e.name, id: e.id };
  }
  const meta = fileMeta(e.fileId);
  if (!meta) { q.items.shift(); saveQueue(); throw new Error('File không còn trên server, đã bỏ khỏi hàng đợi'); }
  let job = null, harvested = false;
  if (e.options && e.options.harvest) {
    try {
      job = startHarvestCopy(meta, e.plate, e.options);
      harvested = true;
    } catch (err) {
      if (!state.device.online || uploadBusy()) throw err;
      log(`Hàng đợi: không gạt được "${e.name}" (${err.message}), in không gạt, cần dọn bàn bằng tay`, 'warn');
    }
  }
  if (!job) job = startCopy(meta, { print: true, plate: e.plate, options: e.options });
  job.queueEntry = e;
  q.items.shift();
  q.waitingClear = false;
  q.paused = false;
  q.autoAt = 0;
  q.current = { name: e.name, harvest: harvested, at: now() };
  queueStarting = now();
  saveQueue();
  log(`Hàng đợi: bắt đầu "${e.name}"`);
  return job;
}
function escHtml(s) { return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
tg.onCallback = async (data) => {
  if (data === 'snap') {
    await takeSnapshot(5000);
    await tg.sendPhoto(notifier.statusText(state.status, state.device).slice(0, 1000), SNAP_FILE, tg.cfg.chatId, notifier.buttons(false));
    return '';
  }
  if (data === 'status') {
    const p = state.status;
    const photo = p && p.task ? thumbFor(p.task, notifier.plateOf(p)) : null;
    const html = notifier.statusText(p, state.device);
    if (photo && html.length <= 1000) await tg.sendPhoto(html, photo, tg.cfg.chatId, notifier.buttons());
    else await tg.send(html, tg.cfg.chatId, notifier.buttons());
    return '';
  }
  if (data.startsWith('ai_apply:')) { const r = await aiApplySuggestion(data.slice(9)); return r.applied.length ? `Đã áp dụng: ${r.applied.join(', ')}` : 'Không áp dụng được'; }
  if (data === 'ai_resume') { await sendMqtt(COMMANDS.resume()); log('Lệnh: resume (Telegram, sau khi AI tạm dừng)'); return 'Đã gửi lệnh tiếp tục'; }
  if (data === 'ai_stop') { await sendMqtt(COMMANDS.stop()); log('Lệnh: stop (Telegram, sau khi AI tạm dừng)'); return 'Đã dừng bản in'; }
  if (data === 'queue_go') { const j = queueGo(); return `Đang chép & in: ${j.printerName}`; }
  if (data === 'queue_pause') { state.queue.paused = true; state.queue.waitingClear = false; state.queue.autoAt = 0; saveQueue(); return 'Đã tạm dừng hàng đợi'; }
  if (data === 'queue_now') { if (!state.queue.autoAt) return 'Không có lệnh nào đang chờ'; state.queue.autoAt = now(); queueTick(state.status); return 'Bắt đầu in tiếp'; }
  return '';
};

// read-only share links
const SHARES_FILE = path.join(DATA_DIR, 'shares.json');
let shares = fs.existsSync(SHARES_FILE) ? JSON.parse(fs.readFileSync(SHARES_FILE, 'utf8')) : [];
const saveShares = () => fs.writeFileSync(SHARES_FILE, JSON.stringify(shares));
const shareOf = (t) => shares.find((s) => s.token === t);
const shareSnapAt = new Map();

// 64x64 RGB565 thumbnail for the ESP32 screen
const thumbCache = new Map();
function pngToRgb565(file) {
  if (thumbCache.has(file)) return Promise.resolve(thumbCache.get(file));
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 'lavfi', '-i', 'color=c=0x090C14:s=64x64',
      '-filter_complex', '[0]scale=64:64:force_original_aspect_ratio=decrease[fg];[1][fg]overlay=(W-w)/2:(H-h)/2:format=auto,format=rgb565be',
      '-frames:v', '1', '-f', 'rawvideo', 'pipe:1']);
    const out = [];
    ff.stdout.on('data', (d) => out.push(d));
    ff.on('error', reject);
    ff.on('close', () => {
      const b = Buffer.concat(out);
      if (b.length !== 64 * 64 * 2) return reject(new Error('thumb convert failed'));
      thumbCache.set(file, b);
      resolve(b);
    });
  });
}
async function sendThumbToDevice() {
  const p = state.status;
  const file = p && p.task ? thumbFor(p.task, notifier.plateOf(p)) : null;
  if (!file) return deviceSend({ t: 'thumb', none: 1 });
  const px = await pngToRgb565(file).catch(() => null);
  if (!px) return deviceSend({ t: 'thumb', none: 1 });
  for (let y = 0; y < 64; y += 16) deviceSend({ t: 'thumb', w: 64, h: 64, y, rows: 16, d: px.subarray(y * 128, (y + 16) * 128).toString('base64') });
}

function onStatusExtras(p) {
  const closed = history.onStatus(p);
  if (closed) {
    broadcast({ t: 'history_changed' });
    queueOnPrintEnd(closed);
    if (closed.result === 'ok' && +settings.autoLightOffMin > 0)
      setTimeout(() => sendMqtt(COMMANDS.light({ on: false })).then(() => log('Tự tắt đèn sau khi in xong')).catch(() => {}), settings.autoLightOffMin * 60e3);
  }
  queueTick(p);
}

// ---------------------------------------------------------------- printer file thumbnails
let getRx = null;      // { id, idx, parts[] } while the device streams ranges of a printer file
let binTarget = null;  // which receiver the next binary frames belong to
// one read at a time: thumbnails and USB downloads share the single range receiver
let getLock = Promise.resolve();
function deviceGet(filePath, ranges) {
  const run = getLock.then(() => deviceGetNow(filePath, ranges));
  getLock = run.catch(() => {});
  return run;
}
async function deviceGetNow(filePath, ranges) {
  const id = uid();
  getRx = { id, idx: -1, parts: ranges.map(() => []) };
  try {
    const r = await deviceRequest({ t: 'get', id, path: filePath, ranges }, 90000);
    if (!r.ok) throw new Error(r.err || 'đọc file lỗi');
    return getRx.parts.map((x) => Buffer.concat(x));
  } finally { getRx = null; binTarget = null; }
}
const pmeta = new PrinterMeta(DATA_DIR, deviceGet, (p, meta) => broadcast({ t: 'pmeta', path: p, meta: publicMeta(meta) }));
const publicMeta = (m) => (m && m.ok ? { plates: m.plates, thumbs: m.thumbs, v: m.hash } : null);
// one file at a time, only while the ESP32 has nothing else to do
setInterval(() => {
  if (!state.device.online || uploadBusy() || snapPromise || pending.size || !pmeta.todo.length) return;
  pmeta.step().catch(() => {});
}, 2500).unref();

// request/response with the device (ls, rm, mqtt ack)
function deviceRequest(msg, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!deviceSend(msg)) return reject(new Error('ESP32 đang offline'));
    const timer = setTimeout(() => {
      pending.delete(msg.id);
      reject(new Error('ESP32 không phản hồi'));
    }, timeoutMs);
    pending.set(msg.id, { resolve, reject, timer, items: [] });
  });
}

// ---------------------------------------------------------------- printer commands
function seq() { return String(mqttSeq++); }

function printPayload(fileName, dir, plate, o) {
  const rel = (dir && dir !== '/' ? dir.replace(/^\/+|\/+$/g, '') + '/' : '') + fileName;
  const url = settings.urlMode === 'ftp' ? `ftp:///${rel}` : `file:///sdcard/${rel}`;
  const mapping = Array.isArray(o.amsMapping) ? o.amsMapping.map((v) => (Number.isInteger(v) ? v : -1)) : [];
  const useAms = !!o.useAms && mapping.some((v) => v >= 0 && v < 254);
  return {
    print: {
      sequence_id: seq(),
      command: 'project_file',
      param: `Metadata/plate_${plate}.gcode`,
      url,
      md5: '',
      project_id: '0',
      profile_id: '0',
      task_id: '0',
      subtask_id: '0',
      subtask_name: fileName.replace(/(\.gcode)?\.3mf$/i, ''),
      file: '',
      bed_type: 'auto',
      timelapse: !!o.timelapse,
      bed_leveling: !!o.bedLeveling,
      bed_levelling: !!o.bedLeveling,
      flow_cali: !!o.flowCali,
      vibration_cali: !!o.vibrationCali,
      layer_inspect: false,
      use_ams: useAms,
      ams_mapping: useAms ? mapping : [],
      ams_mapping2: useAms
        ? mapping.map((v) => (v >= 0 && v < 254 ? { ams_id: Math.floor(v / 4), slot_id: v % 4 } : { ams_id: 255, slot_id: 255 }))
        : [],
    },
  };
}

const COMMANDS = {
  pause: () => ({ print: { sequence_id: seq(), command: 'pause', param: '' } }),
  resume: () => ({ print: { sequence_id: seq(), command: 'resume', param: '' } }),
  stop: () => ({ print: { sequence_id: seq(), command: 'stop', param: '' } }),
  speed: (a) => ({ print: { sequence_id: seq(), command: 'print_speed', param: String(Math.min(4, Math.max(1, +a.level || 2))) } }),
  light: (a) => ({
    system: { sequence_id: seq(), command: 'ledctrl', led_node: 'chamber_light', led_mode: a.on ? 'on' : 'off', led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 },
  }),
  gcode: (a) => ({ print: { sequence_id: seq(), command: 'gcode_line', param: String(a.line || '').slice(0, 500) + '\n' } }),
};

// extra printer controls
const busyPrinting = () => ['RUNNING', 'PAUSE', 'PREPARE'].includes(state.status?.state);
const IDLE_ONLY = new Set(['preheat', 'cooldown', 'load', 'unload', 'home']);
Object.assign(COMMANDS, {
  preheat: (a) => ({ print: { sequence_id: seq(), command: 'gcode_line', param: `M140 S${Math.min(110, Math.max(0, +a.bed || 0))}\nM104 S${Math.min(300, Math.max(0, +a.nozzle || 0))}\n` } }),
  cooldown: () => ({ print: { sequence_id: seq(), command: 'gcode_line', param: 'M140 S0\nM104 S0\n' } }),
  home: () => ({ print: { sequence_id: seq(), command: 'gcode_line', param: 'G28\n' } }),
  unload: () => ({ print: { sequence_id: seq(), command: 'ams_change_filament', target: 255, curr_temp: 220, tar_temp: 220 } }),
  load: (a) => {
    const t = Math.max(0, Math.min(15, +a.tray || 0));
    return { print: { sequence_id: seq(), command: 'ams_change_filament', target: t, ams_id: Math.floor(t / 4), slot_id: t % 4, curr_temp: 220, tar_temp: +a.temp || 220 } };
  },
  // AMS 2 Pro drying. Firmware 01.02+ (P2S) answers "fail" unless filament + close_power_conflict are present;
  // temp below 45 °C is ignored. Sending it again while drying overwrites the running settings.
  dry_start: (a) => ({ print: { sequence_id: seq(), command: 'ams_filament_drying', ams_id: +a.ams || 0, temp: Math.min(65, Math.max(45, +a.temp || 55)),
    cooling_temp: 45, duration: Math.min(24, Math.max(1, +a.hours || 6)), humidity: 0, mode: 1, rotate_tray: false,
    filament: String(a.fil || '').replace(/[^A-Za-z0-9 +\-]/g, '').slice(0, 16), close_power_conflict: false } }),
  // set the filament of an AMS tray (type, colour, Bambu filament id, nozzle temperature range)
  ams_set: (a) => {
    const t = Math.max(0, Math.min(15, +a.tray || 0));
    const color = String(a.color || '').replace(/^#/, '').toUpperCase();
    if (!/^[0-9A-F]{6}([0-9A-F]{2})?$/.test(color)) throw new Error('Màu không hợp lệ');
    const type = String(a.type || '').slice(0, 16), idx = String(a.idx || '').slice(0, 12);
    if (!type || !/^[A-Za-z0-9_-]+$/.test(idx)) throw new Error('Thiếu loại nhựa');
    return { print: { sequence_id: seq(), command: 'ams_filament_setting', ams_id: Math.floor(t / 4), tray_id: t % 4, slot_id: t % 4,
      tray_info_idx: idx, tray_color: color.length === 6 ? color + 'FF' : color, tray_type: type, setting_id: '',
      nozzle_temp_min: Math.round(+a.tmin || 190), nozzle_temp_max: Math.round(+a.tmax || 240) } };
  },
  // set one target temperature (like Bambu Studio, allowed while printing). P2S: nozzle ≤ 300 °C, bed ≤ 110 °C
  temp: (a) => {
    const lim = { nozzle: ['M104', 300], bed: ['M140', 110] }[a.target];
    if (!lim) throw new Error('Chỉ đặt được nhiệt độ đầu phun hoặc bàn nhiệt');
    const v = Math.round(+a.value);
    if (!Number.isFinite(v) || v < 0 || v > lim[1]) throw new Error(`Nhiệt độ phải từ 0 đến ${lim[1]}°C`);
    return { print: { sequence_id: seq(), command: 'gcode_line', param: `${lim[0]} S${v}\n` } };
  },
  // fan speed in % (P1 part cooling, P2 auxiliary, P3 chamber / exhaust), 10 % steps like Bambu Studio
  fan: (a) => {
    const f = +a.fan;
    if (![1, 2, 3].includes(f)) throw new Error('Quạt không hợp lệ');
    const pct = Math.min(100, Math.max(0, Math.round((+a.pct || 0) / 10) * 10));
    return { print: { sequence_id: seq(), command: 'gcode_line', param: `M106 P${f} S${Math.round(pct * 2.55)}\n` } };
  },
  dry_stop: (a) => ({ print: { sequence_id: seq(), command: 'ams_filament_drying', ams_id: +a.ams || 0, temp: 0, cooling_temp: 0, duration: 0, humidity: 0, mode: 0, rotate_tray: false,
    filament: '', close_power_conflict: false } }),
});


// ---------------------------------------------------------------- AI: failure detection + parameter advice (OpenRouter)
const ai = new Ai(path.join(DATA_DIR, 'ai.json'), (t) => log(t));
const aiState = { busy: false, nextAt: 0, task: '', last: null, history: [], suggestions: [], lastError: '', lastNotify: {} };
const AI_CONF = { low: 0, medium: 1, high: 2 };

function publicAi() {
  return {
    enabled: ai.cfg.enabled, ready: ai.ready(), model: ai.cfg.model, autoPause: ai.cfg.autoPause, intervalMin: ai.cfg.intervalMin,
    spentUsd: ai.cfg.spentUsd, busy: aiState.busy, nextAt: aiState.nextAt, lastError: aiState.lastError,
    last: aiState.last, history: aiState.history.slice(-12), suggestions: aiState.suggestions.filter((x) => x.status === 'pending'),
  };
}
const broadcastAi = () => broadcast({ t: 'ai', ai: publicAi() });

/** materials of the running print: the AMS tray in use first, then the plate's filaments */
function printMaterials(p) {
  const out = [];
  const trays = [];
  (p.ams || []).forEach((a, ai_) => (a.tr || []).forEach((t, ti) => trays.push({ ...t, idx: ai_ * 4 + ti })));
  const cur = trays.find((t) => t.idx === p.trayNow && t.p);
  if (cur && cur.t) out.push(cur.t);
  const plan = p.task ? planFor(p.task, notifier.plateOf(p)) : null;
  for (const f of (plan && plan.filaments) || []) if (f.type && !out.includes(f.type)) out.push(f.type);
  return out;
}

function printerContext(p) {
  const f = p.fan || [];
  return {
    task: p.task, state: p.state, progress_pct: p.pct, layer: `${p.layer}/${p.layers}`, remaining_min: p.remain,
    nozzle_c: `${Math.round(p.noz)} (target ${Math.round(p.nozT)})`, bed_c: `${Math.round(p.bed)} (target ${Math.round(p.bedT)})`,
    chamber_c: Math.round(p.cham), fans_pct: { part: f[0] ?? null, aux: f[1] ?? null, chamber: f[2] ?? null },
    speed_level: p.spd, materials: printMaterials(p), hms_warnings: (p.problems || []).map((x) => `${x.module}: ${x.en || x.vi}`).slice(0, 3),
  };
}

/** Check an AI parameter change against the current state; returns the printer command or an error text. */
function aiCommand(a, p) {
  const v = Math.round(+a.value);
  if (!Number.isFinite(v)) return { err: 'giá trị không hợp lệ' };
  switch (a.cmd) {
    case 'speed': return v >= 1 && v <= 4 ? { action: 'speed', args: { level: v } } : { err: 'mức tốc độ 1..4' };
    case 'nozzle_temp': {
      if (v < 170 || v > 300) return { err: 'ngoài 170..300°C' };
      if (p && p.nozT > 0 && Math.abs(v - p.nozT) > 15) return { err: `đổi quá ±15°C so với ${Math.round(p.nozT)}°C` };
      return { action: 'temp', args: { target: 'nozzle', value: v } };
    }
    case 'bed_temp': {
      if (v < 0 || v > 110) return { err: 'ngoài 0..110°C' };
      if (p && p.bedT > 0 && Math.abs(v - p.bedT) > 15) return { err: `đổi quá ±15°C so với ${Math.round(p.bedT)}°C` };
      return { action: 'temp', args: { target: 'bed', value: v } };
    }
    case 'part_fan': case 'aux_fan': case 'chamber_fan':
      return v >= 0 && v <= 100 ? { action: 'fan', args: { fan: { part_fan: 1, aux_fan: 2, chamber_fan: 3 }[a.cmd], pct: v } } : { err: 'quạt 0..100%' };
    default: return { err: 'lệnh không hỗ trợ' };
  }
}

/** Apply a list of AI actions now (only while a print is running or paused). */
async function aiApply(actions, source) {
  const p = state.status;
  if (!p || !['RUNNING', 'PAUSE'].includes(p.state)) throw new Error('Chỉ áp dụng được khi máy đang in');
  const applied = [], failed = [];
  for (const a of actions) {
    const c = aiCommand(a, p);
    if (c.err) { failed.push(`${actionText(a)} (${c.err})`); continue; }
    try { await sendMqtt(COMMANDS[c.action](c.args)); applied.push(actionText(a)); } catch (e) { failed.push(`${actionText(a)} (${e.message})`); }
  }
  if (applied.length) log(`AI (${source}): đã áp dụng ${applied.join(', ')}`);
  if (failed.length) log(`AI (${source}): không áp dụng ${failed.join(', ')}`, 'warn');
  return { applied, failed };
}

async function aiApplySuggestion(id) {
  const sg = aiState.suggestions.find((x) => x.id === id);
  if (!sg || sg.status !== 'pending') throw new Error('Đề xuất không còn hiệu lực');
  if (normTask(sg.task) !== normTask(state.status?.task)) throw new Error('Đề xuất thuộc bản in khác');
  const r = await aiApply(sg.actions, 'đề xuất');
  sg.status = 'applied';
  broadcastAi();
  return r;
}

function aiSnapFrame() { return fs.readFileSync(SNAP_FILE); }
function aiPreview(p) {
  const f = p.task ? thumbFor(p.task, notifier.plateOf(p)) : null;
  try { return f && fs.existsSync(f) ? fs.readFileSync(f) : null; } catch { return null; }
}

/** One check: fresh camera frame -> AI verdict -> pause / notify / suggestion. `confirm` = second look before pausing. */
async function aiCheck(manual = false, confirm = false) {
  const p0 = state.status;
  if (!p0 || !p0.online) throw new Error('Chưa kết nối máy in');
  await takeSnapshot(confirm ? 0 : manual ? 20000 : 45000);
  const p = state.status;
  const prev = aiState.history.length ? aiState.history[aiState.history.length - 1] : null;
  const r = await ai.watch({
    frame: aiSnapFrame(), preview: aiPreview(p), state: printerContext(p),
    previous: prev && normTask(prev.task) === normTask(p.task) ? { ago: Math.round((now() - prev.at) / 60e3), verdict: prev.verdict, summary: prev.summary } : null,
  });
  const rec = { ...r.data, at: now(), task: p.task, layer: p.layer, pct: p.pct, snapAt: state.snapshot?.at || 0, cost: r.cost, model: r.model, confirm, manual };
  aiState.history.push(rec);
  if (aiState.history.length > 30) aiState.history.shift();
  aiState.last = rec;
  aiState.lastError = '';
  broadcastAi();
  const issues = rec.issues.map((i) => ISSUE_VN[i.type]).join(', ');
  log(`AI: ${rec.verdict} (${rec.confidence})${issues ? ' · ' + issues : ''} · ${rec.summary}`.slice(0, 300), rec.verdict === 'ok' ? 'info' : 'warn');
  if (manual || !rec.visible || !['RUNNING', 'PAUSE'].includes(p.state)) return rec;

  const conf = AI_CONF[rec.confidence];
  const head = (icon, t) => `${icon} <b>${t}</b>\n<b>${escHtml(p.task || '')}</b>`;
  const body = `\n<blockquote>${escHtml(rec.summary)}${issues ? `\n⚠️ ${escHtml(issues)}` : ''}\n🧱 Lớp ${p.layer}/${p.layers} · ${p.pct}%</blockquote>`;

  if (rec.verdict === 'failure' && conf === 2 && !confirm) {
    // very sure on the first look: look again with a new frame before stopping anything
    await new Promise((res) => setTimeout(res, 15000));
    return aiCheck(false, true);
  }
  if (rec.verdict === 'failure' && conf >= 1) {
    const sure = confirm;   // two looks agree
    if (sure && ai.cfg.autoPause && state.status?.state === 'RUNNING') {
      try { await sendMqtt(COMMANDS.pause()); log('AI: đã tạm dừng máy in vì phát hiện in hỏng', 'warn'); } catch (e) { log('AI: tạm dừng lỗi: ' + e.message, 'error'); }
      notifier.send('ai', 'AI đã tạm dừng máy in', head('🤖', 'AI phát hiện in hỏng và đã tạm dừng') + body + '\nKiểm tra camera rồi chọn tiếp tục hoặc dừng hẳn.', 'live', p, true,
        { kind: 'paused', tgButtons: [{ text: '▶️ Tiếp tục in', callback_data: 'ai_resume' }, { text: '⏹ Dừng hẳn', callback_data: 'ai_stop' }] });
    } else if (now() - (aiState.lastNotify.failure || 0) > 15 * 60e3) {
      aiState.lastNotify.failure = now();
      notifier.send('ai', 'AI nghi ngờ in hỏng', head('🤖', sure ? 'AI phát hiện in hỏng' : 'AI nghi ngờ bản in đang hỏng') + body + '\nXem camera để kiểm tra.', 'live', p, true, { kind: 'failure' });
    }
    return rec;
  }
  if (rec.verdict === 'warning' && conf >= 1) {
    let sg = null;
    const acts = rec.actions.filter((a) => !aiCommand(a, p).err);
    if (acts.length) {
      for (const x of aiState.suggestions) if (x.status === 'pending') x.status = 'replaced';
      sg = { id: uid(), at: now(), task: p.task, summary: rec.summary, issues: rec.issues, actions: acts.map((a) => ({ ...a, text: actionText(a) })), status: 'pending' };
      aiState.suggestions.push(sg);
      if (aiState.suggestions.length > 20) aiState.suggestions.shift();
      broadcastAi();
    }
    const key = rec.issues.map((i) => i.type).sort().join(',');
    if (sg || now() - (aiState.lastNotify['w:' + key] || 0) > 30 * 60e3) {
      aiState.lastNotify['w:' + key] = now();
      const list = sg ? `\n💡 <b>Đề xuất:</b>\n${sg.actions.map((a) => `• ${escHtml(a.text)}: ${escHtml(a.reason)}`).join('\n')}` : '';
      notifier.send('ai', 'AI cảnh báo', head('🤖', 'AI cảnh báo bản in') + body + list, false, p, true,
        sg ? { kind: 'suggest', suggestion: sg.id, tgButtons: [{ text: '✅ Áp dụng đề xuất', callback_data: 'ai_apply:' + sg.id }] } : { kind: 'warning' });
    }
  }
  return rec;
}

async function aiTick() {
  const p = state.status;
  // the print ended or changed: drop old suggestions
  if (p && aiState.task && (normTask(p.task) !== normTask(aiState.task) || !['RUNNING', 'PAUSE', 'PREPARE'].includes(p.state))) {
    let changed = false;
    for (const x of aiState.suggestions) if (x.status === 'pending') { x.status = 'expired'; changed = true; }
    if (!['RUNNING', 'PAUSE', 'PREPARE'].includes(p.state)) aiState.task = '';
    if (changed) broadcastAi();
  }
  if (!ai.cfg.enabled || !ai.ready() || aiState.busy) return;
  if (!state.device.online || !p || !p.online || p.paused || p.state !== 'RUNNING' || (p.layer || 0) < 2) return;
  if (state.jobs.some((j) => j.type === 'upload' && j.status === 'running')) return;
  if (normTask(aiState.task) !== normTask(p.task)) { aiState.task = p.task; aiState.nextAt = now() + 30e3; aiState.lastNotify = {}; broadcastAi(); }
  if (now() < aiState.nextAt) return;
  aiState.busy = true;
  broadcastAi();
  try { await aiCheck(); } catch (e) { aiState.lastError = e.message; log('AI: ' + e.message, 'warn'); }
  finally { aiState.busy = false; aiState.nextAt = now() + ai.cfg.intervalMin * 60e3; broadcastAi(); }
}
setInterval(() => { aiTick().catch(() => {}); }, 20e3);

/** Print advice for a stored file or a file on the printer's USB. */
const adviceCache = new Map();
async function aiAdvise(b) {
  const plate = +b.plate || 1;
  let job, preview = null, profiles = null, key;
  if (b.fileId) {
    const meta = fileMeta(b.fileId);
    if (!meta) throw new Error('Không tìm thấy file');
    key = `f:${meta.id}:${plate}`;
    const pl = (meta.plates || []).find((x) => x.index === plate) || (meta.plates || [])[0];
    const file = fileOnDisk(meta);
    const settings = meta.kind === 'model' ? null : readSettings(file);
    job = { file: meta.name, kind: meta.kind === 'model' ? 'raw model, not sliced yet' : pl && pl.sliced ? 'sliced project' : 'project, not sliced yet',
      plate, estimated_min: pl && pl.prediction ? Math.round(pl.prediction / 60) : null, weight_g: pl ? pl.weight : null,
      filaments: (pl && pl.filaments || []).map((f) => ({ type: f.type, color: f.color, grams: f.used_g })), sliced_with: settings };
    const thumb = path.join(FILES_DIR, `${meta.id}_p${plate}.png`);
    const t0 = fs.existsSync(thumb) ? thumb : (meta.thumbs || []).length ? path.join(FILES_DIR, `${meta.id}_p${meta.thumbs[0]}.png`) : null;
    if (t0 && fs.existsSync(t0)) preview = fs.readFileSync(t0);
    if ((meta.kind === 'model' || !(pl && pl.sliced)) && SLICER_URL) {
      try {
        const nz = String(b.nozzle || state.status?.nd || '0.4');
        const k = 'nz' + nz;
        if (!slicerProfiles[k]) { const r = await fetch(`${SLICER_URL}/profiles?nozzle=${encodeURIComponent(nz)}`, { signal: AbortSignal.timeout(20000) }); if (r.ok) slicerProfiles[k] = { at: now(), data: await r.json() }; }
        profiles = slicerProfiles[k]?.data?.processes || null;
      } catch {}
    }
  } else if (b.path) {
    const m = pmeta.map[b.path];
    key = `p:${b.path}:${plate}`;
    const pl = m && m.ok ? (m.plates || []).find((x) => x.index === plate) || (m.plates || [])[0] : null;
    job = { file: b.path.slice(b.path.lastIndexOf('/') + 1), kind: 'sliced file on the printer USB (settings not read)', plate,
      estimated_min: pl && pl.prediction ? Math.round(pl.prediction / 60) : null, weight_g: pl ? pl.weight : null,
      filaments: (pl && pl.filaments || []).map((f) => ({ type: f.type, color: f.color, grams: f.used_g })) };
    if (m && m.ok && (m.thumbs || []).length) { try { preview = fs.readFileSync(pmeta.thumbFile(m, m.thumbs.includes(plate) ? plate : m.thumbs[0])); } catch {} }
  } else throw new Error('Thiếu file');
  if (b.material) job.material_user = String(b.material).slice(0, 40);
  if (b.note) job.user_note = String(b.note).slice(0, 300);
  const p = state.status;
  if (p) job.ams_loaded = (p.ams || []).flatMap((a, i) => (a.tr || []).map((t, j) => (t.p ? `A${i + 1}-${j + 1} ${t.t}` : null))).filter(Boolean);
  key += ':' + (b.material || '') + ':' + (b.note || '');
  const hit = adviceCache.get(key);
  if (hit && !b.force && now() - hit.at < 24 * 3600e3) return hit;
  const r = await ai.advise({ job, preview, profiles });
  const out = { at: now(), advice: r.data, cost: r.cost, model: r.model, profiles: !!profiles };
  adviceCache.set(key, out);
  log(`AI tư vấn: ${job.file} (${out.advice.risk})`);
  return out;
}

async function sendMqtt(payload) {
  const id = uid();
  const r = await deviceRequest({ t: 'mqtt', id, payload }, 10000);
  if (!r.ok) throw new Error(r.err || 'Gửi lệnh thất bại');
  return r;
}

// A pending print_error (e.g. HMS 0500_4002) makes the printer refuse every project_file
// with "ERROR STATE" until it is cleared, so clear it first when the last status shows one.
async function sendPrint(payload) {
  const err = +(state.status && state.status.err) || 0;
  if (err && !busyPrinting()) {
    try {
      await sendMqtt({ print: { sequence_id: seq(), command: 'clean_print_error', subtask_id: '0', print_error: err } });
      log(`Đã xoá lỗi máy in ${err.toString(16).padStart(8, '0').replace(/^(.{4})/, '$1_')} trước khi in`);
      state.status.err = 0;
      await new Promise((r) => setTimeout(r, 1500));
    } catch (e) { log('Xoá lỗi máy in thất bại: ' + e.message, 'warn'); }
  }
  return sendMqtt(payload);
}

async function refreshPrinterFiles(dir) {
  const id = uid();
  const r = await deviceRequest({ t: 'ls', id, path: dir }, 45000);
  if (!r.ok) throw new Error(r.err || 'LIST lỗi');
  const items = r.items.filter((x) => x.n !== '.' && x.n !== '..');
  state.printerFiles[dir] = { items, at: now() };
  broadcast({ t: 'files', path: dir, items, at: now() });
  pmeta.enqueue(dir, items);
  return items;
}

// ---------------------------------------------------------------- harvest for print files on the printer's USB
// The printer lets us read a file only in ranges (REST + RETR, at most 1 MB per device request), so a USB file is
// downloaded once through the ESP32 and cached, checked and patched like a server file, then copied back under a
// new name (<name>_harvest.gcode.3mf) and that copy is printed. The original file on the USB is never touched.
const PCACHE_DIR = path.join(DATA_DIR, 'pcache');
fs.mkdirSync(PCACHE_DIR, { recursive: true });
const PCACHE_KEEP = 4; // downloaded originals kept (least recently used are removed)
const pcacheFile = (it) => path.join(PCACHE_DIR, crypto.createHash('sha1').update(`${it.path}|${it.size}|${it.date}`).digest('hex').slice(0, 16) + '.3mf');
const HARVEST_NAME = /_harvest(\.gcode)?\.3mf$/i;
const harvestCopyName = (name) => safeName(name.replace(/(_harvest)?(\.gcode)?\.3mf$/i, '') + '_harvest.gcode.3mf');

async function printerItem(full) {
  const i = full.lastIndexOf('/');
  const dir = i > 0 ? full.slice(0, i) : '/';
  const name = full.slice(i + 1);
  let it = (state.printerFiles[dir]?.items || []).find((x) => x.n === name);
  if (!it) it = (await refreshPrinterFiles(dir)).find((x) => x.n === name);
  if (!it || !it.s) throw new Error('Không thấy file trên USB máy in');
  return { path: full, name, size: it.s, date: it.m };
}

function prunePcache() {
  const orig = fs.readdirSync(PCACHE_DIR).filter((f) => /^[0-9a-f]{16}\.3mf$/.test(f))
    .map((f) => ({ f, t: fs.statSync(path.join(PCACHE_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const { f } of orig.slice(PCACHE_KEEP)) {
    const base = f.slice(0, 16);
    for (const g of fs.readdirSync(PCACHE_DIR)) if (g.startsWith(base)) fs.rmSync(path.join(PCACHE_DIR, g), { force: true });
  }
}

const fetching = new Map(); // cache file -> pending download
function fetchPrinterFile(it, title) {
  const file = pcacheFile(it);
  if (fs.existsSync(file) && fs.statSync(file).size === it.size) {
    const t = new Date();
    fs.utimesSync(file, t, t);
    return Promise.resolve(file);
  }
  if (fetching.has(file)) return fetching.get(file);
  const pr = (async () => {
    if (!state.device.online) throw new Error('ESP32 đang offline');
    if (uploadBusy()) throw new Error('Đang có file khác được chép, hãy đợi');
    const job = newJob('upload', title, { fetch: true, printerName: it.name, size: it.size, progress: { done: 0, size: it.size } });
    updateJob(job, { status: 'running', phase: 'Đang tải file từ USB máy in' });
    const tmp = file + '.part';
    const fd = fs.openSync(tmp, 'w');
    const t0 = now();
    try {
      const CH = 1024 * 1024; // firmware limit per request
      for (let off = 0; off < it.size; off += CH) {
        const len = Math.min(CH, it.size - off);
        const [buf] = await deviceGet(it.path, [[off, len]]);
        if (!buf || buf.length !== len) throw new Error(`đọc thiếu dữ liệu tại byte ${off}`);
        fs.writeSync(fd, buf, 0, len, off);
        updateJob(job, { progress: { done: off + len, size: it.size } });
      }
      fs.closeSync(fd);
      fs.renameSync(tmp, file);
      prunePcache();
      const sec = Math.max(1, Math.round((now() - t0) / 1000));
      updateJob(job, { status: 'done', phase: `Đã tải về sau ${sec} giây` });
      log(`Đã tải "${it.path}" từ USB máy in (${(it.size / 1048576).toFixed(1)} MB, ${sec} giây)`);
      return file;
    } catch (e) {
      try { fs.closeSync(fd); } catch {}
      fs.rmSync(tmp, { force: true });
      updateJob(job, { status: 'error', err: 'Tải file từ USB lỗi: ' + e.message, phase: '' });
      throw e;
    }
  })().finally(() => fetching.delete(file));
  fetching.set(file, pr);
  return pr;
}

// queue entry from the USB: download it, then record whether it can be harvested
async function checkPrinterEntry(e) {
  try {
    const it = await printerItem(e.path);
    const file = await fetchPrinterFile(it, 'Tải từ USB để kiểm tra gạt: ' + it.name);
    const info = harvest.analyze3mf(file, e.plate);
    const why = info.harvested ? '' : harvest.checkHarvestable(info, settings.harvest);
    if (why) log(`Hàng đợi: "${e.name}" không gạt được: ${why}`, 'warn');
    e.harvest = { ok: !why, reason: why, maxZ: info.maxZ, bbox: info.bbox, materials: info.materials, ...(info.harvested ? { builtIn: true } : {}) };
  } catch (err) {
    e.harvest = { ok: false, reason: err.message };
  }
  saveQueue();
  return e.harvest;
}

// ---------------------------------------------------------------- uploads (server side storage)
function safeName(n) {
  let s = String(n || 'model.3mf').normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  if (!/\.(3mf|stl|obj|step|stp)$/i.test(s)) s += '.3mf';
  while (Buffer.byteLength(s) > 150) s = s.slice(0, -10) + '.gcode.3mf';
  return s;
}
function fileMeta(id) {
  const f = path.join(FILES_DIR, id + '.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}
function listFiles() {
  return fs.readdirSync(FILES_DIR).filter((f) => f.endsWith('.json')).map((f) => fileMeta(f.slice(0, -5))).filter(Boolean)
    .sort((a, b) => b.uploadedAt - a.uploadedAt);
}
const MODEL_EXT = /\.(stl|obj|step|stp)$/i;
const fileOnDisk = (meta) => path.join(FILES_DIR, meta.id + (meta.ext || '.3mf'));
function removeFile(id) {
  for (const f of fs.readdirSync(FILES_DIR)) if (f.startsWith(id + '.') || f.startsWith(id + '_')) fs.unlinkSync(path.join(FILES_DIR, f));
}

// Copy a stored .3mf into the printer (optionally print right after). Returns the job.
function startCopy(meta, { print, plate, options, printerName, filePath, size } = {}) {
  if (meta.kind === 'model') throw new Error('File mô hình cần được slice trước khi in');
  if (!state.device.online) throw new Error('ESP32 đang offline');
  if (uploadBusy()) throw new Error('Đang có file khác được chép, hãy đợi');
  const name = safeName(printerName || meta.name);
  const sz = size || meta.size;
  const job = newJob('upload', (print ? 'Chép & in: ' : 'Chép: ') + name, {
    fileId: meta.id, filePath: filePath || null, printerName: name, size: sz, progress: { done: 0, size: sz },
    print: print ? { plate: +plate || 1, ...(options || {}) } : null,
  });
  if (!deviceSend({ t: 'put', id: job.id, name: '/' + name, size: sz })) updateJob(job, { status: 'error', err: 'ESP32 offline' });
  else updateJob(job, { status: 'running', phase: 'Đang mở kết nối FTPS' });
  return job;
}

// Stream one stored file to the device (started by "pull").
// Credit based: never more than `win` bytes beyond what the device has confirmed ("prog").
function streamToDevice(job, win) {
  const file = job.filePath || fileOnDisk(fileMeta(job.fileId) || { id: job.fileId });
  const ws = deviceWs;
  const fd = fs.openSync(file, 'r');
  const t0 = now();
  const st = { fd, sent: 0, allowed: win || 16384, busy: false, closed: false };
  st.destroy = () => { if (!st.closed) { st.closed = true; fs.closeSync(fd); } };
  st.grant = (done, w) => { st.allowed = Math.max(st.allowed, done + (w || win || 16384)); pump(); };
  job.stream = st;
  job.startedAt = t0;
  updateJob(job, { status: 'running', phase: job.type === 'ota' ? 'Đang gửi firmware' : 'Đang chép vào máy in' });
  function pump() {
    if (st.busy || st.closed) return;
    st.busy = true;
    try {
      while (!st.closed && st.sent < job.size && st.sent < st.allowed) {
        if (!ws || ws.readyState !== 1) return st.destroy();
        const n = Math.min(4096, st.allowed - st.sent, job.size - st.sent);
        const buf = Buffer.allocUnsafe(n);
        const r = fs.readSync(fd, buf, 0, n, st.sent);
        if (r <= 0) break;
        ws.send(r === n ? buf : buf.subarray(0, r), { binary: true });
        st.sent += r;
      }
      if (st.sent >= job.size) st.destroy();
    } catch (e) {
      log('Lỗi đọc file: ' + e.message, 'error');
      st.destroy();
    } finally {
      st.busy = false;
    }
  }
  pump();
}

// ---------------------------------------------------------------- device messages
async function onDeviceDone(job, m) {
  job.stream?.destroy();
  if (!m.ok) {
    updateJob(job, { status: 'error', err: m.err || 'lỗi', phase: '' });
    log(`Chép "${job.printerName}" thất bại: ${m.err}`, 'error');
    return;
  }
  updateJob(job, { progress: { done: job.size, size: job.size }, phase: job.print ? 'Đang gửi lệnh in' : '' });
  log(`Đã chép "${job.printerName}" vào máy in (${(job.size / 1048576).toFixed(1)} MB)`);
  if (job.print) {
    try {
      await new Promise((r) => setTimeout(r, 1500)); // let the printer settle after the upload
      await sendPrint(printPayload(job.printerName, '/', job.print.plate, job.print));
      updateJob(job, { status: 'done', phase: 'Đã gửi lệnh in' });
      log(`Đã gửi lệnh in "${job.printerName}" (plate ${job.print.plate})`);
    } catch (e) {
      updateJob(job, { status: 'error', err: 'Chép xong nhưng gửi lệnh in lỗi: ' + e.message });
    }
  } else updateJob(job, { status: 'done', phase: 'Đã chép xong' });
  refreshPrinterFiles('/').catch(() => {});
}

function onDeviceMessage(raw) {
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  state.device.lastSeen = now();
  switch (m.t) {
    case 'snap_begin':
      snapRx = { id: m.id, chunks: [], size: 0 };
      binTarget = 'snap';
      break;
    case 'get_range':
      if (getRx && getRx.id === m.id) { getRx.idx = m.i; binTarget = 'get'; }
      break;
    case 'thumb_req':
      sendThumbToDevice().catch(() => {});
      break;
    case 'hello':
      state.device.hello = m;
      broadcast({ t: 'device', device: state.device });
      break;
    case 'status':
      state.status = { ...m.p, rssi: m.rssi, heap: m.heap };
      state.status.problems = hms.describeStatus(state.status);
      state.status.hv = harvestView(state.status);
      state.statusAt = now();
      broadcast({ t: 'status', status: state.status, at: state.statusAt });
      notifier.onStatus(state.status);
      onStatusExtras(state.status);
      break;
    case 'mqtt_msg': {
      const d = m.data || {};
      const p = d.print || d.system || d.info || {};
      if (p.command && p.command !== 'push_status') {
        const res = p.result ? ` → ${p.result}${p.reason ? ' (' + p.reason + ')' : ''}${p.err_code ? ' mã ' + p.err_code : ''}` : '';
        log(`Máy in phản hồi: ${p.command}${p.command === 'gcode_line' && p.param ? ' [' + String(p.param).trim().split('\n').join(' | ').slice(0, 80) + ']' : ''}${res}`, p.result && String(p.result).toLowerCase() !== 'success' ? 'warn' : 'info');
      }
      broadcast({ t: 'mqtt', data: d });
      break;
    }
    case 'pull': {
      const job = state.jobs.find((j) => j.id === m.id);
      if (job) streamToDevice(job, m.win);
      break;
    }
    case 'prog': {
      const job = state.jobs.find((j) => j.id === m.id);
      if (!job) break;
      job.stream?.grant?.(m.done, m.win);
      // throttle UI updates to ~2/s
      if (!job._lastUi || now() - job._lastUi > 500 || m.done >= m.size) {
        job._lastUi = now();
        const sec = (now() - (job.startedAt || now())) / 1000;
        updateJob(job, { progress: { done: m.done, size: m.size, speed: sec > 0 ? Math.round(m.done / sec) : 0 } });
      }
      break;
    }
    case 'ls': {
      const p = pending.get(m.id);
      if (p) p.items.push(...(m.items || []));
      break;
    }
    case 'ack':
    case 'done': {
      const job = state.jobs.find((j) => j.id === m.id && (j.type === 'upload' || j.type === 'ota'));
      if (job && job.type === 'ota' && m.t === 'done') {
        job.stream?.destroy?.();
        if (m.ok) { updateJob(job, { status: 'done', phase: 'Xong — ESP32 đang khởi động lại', progress: { done: job.size, size: job.size } }); log('Cập nhật firmware thành công, ESP32 khởi động lại'); }
        else { updateJob(job, { status: 'error', err: m.err }); log('Cập nhật firmware lỗi: ' + m.err, 'error'); }
        break;
      }
      if (job && m.t === 'done') { onDeviceDone(job, m); break; }
      if (job && m.t === 'ack' && !m.ok) { updateJob(job, { status: 'error', err: m.err }); break; }
      const p = pending.get(m.id);
      if (p) {
        clearTimeout(p.timer);
        pending.delete(m.id);
        p.resolve({ ...m, items: p.items });
      }
      break;
    }
  }
}

// ---------------------------------------------------------------- auth
function sign(v) { return crypto.createHmac('sha256', SECRET).update(v).digest('base64url'); }
function makeToken() {
  const exp = String(now() + 30 * 86400e3);
  return exp + '.' + sign(exp);
}
function checkToken(t) {
  if (!t) return false;
  const [exp, sig] = t.split('.');
  if (!exp || !sig || +exp < now()) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
function cookies(req) {
  const o = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) o[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return o;
}
const authed = (req) => checkToken(cookies(req).p2s);
const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const failedLogins = new Map();

// ---------------------------------------------------------------- http helpers
function send(res, code, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(data);
}
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon' };
const PUBLIC = path.join(__dirname, 'public');

function serveStatic(req, res, p) {
  if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(PUBLIC, p));
  if (!f.startsWith(PUBLIC) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return false;
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(f).pipe(res);
  return true;
}

function snapshot() {
  return {
    device: state.device,
    status: state.status,
    statusAt: state.statusAt,
    printerFiles: state.printerFiles,
    jobs: state.jobs.map(publicJob),
    log: state.log.slice(-150),
    files: listFiles(),
    settings,
    snapshot: state.snapshot,
    queue: state.queue,
    ai: publicAi(),
    lastEventId: events.length ? events[events.length - 1].id : 0,
    pmeta: Object.fromEntries(Object.entries(pmeta.map).filter(([, m]) => m.ok).map(([k, m]) => [k, publicMeta(m)])),
  };
}

// ---------------------------------------------------------------- routes
async function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;

  if (p === '/healthz') return send(res, 200, { ok: true, device: state.device.online });

  if (p === '/api/login' && req.method === 'POST') {
    const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress;
    const f = failedLogins.get(ip) || { n: 0, until: 0 };
    if (f.until > now()) return send(res, 429, { error: 'Thử lại sau ít phút' });
    const body = await readJson(req);
    if (!safeEq(body.password || '', ADMIN_PASSWORD)) {
      f.n++;
      if (f.n >= 5) { f.until = now() + 5 * 60e3; f.n = 0; }
      failedLogins.set(ip, f);
      await new Promise((r) => setTimeout(r, 800));
      return send(res, 401, { error: 'Sai mật khẩu' });
    }
    failedLogins.delete(ip);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `p2s=${makeToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secure}`);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/logout') {
    res.setHeader('Set-Cookie', 'p2s=; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }

  // --- read-only share pages (no login)
  let sm;
  if ((sm = p.match(/^\/s\/([A-Za-z0-9_-]{10,})$/)) && req.method === 'GET') {
    if (!shareOf(sm[1])) return send(res, 404, 'Link không tồn tại hoặc đã bị thu hồi', 'text/plain; charset=utf-8');
    return serveStatic(req, res, '/share.html') || send(res, 404, 'not found');
  }
  if ((sm = p.match(/^\/api\/share\/([A-Za-z0-9_-]{10,})\/(state|snapshot\.jpg|snap)$/))) {
    const sh = shareOf(sm[1]);
    if (!sh) return send(res, 404, { error: 'Link không hợp lệ' });
    if (sm[2] === 'state') {
      const s = state.status || {};
      return send(res, 200, { name: sh.name, online: state.device.online, snapshot: state.snapshot || null,
        status: { state: s.state, online: s.online, paused: s.paused, pct: s.pct, remain: s.remain, layer: s.layer, layers: s.layers,
          noz: s.noz, nozT: s.nozT, bed: s.bed, bedT: s.bedT, cham: s.cham, task: s.task, problems: s.problems || [] } });
    }
    if (sm[2] === 'snapshot.jpg') {
      if (!fs.existsSync(SNAP_FILE)) return send(res, 404, { error: 'Chưa có ảnh' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return fs.createReadStream(SNAP_FILE).pipe(res);
    }
    if (sm[2] === 'snap' && req.method === 'POST') {
      if (now() - (shareSnapAt.get(sh.token) || 0) < 60e3) return send(res, 429, { error: 'Mỗi phút chỉ chụp được 1 ảnh' });
      shareSnapAt.set(sh.token, now());
      try { return send(res, 200, await takeSnapshot(30000)); } catch (e) { return send(res, 400, { error: e.message }); }
    }
  }

  if (p.startsWith('/api/')) {
    if (!authed(req)) return send(res, 401, { error: 'Chưa đăng nhập' });
    try {
      return await api(req, res, u, p);
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  if (req.method === 'GET' && serveStatic(req, res, p)) return;
  send(res, 404, { error: 'not found' });
}

async function api(req, res, u, p) {
  const m = req.method;
  let mm;
  if (p === '/api/state' && m === 'GET') return send(res, 200, snapshot());

  // --- upload a .3mf to the server (raw body)
  if (p === '/api/files' && m === 'PUT') {
    const name = safeName(u.searchParams.get('name'));
    const len = +req.headers['content-length'] || 0;
    if (len > MAX_UPLOAD) return send(res, 413, { error: 'File quá lớn' });
    const id = uid();
    const tmp = path.join(FILES_DIR, id + '.part');
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(tmp);
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_UPLOAD) { req.destroy(); ws.destroy(); reject(new Error('File quá lớn')); }
      });
      req.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
      req.on('error', reject);
    }).catch((e) => { try { fs.unlinkSync(tmp); } catch {} throw e; });
    const ext = (name.match(MODEL_EXT) || ['.3mf'])[0].toLowerCase();
    const file = path.join(FILES_DIR, id + ext);
    fs.renameSync(tmp, file);
    const size = fs.statSync(file).size;
    let meta;
    if (ext !== '.3mf') {
      // a raw model: has to be sliced on the server before it can be printed
      meta = { id, name, size, uploadedAt: now(), kind: 'model', ext, plates: [], thumbs: [], parseError: '' };
      if (ext === '.stl') { try { await stlToPng(file, path.join(FILES_DIR, `${id}_p1.png`)); meta.thumbs = [1]; } catch (e) { log('Không vẽ được ảnh xem trước STL: ' + e.message, 'warn'); } }
    } else {
      let info = { plates: [], thumbs: {} }, parseError = '';
      try { info = parse3mf(file); } catch (e) { parseError = e.message; }
      for (const [i, buf] of Object.entries(info.thumbs)) fs.writeFileSync(path.join(FILES_DIR, `${id}_p${i}.png`), buf);
      meta = { id, name, size, uploadedAt: now(), plates: info.plates, thumbs: Object.keys(info.thumbs).map(Number), parseError };
    }
    fs.writeFileSync(path.join(FILES_DIR, id + '.json'), JSON.stringify(meta));
    log(`Đã tải lên server: ${name} (${(size / 1048576).toFixed(1)} MB)`);
    broadcast({ t: 'files_server', files: listFiles() });
    return send(res, 200, meta);
  }
  if ((mm = p.match(/^\/api\/files\/([0-9a-f]+)\/thumb\/(\d+)$/)) && m === 'GET') {
    const f = path.join(FILES_DIR, `${mm[1]}_p${mm[2]}.png`);
    if (!fs.existsSync(f)) return send(res, 404, { error: 'no thumb' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
    return fs.createReadStream(f).pipe(res);
  }
  if ((mm = p.match(/^\/api\/files\/([0-9a-f]+)$/)) && m === 'DELETE') {
    removeFile(mm[1]);
    broadcast({ t: 'files_server', files: listFiles() });
    return send(res, 200, { ok: true });
  }
  // --- copy a stored file into the printer (optionally print right after)
  if ((mm = p.match(/^\/api\/files\/([0-9a-f]+)\/send$/)) && m === 'POST') {
    const meta = fileMeta(mm[1]);
    if (!meta) return send(res, 404, { error: 'Không tìm thấy file' });
    if (!state.device.online) return send(res, 409, { error: 'ESP32 đang offline' });
    if (state.jobs.some((j) => j.type === 'upload' && (j.status === 'running' || j.status === 'queued')))
      return send(res, 409, { error: 'Đang có file khác được chép, hãy đợi' });
    const b = await readJson(req);
    if (b.print && b.options && b.options.harvest) return send(res, 200, publicJob(startHarvestCopy(meta, +b.plate || 1, b.options)));
    const job = startCopy(meta, { print: b.print, plate: b.plate, options: b.options, printerName: b.printerName });
    if (b.print && HARVEST_NAME.test(job.printerName)) markHarvest(job.printerName);
    return send(res, 200, publicJob(job));
  }
  if ((mm = p.match(/^\/api\/jobs\/([0-9a-f]+)\/cancel$/)) && m === 'POST') {
    const job = state.jobs.find((j) => j.id === mm[1]);
    if (!job) return send(res, 404, { error: 'no job' });
    job.stream?.destroy();
    deviceSend({ t: 'cancel', id: uid() });
    if (job.status === 'running' || job.status === 'queued') updateJob(job, { status: 'error', err: 'Đã huỷ' });
    return send(res, 200, { ok: true });
  }

  // --- printer storage
  if (p === '/api/printer/ls' && m === 'POST') {
    const b = await readJson(req);
    const items = await refreshPrinterFiles(b.path || '/');
    return send(res, 200, { items });
  }
  if (p === '/api/printer/meta' && m === 'GET') {
    const pp = u.searchParams.get('path');
    const mt = pmeta.get(pp);
    if (!mt || !mt.ok) {
      const dir = pp.slice(0, pp.lastIndexOf('/')) || '/';
      const it = (state.printerFiles[dir]?.items || []).find((x) => (dir === '/' ? '/' : dir + '/') + x.n === pp);
      if (it) { pmeta.enqueue(dir, [it]); const i = pmeta.todo.findIndex((t) => t.path === pp); if (i > 0) pmeta.todo.unshift(...pmeta.todo.splice(i, 1)); }
      return send(res, 202, { pending: true });
    }
    return send(res, 200, publicMeta(mt));
  }
  if (p === '/api/printer/thumb' && m === 'GET') {
    const mt = pmeta.get(u.searchParams.get('path'));
    const plate = +u.searchParams.get('plate') || (mt && mt.thumbs && mt.thumbs[0]);
    if (!mt || !mt.ok || !mt.thumbs.includes(plate)) return send(res, 404, { error: 'no thumb' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=604800' });
    return fs.createReadStream(pmeta.thumbFile(mt, plate)).pipe(res);
  }
  if (p === '/api/printer/rm' && m === 'POST') {
    const b = await readJson(req);
    if (!b.path || !/\.(3mf|gcode)$/i.test(b.path)) throw new Error('Chỉ xoá được file .3mf/.gcode');
    const r = await deviceRequest({ t: 'rm', id: uid(), path: b.path }, 30000);
    if (!r.ok) throw new Error(r.err || 'Xoá lỗi');
    log(`Đã xoá trên máy in: ${b.path}`);
    const dir = b.path.slice(0, b.path.lastIndexOf('/')) || '/';
    refreshPrinterFiles(dir).catch(() => {});
    return send(res, 200, { ok: true });
  }
  if (p === '/api/printer/print' && m === 'POST') {
    const b = await readJson(req);
    const full = String(b.path || '');
    const i = full.lastIndexOf('/');
    const dir = i > 0 ? full.slice(0, i) : '/';
    const name = full.slice(i + 1);
    if (!name.toLowerCase().endsWith('.3mf')) throw new Error('Cần file .3mf');
    const payload = printPayload(name, dir, +b.plate || 1, b.options || {});
    const direct = async () => { await sendPrint(payload); log(`Đã gửi lệnh in "${full}" (plate ${+b.plate || 1})`); };
    if (b.options && b.options.harvest) {
      if (!harvestReady()) throw new Error(NOT_READY);
      if (uploadBusy()) throw new Error('Đang có file khác được chép, hãy đợi');
      startUsbHarvest(full, +b.plate || 1, b.options, direct).catch((err) => {
        log(`In có gạt vật "${full}" lỗi: ${err.message}`, 'error');
        tg.notify(null, `⚠ <b>Không in được</b>
${escHtml(name)}: ${escHtml(err.message)}`).catch(() => {});
      });
      return send(res, 200, { ok: true, harvest: 'preparing' });
    }
    await direct();
    if (HARVEST_NAME.test(name)) markHarvest(name);
    return send(res, 200, { ok: true, payload });
  }
  if (p === '/api/printer/cmd' && m === 'POST') {
    const b = await readJson(req);
    if (b.action === 'refresh') { deviceSend({ t: 'status_req' }); return send(res, 200, { ok: true }); }
    if ((b.action === 'pause' || b.action === 'stop') && b.confirm !== true)
      throw new Error('Lệnh tạm dừng/dừng cần được xác nhận');
    const f = COMMANDS[b.action];
    if (!f) throw new Error('Lệnh không hợp lệ');
    if (IDLE_ONLY.has(b.action) && busyPrinting()) throw new Error('Máy in đang in, không thể thực hiện lệnh này');
    if ((b.action === 'load' || b.action === 'unload') && b.confirm !== true) throw new Error('Cần xác nhận');
    await sendMqtt(f(b));
    log(`Lệnh: ${b.action}${b.level ? ' ' + b.level : ''}${b.target ? ` ${b.target} ${b.value}°` : ''}${b.fan ? ` P${b.fan} ${b.pct}%` : ''}${b.on !== undefined ? (b.on ? ' bật' : ' tắt') : ''}${b.line ? ' ' + b.line : ''}`);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/printer/raw' && m === 'POST') {
    const b = await readJson(req);
    if (!b.payload || typeof b.payload !== 'object') throw new Error('payload phải là JSON object');
    await sendMqtt(b.payload);
    log('Đã gửi MQTT thô: ' + JSON.stringify(b.payload).slice(0, 200));
    return send(res, 200, { ok: true });
  }
  if (p === '/api/settings' && m === 'POST') {
    const b = await readJson(req);
    for (const k of Object.keys(settings)) if (k in b) settings[k] = b[k];
    saveSettings();
    broadcast({ t: 'settings', settings });
    return send(res, 200, settings);
  }
  // --- history & statistics
  if (p === '/api/history' && m === 'GET') return send(res, 200, { items: history.items.slice(0, 300), stats: history.stats(+settings.filamentPrice || 0) });
  if ((mm = p.match(/^\/api\/history\/([0-9a-f]+)$/)) && m === 'DELETE') { history.remove(mm[1]); return send(res, 200, { ok: true }); }
  // --- queue
  if (p === '/api/queue' && m === 'GET') return send(res, 200, state.queue);
  if (p === '/api/queue' && m === 'POST') {
    const b = await readJson(req);
    if (b.source === 'printer') {
      const full = String(b.path || '');
      if (!/\.3mf$/i.test(full)) throw new Error('Cần file .3mf');
      const e = { id: uid(), source: 'printer', path: full, name: full.slice(full.lastIndexOf('/') + 1), plate: +b.plate || 1, options: b.options || {}, addedAt: now(),
        harvest: b.options && b.options.harvest ? { ok: false, pending: true, reason: 'Đang tải về từ USB để kiểm tra…' } : undefined };
      if (e.harvest && !harvestReady()) throw new Error(NOT_READY);
      state.queue.items.push(e);
      saveQueue();
      log(`Thêm vào hàng đợi (từ máy in): ${e.name} (plate ${e.plate})`);
      // check first; the queue does not start anything while the download job runs
      if (e.harvest) checkPrinterEntry(e).finally(() => queueTick(state.status));
      else queueTick(state.status);
      return send(res, 200, state.queue);
    }
    const meta = fileMeta(b.fileId);
    if (!meta) throw new Error('Không tìm thấy file');
    const e = { id: uid(), source: 'server', fileId: meta.id, name: safeName(meta.name), plate: +b.plate || 1, options: b.options || {}, addedAt: now() };
    if (e.options.harvest) {
      if (!harvestReady()) throw new Error(NOT_READY);
      let info;
      try { info = harvest.analyze3mf(path.join(FILES_DIR, meta.id + '.3mf'), e.plate); } catch (err) { throw new Error('Không gạt được: ' + err.message); }
      const why = info.harvested ? '' : harvest.checkHarvestable(info, settings.harvest);
      if (why) throw new Error('Không gạt được: ' + why);
      e.harvest = { ok: true, reason: '', maxZ: info.maxZ, bbox: info.bbox, materials: info.materials, ...(info.harvested ? { builtIn: true } : {}) };
    }
    state.queue.items.push(e);
    saveQueue();
    log(`Thêm vào hàng đợi: ${e.name} (plate ${e.plate})`);
    queueTick(state.status);
    return send(res, 200, state.queue);
  }
  if ((mm = p.match(/^\/api\/queue\/([0-9a-f]+)$/)) && m === 'DELETE') {
    state.queue.items = state.queue.items.filter((x) => x.id !== mm[1]);
    if (!state.queue.items.length) state.queue.waitingClear = false;
    saveQueue();
    return send(res, 200, state.queue);
  }
  if ((mm = p.match(/^\/api\/queue\/([0-9a-f]+)\/up$/)) && m === 'POST') {
    const i = state.queue.items.findIndex((x) => x.id === mm[1]);
    if (i > 0) { const [x] = state.queue.items.splice(i, 1); state.queue.items.splice(i - 1, 0, x); saveQueue(); }
    return send(res, 200, state.queue);
  }
  if (p === '/api/queue/go' && m === 'POST') { const j = queueGo(); return send(res, 200, j.stream !== undefined || j.type ? publicJob(j) : j); }
  if (p === '/api/queue/pause' && m === 'POST') {
    const b = await readJson(req);
    state.queue.paused = !!b.paused;
    if (state.queue.paused) state.queue.waitingClear = false;
    saveQueue();
    queueTick(state.status);
    return send(res, 200, state.queue);
  }
  // --- share links
  if (p === '/api/shares' && m === 'GET') return send(res, 200, shares);
  if (p === '/api/shares' && m === 'POST') {
    const b = await readJson(req);
    const sh = { token: crypto.randomBytes(12).toString('base64url'), name: String(b.name || 'Chia sẻ').slice(0, 40), createdAt: now() };
    shares.push(sh);
    saveShares();
    return send(res, 200, shares);
  }
  if ((mm = p.match(/^\/api\/shares\/([A-Za-z0-9_-]+)$/)) && m === 'DELETE') {
    shares = shares.filter((s) => s.token !== mm[1]);
    saveShares();
    return send(res, 200, shares);
  }
  // --- automatic part removal (harvest)
  if (p === '/api/harvest' && m === 'GET') return send(res, 200, { cfg: settings.harvest, ready: harvestReady() });
  if (p === '/api/harvest' && m === 'POST') {
    const b = await readJson(req);
    const h = settings.harvest;
    const path0 = JSON.stringify([h.leftX, h.clearYMin, h.clearYMax]);
    const num = (k, lo, hi) => { if (b[k] !== undefined) { const v = +b[k]; if (!(v >= lo && v <= hi)) throw new Error(`${k} phải trong khoảng ${lo}..${hi}`); h[k] = v; } };
    num('coolMin', 0, 60); num('pushZ', 0.8, 10); num('nudge', 0, 10); num('nudges', 0, 6); num('nudgeSpeed', 120, 3000);
    num('pushSpeed', 300, 6000); num('spacing', 5, 40); num('leftX', -30, 0); num('clearYMin', -10, 200); num('clearYMax', 50, 256);
    num('maxHeight', 3, 120); num('autoContinueSec', 30, 1800);
    if (h.clearYMax <= h.clearYMin + 20) throw new Error('clearYMax phải lớn hơn clearYMin ít nhất 20mm');
    // the path to the gap changed: it has to be watched again in the air
    if (JSON.stringify([h.leftX, h.clearYMin, h.clearYMax]) !== path0 && h.dryRunOk) { h.dryRunOk = false; log('Đã đổi vùng gạt: cần chạy thử lại'); }
    if (b.ack !== undefined) h.ack = !!b.ack;
    // geometry changed -> re-check queued files that asked for the sweep
    for (const e of state.queue.items) if (e.harvest && !e.harvest.builtIn && e.harvest.maxZ != null && e.harvest.bbox)
      { const why = harvest.checkHarvestable({ model: 'P2S', maxZ: e.harvest.maxZ, bbox: e.harvest.bbox, materials: e.harvest.materials, m18: 1 }, h); e.harvest.ok = !why; e.harvest.reason = why; }
    saveSettings(); saveQueue();
    broadcast({ t: 'settings', settings });
    return send(res, 200, { cfg: h, ready: harvestReady() });
  }
  if (p === '/api/harvest/dryrun' && m === 'POST') {
    const b = await readJson(req);
    if (b.confirm !== true) throw new Error('Cần xác nhận bàn in đang trống');
    if (busyPrinting()) throw new Error('Máy in đang in');
    let info = { model: 'P2S', maxZ: 10, bbox: { x0: 100, y0: 100, x1: 150, y1: 140 }, m18: 1 };
    const qe = state.queue.items.find((x) => x.harvest && x.harvest.bbox);
    if (qe) info = { model: 'P2S', maxZ: qe.harvest.maxZ, bbox: qe.harvest.bbox, m18: 1 };
    const g = harvest.buildHarvest(info, settings.harvest, { dry: true, home: true });
    // split into small gcode_line commands (MQTT buffer on the ESP32 is 2 KB)
    const lines = g.split('\n').filter((l) => l && !l.startsWith(';'));
    const chunks = [];
    let cur = '';
    for (const l of lines) { if (cur.length + l.length > 900) { chunks.push(cur); cur = ''; } cur += l + '\n'; }
    if (cur) chunks.push(cur);
    for (const c of chunks) await sendMqtt({ print: { sequence_id: seq(), command: 'gcode_line', param: c } });
    log(`Chạy thử quy trình gạt (trên không): ${lines.length} lệnh G-code, ${chunks.length} gói`);
    return send(res, 200, { ok: true, lines: lines.length, gcode: g });
  }
  if (p === '/api/harvest/dryrun-ok' && m === 'POST') {
    settings.harvest.dryRunOk = true;
    saveSettings();
    log('Đã xác nhận chạy thử quy trình gạt đúng');
    return send(res, 200, { cfg: settings.harvest, ready: harvestReady() });
  }
  // can plate N of a server file be swept? (material, size, position) - the apps turn the switch on by themselves
  if ((mm = p.match(/^\/api\/files\/([0-9a-f]+)\/harvest$/)) && m === 'GET') {
    const meta = fileMeta(mm[1]);
    if (!meta) throw new Error('Không tìm thấy file');
    const plate = +u.searchParams.get('plate') || 1;
    let info;
    try { info = harvest.analyze3mf(path.join(FILES_DIR, meta.id + '.3mf'), plate); }
    catch (err) { return send(res, 200, { ready: harvestReady(), ok: false, reason: err.message }); }
    const why = info.harvested ? '' : harvest.checkHarvestable(info, settings.harvest);
    return send(res, 200, { ready: harvestReady(), ok: !why, builtIn: !!info.harvested, reason: why, maxZ: info.maxZ, materials: info.materials || [] });
  }
  // write <name>_harvest.gcode.3mf next to the original (plate N patched), to print later or copy to the USB
  if ((mm = p.match(/^\/api\/files\/([0-9a-f]+)\/harvest$/)) && m === 'POST') {
    const meta = fileMeta(mm[1]);
    if (!meta) throw new Error('Không tìm thấy file');
    if (!harvestReady()) throw new Error(NOT_READY);
    const b = await readJson(req);
    return send(res, 200, makeHarvestFile(meta, +b.plate || 1));
  }
  if (p === '/api/harvest/preview' && m === 'GET') {
    const qe = state.queue.items.find((x) => x.id === u.searchParams.get('id'));
    if (!qe || !qe.harvest || !qe.harvest.bbox) throw new Error('Không có dữ liệu cho file này');
    return send(res, 200, { gcode: harvest.buildHarvest({ model: 'P2S', maxZ: qe.harvest.maxZ, bbox: qe.harvest.bbox, m18: 1 }, settings.harvest) });
  }
  // --- slicing on the server (Bambu Studio CLI in the p2s-slicer container)
  if (p === '/api/slicer/profiles' && m === 'GET') {
    if (!SLICER_URL) throw new Error('Chưa cấu hình dịch vụ slice');
    const nz = u.searchParams.get('nozzle') || '0.4';
    const key = 'nz' + nz;
    if (!slicerProfiles[key] || now() - slicerProfiles[key].at > 3600e3) {
      const r = await fetch(`${SLICER_URL}/profiles?nozzle=${encodeURIComponent(nz)}`, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('Dịch vụ slice không phản hồi');
      slicerProfiles[key] = { at: now(), data: await r.json() };
    }
    return send(res, 200, slicerProfiles[key].data);
  }
  if ((mm = p.match(/^\/api\/files\/([0-9a-f]+)\/slice$/)) && m === 'POST') {
    if (!SLICER_URL) throw new Error('Chưa cấu hình dịch vụ slice');
    const meta = fileMeta(mm[1]);
    if (!meta) throw new Error('Không tìm thấy file');
    if (state.jobs.some((j) => j.type === 'slice' && j.status === 'running')) throw new Error('Đang slice một file khác');
    const b = await readJson(req);
    const job = newJob('slice', 'Slice: ' + meta.name, { fileId: meta.id, progress: { done: 0, size: 0 } });
    updateJob(job, { status: 'running', phase: 'Đang slice trên server…' });
    runSlice(job, meta, b).catch((e) => { updateJob(job, { status: 'error', err: e.message, phase: '' }); log(`Slice "${meta.name}" lỗi: ${e.message}`, 'error'); });
    return send(res, 200, publicJob(job));
  }
  if (p === '/api/ams/materials' && m === 'GET') {
    if (!SLICER_URL) throw new Error('Chưa cấu hình dịch vụ slice');
    if (!slicerProfiles.materials) {
      const r = await fetch(`${SLICER_URL}/materials`, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('Không lấy được danh sách vật liệu');
      slicerProfiles.materials = await r.json();
    }
    return send(res, 200, slicerProfiles.materials);
  }
  if (p === '/api/hms' && m === 'GET') return send(res, 200, hms.describeStatus(state.status));
  if (p === '/api/telegram' && m === 'GET') return send(res, 200, tg.publicCfg());
  if (p === '/api/telegram' && m === 'POST') return send(res, 200, await tg.update(await readJson(req)));
  if (p === '/api/telegram/detect' && m === 'POST') {
    const r = await tg.detectChat();
    await tg.send(`✅ Đã liên kết với P2S Bridge. Bạn sẽ nhận thông báo của máy in tại đây.
Gõ /status để xem trạng thái.`);
    return send(res, 200, { ...r, cfg: tg.publicCfg() });
  }
  // --- AI (OpenRouter)
  if (p === '/api/ai' && m === 'GET') return send(res, 200, { cfg: ai.publicCfg(), state: publicAi() });
  if (p === '/api/ai' && m === 'POST') {
    const cfg = await ai.update(await readJson(req));
    broadcastAi();
    return send(res, 200, { cfg, state: publicAi() });
  }
  if (p === '/api/ai/models' && m === 'GET') return send(res, 200, { models: await ai.listModels() });
  if (p === '/api/ai/check' && m === 'POST') {
    if (aiState.busy) throw new Error('AI đang kiểm tra, chờ chút');
    aiState.busy = true; broadcastAi();
    try { return send(res, 200, await aiCheck(true)); } finally { aiState.busy = false; broadcastAi(); }
  }
  if (p === '/api/ai/advise' && m === 'POST') return send(res, 200, await aiAdvise(await readJson(req)));
  if (p === '/api/ai/apply' && m === 'POST') {
    const b = await readJson(req);
    if (b.suggestion) return send(res, 200, await aiApplySuggestion(String(b.suggestion)));
    if (!Array.isArray(b.actions) || !b.actions.length) throw new Error('Thiếu thay đổi cần áp dụng');
    return send(res, 200, await aiApply(b.actions.slice(0, 6), 'tư vấn'));
  }
  if ((mm = p.match(/^\/api\/ai\/suggestions\/([0-9a-f]+)\/dismiss$/)) && m === 'POST') {
    const sg = aiState.suggestions.find((x) => x.id === mm[1]);
    if (sg && sg.status === 'pending') { sg.status = 'dismissed'; broadcastAi(); }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/events' && m === 'GET') {
    const since = +u.searchParams.get('since') || 0;
    return send(res, 200, { events: events.filter((e) => e.id > since || (e.photoAt && e.photoAt > since)), last: events.length ? events[events.length - 1].id : 0 });
  }
  if (p === '/api/snapshot' && m === 'POST') return send(res, 200, await takeSnapshot(3000));
  if (p === '/api/snapshot.jpg' && m === 'GET') {
    if (!fs.existsSync(SNAP_FILE)) return send(res, 404, { error: 'Chưa có ảnh' });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
    return fs.createReadStream(SNAP_FILE).pipe(res);
  }
  if (p === '/api/telegram/test' && m === 'POST') {
    if (!tg.ready()) throw new Error('Cần nhập token và chat ID trước');
    const pst = state.status;
    const photo = pst && pst.task ? thumbFor(pst.task, notifier.plateOf(pst)) : null;
    const html = '🔔 <i>Tin nhắn thử từ P2S Bridge</i>\n\n' + notifier.statusText(pst, state.device);
    if (photo && html.length <= 1000) await tg.sendPhoto(html, photo, tg.cfg.chatId, notifier.buttons());
    else await tg.send(html, tg.cfg.chatId, notifier.buttons());
    return send(res, 200, { ok: true });
  }
  // --- ESP32 firmware (OTA)
  if (p === '/api/firmware' && m === 'GET') return send(res, 200, { stored: fwMeta(), device: state.device.hello?.fw || null });
  if (p === '/api/firmware' && m === 'PUT') {
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 2 * 1024 * 1024) throw new Error('File quá lớn (>2 MB)'); chunks.push(c); }
    const meta = parseFirmware(Buffer.concat(chunks));
    fs.writeFileSync(FW_FILE, Buffer.concat(chunks));
    fs.writeFileSync(FW_META, JSON.stringify(meta));
    log(`Đã tải firmware ${meta.version} lên server (${(meta.size / 1024).toFixed(0)} KB)`);
    return send(res, 200, meta);
  }
  if (p === '/api/firmware/install' && m === 'POST') {
    const meta = fwMeta();
    if (!meta) throw new Error('Chưa có firmware trên server');
    if (!state.device.online) throw new Error('ESP32 đang offline');
    if (state.jobs.some((j) => (j.type === 'upload' || j.type === 'ota') && j.status === 'running')) throw new Error('Đang có tác vụ chép khác');
    const job = newJob('ota', `Cập nhật firmware ${meta.version}`, { filePath: FW_FILE, size: meta.size, progress: { done: 0, size: meta.size } });
    if (!deviceSend({ t: 'ota', id: job.id, size: meta.size })) updateJob(job, { status: 'error', err: 'ESP32 offline' });
    else updateJob(job, { status: 'running', phase: 'ESP32 đang xoá phân vùng OTA' });
    log(`Bắt đầu cập nhật firmware ESP32 lên ${meta.version}`);
    return send(res, 200, publicJob(job));
  }
  if (p === '/api/device/reboot' && m === 'POST') {
    deviceSend({ t: 'reboot', id: uid() });
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------- server-side slicing
const slicerProfiles = {};
async function runSlice(job, meta, o) {
  const t0 = now();
  const q = new URLSearchParams({ name: meta.name, nozzle: String(o.nozzle || '0.4'), support: o.support ? '1' : '0' });
  if (o.process) q.set('process', o.process);
  if (o.filament) q.set('filament', o.filament);
  if (o.project) q.set('project', '1');
  if (o.plate) q.set('plate', o.plate);
  const r = await fetch(`${SLICER_URL}/slice?${q}`, {
    method: 'POST', body: fs.readFileSync(fileOnDisk(meta)), headers: { 'Content-Type': 'application/octet-stream' },
    signal: AbortSignal.timeout(16 * 60e3),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || 'slice lỗi ' + r.status); }
  const out = Buffer.from(await r.arrayBuffer());
  const id = uid();
  const file = path.join(FILES_DIR, id + '.3mf');
  fs.writeFileSync(file, out);
  let info = { plates: [], thumbs: {} };
  try { info = parse3mf(file); } catch (e) { throw new Error('File sau khi slice không đọc được: ' + e.message); }
  // the CLI reports metres of filament only: estimate grams (1.75 mm filament, density per material)
  const DENSITY = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PC: 1.2, PA: 1.14 };
  for (const pl of info.plates) {
    let total = 0;
    for (const f of pl.filaments || []) {
      if (!f.used_g && f.used_m) f.used_g = Math.round(f.used_m * Math.PI * 0.0875 * 0.0875 * 100 * (DENSITY[String(f.type).toUpperCase().split(/[-\s]/)[0]] || 1.24) * 10) / 10;
      total += f.used_g || 0;
    }
    if (!pl.weight && total) pl.weight = Math.round(total * 10) / 10;
  }
  // headless Bambu Studio writes no thumbnails: reuse the preview of the source
  const thumbs = {};
  for (const [i, buf] of Object.entries(info.thumbs)) thumbs[i] = buf;
  if (!Object.keys(thumbs).length) for (const n of meta.thumbs || []) {
    const f = path.join(FILES_DIR, `${meta.id}_p${n}.png`);
    if (fs.existsSync(f)) thumbs[n] = fs.readFileSync(f);
  }
  for (const [i, buf] of Object.entries(thumbs)) fs.writeFileSync(path.join(FILES_DIR, `${id}_p${i}.png`), buf);
  const name = safeName(meta.name.replace(/(\.gcode)?\.(3mf|stl|obj|step|stp)$/i, '') + '.gcode.3mf');
  let hvNote = '';
  const nm = { id, name, size: out.length, uploadedAt: now(), plates: info.plates, thumbs: Object.keys(thumbs).map(Number), parseError: '', slicedFrom: meta.id,
    sliceSettings: { nozzle: o.nozzle, process: o.process, filament: o.filament, support: !!o.support } };
  fs.writeFileSync(path.join(FILES_DIR, id + '.json'), JSON.stringify(nm));
  let resultId = id;
  // "remove the part when done": add a _harvest copy of the sliced plate when it qualifies
  if (o.harvest) {
    const plate = (info.plates.find((x) => x.sliced) || {}).index || 1;
    try { resultId = makeHarvestFile(nm, plate).id; hvNote = ' · có gạt vật'; }
    catch (err) { hvNote = ' · không gạt được: ' + err.message; log(`Slice "${meta.name}": không chèn được quy trình gạt: ${err.message}`, 'warn'); }
  }
  broadcast({ t: 'files_server', files: listFiles() });
  const pl = info.plates.find((x) => x.sliced) || {};
  updateJob(job, { status: 'done', phase: `Xong sau ${Math.round((now() - t0) / 1000)} giây` + (pl.prediction ? ` · in khoảng ${Math.round(pl.prediction / 60)} phút` : '') + hvNote, resultFileId: resultId });
  log(`Đã slice "${meta.name}" → ${name}`);
}

// ---------------------------------------------------------------- server + websockets
const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => { try { send(res, 500, { error: e.message }); } catch {} });
});
server.requestTimeout = 0; // large uploads from phones on slow links

const wssDevice = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
const wssClient = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, sock, head) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/ws/device') {
    const auth = req.headers.authorization || '';
    if (!safeEq(auth, 'Bearer ' + DEVICE_TOKEN)) {
      sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return sock.destroy();
    }
    wssDevice.handleUpgrade(req, sock, head, (ws) => wssDevice.emit('connection', ws, req));
  } else if (p === '/ws/client') {
    if (!authed(req)) { sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return sock.destroy(); }
    wssClient.handleUpgrade(req, sock, head, (ws) => wssClient.emit('connection', ws, req));
  } else sock.destroy();
});

wssDevice.on('connection', (ws, req) => {
  if (deviceWs) try { deviceWs.terminate(); } catch {}
  deviceWs = ws;
  Object.assign(state.device, {
    online: true, lastSeen: now(), connectedAt: now(),
    remote: req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress,
  });
  log('ESP32 đã kết nối');
  notifier.onDevice(true);
  broadcast({ t: 'device', device: state.device });
  ws.on('message', (data, isBinary) => {
    if (!isBinary) return onDeviceMessage(data.toString('utf8'));
    state.device.lastSeen = now();
    if (binTarget === 'get' && getRx && getRx.idx >= 0) getRx.parts[getRx.idx].push(data);
    else if (snapRx && snapRx.size < 2e6) { snapRx.chunks.push(data); snapRx.size += data.length; }
  });
  ws.on('close', () => {
    if (deviceWs !== ws) return;
    deviceWs = null;
    state.device.online = false;
    log('ESP32 mất kết nối', 'warn');
    notifier.onDevice(false);
    broadcast({ t: 'device', device: state.device });
    for (const j of state.jobs) if ((j.type === 'upload' || j.type === 'ota') && j.status === 'running') {
      j.stream?.destroy();
      updateJob(j, { status: 'error', err: 'ESP32 mất kết nối giữa chừng' });
    }
    for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error('ESP32 mất kết nối')); pending.delete(id); }
  });
});
// drop a silent device connection
setInterval(() => {
  if (deviceWs && now() - state.device.lastSeen > 100e3) { log('ESP32 im lặng quá lâu, ngắt kết nối', 'warn'); deviceWs.terminate(); }
}, 20e3);

wssClient.on('connection', (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({ t: 'snapshot', ...snapshot() }));
  ws.on('close', () => clients.delete(ws));
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
});
setInterval(() => {
  for (const ws of clients) {
    if (!ws.isAlive) { ws.terminate(); clients.delete(ws); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30e3);

// clean up server-side uploads older than 30 days
setInterval(() => {
  for (const f of listFiles()) if (now() - f.uploadedAt > 30 * 86400e3) removeFile(f.id);
}, 6 * 3600e3);

notifier.onDevice(false); // alert if the ESP32 never shows up after a server restart
server.listen(PORT, HOST, () => console.log(`P2S Bridge server on http://${HOST}:${PORT}  (data: ${DATA_DIR})`));
