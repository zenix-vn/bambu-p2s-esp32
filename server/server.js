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

// ---------------------------------------------------------------- config
const PORT = +process.env.PORT || 8460;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const DEVICE_TOKEN = process.env.DEVICE_TOKEN || '';
const MAX_UPLOAD = (+process.env.MAX_UPLOAD_MB || 300) * 1024 * 1024;
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://bambu.zenix.vn';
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
  { urlMode: 'sdcard', defaultBedLeveling: true, defaultTimelapse: false, defaultFlowCali: false, defaultVibrationCali: false },
  fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {}
);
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
  if (j.type === 'upload' && before !== j.status && (j.status === 'done' || j.status === 'error')) notifier.onUpload(j);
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
function thumbFor(task, plate) {
  if (!task) return null;
  const norm = (n) => String(n).normalize('NFC').replace(/(\.gcode)?\.3mf$/i, '').trim().toLowerCase();
  const f = listFiles().find((x) => norm(x.name) === norm(task) || norm(x.name).endsWith(norm(task)));
  if (!f || !f.thumbs || !f.thumbs.length) return null;
  const i = f.thumbs.includes(plate) ? plate : f.thumbs[0];
  return path.join(FILES_DIR, `${f.id}_p${i}.png`);
}
const tg = new Telegram(path.join(DATA_DIR, 'telegram.json'), async (cmd) => {
  if (cmd === '/anh' || cmd === '/photo' || cmd === '/cam') {
    await tg.send('📷 Đang chụp ảnh…');
    await takeSnapshot(5000);
    await tg.sendPhoto(notifier.statusText(state.status, state.device), SNAP_FILE);
  } else if (cmd === '/status' || cmd === '/trangthai') {
    const p = state.status;
    const photo = p && p.task ? thumbFor(p.task, notifier.plateOf(p)) : null;
    const html = notifier.statusText(p, state.device) + `
<a href="${PUBLIC_URL}">Mở P2S Bridge</a>`;
    if (photo) await tg.sendPhoto(html, photo); else await tg.send(html);
  } else {
    await tg.send(`<b>P2S Bridge</b>
/status — trạng thái máy in hiện tại
/anh — chụp ảnh camera máy in

Thông báo tự động: bắt đầu in, in xong, in lỗi, tạm dừng, cảnh báo HMS, mất kết nối, chép file.`);
  }
});
const notifier = new Notifier(tg, { stateFile: path.join(DATA_DIR, 'notify-state.json'), thumbFor, baseUrl: PUBLIC_URL, log: (t) => log(t),
  liveShot: () => takeSnapshot(10000).then(() => SNAP_FILE) });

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

async function sendMqtt(payload) {
  const id = uid();
  const r = await deviceRequest({ t: 'mqtt', id, payload }, 10000);
  if (!r.ok) throw new Error(r.err || 'Gửi lệnh thất bại');
  return r;
}

async function refreshPrinterFiles(dir) {
  const id = uid();
  const r = await deviceRequest({ t: 'ls', id, path: dir }, 45000);
  if (!r.ok) throw new Error(r.err || 'LIST lỗi');
  const items = r.items.filter((x) => x.n !== '.' && x.n !== '..');
  state.printerFiles[dir] = { items, at: now() };
  broadcast({ t: 'files', path: dir, items, at: now() });
  return items;
}

// ---------------------------------------------------------------- uploads (server side storage)
function safeName(n) {
  let s = String(n || 'model.3mf').normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  if (!/\.3mf$/i.test(s)) s += '.3mf';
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
function removeFile(id) {
  for (const f of fs.readdirSync(FILES_DIR)) if (f.startsWith(id + '.') || f.startsWith(id + '_')) fs.unlinkSync(path.join(FILES_DIR, f));
}

// Stream one stored file to the device (started by "pull").
// Credit based: never more than `win` bytes beyond what the device has confirmed ("prog").
function streamToDevice(job, win) {
  const file = job.filePath || path.join(FILES_DIR, job.fileId + '.3mf');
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
      await sendMqtt(printPayload(job.printerName, '/', job.print.plate, job.print));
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
      break;
    case 'hello':
      state.device.hello = m;
      broadcast({ t: 'device', device: state.device });
      break;
    case 'status':
      state.status = { ...m.p, rssi: m.rssi, heap: m.heap };
      state.statusAt = now();
      broadcast({ t: 'status', status: state.status, at: state.statusAt });
      notifier.onStatus(state.status);
      break;
    case 'mqtt_msg': {
      const d = m.data || {};
      const p = d.print || d.system || d.info || {};
      if (p.command && p.command !== 'push_status') {
        const res = p.result ? ` → ${p.result}${p.reason ? ' (' + p.reason + ')' : ''}` : '';
        log(`Máy in phản hồi: ${p.command}${res}`, p.result && String(p.result).toLowerCase() !== 'success' ? 'warn' : 'info');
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
    const file = path.join(FILES_DIR, id + '.3mf');
    fs.renameSync(tmp, file);
    const size = fs.statSync(file).size;
    let info = { plates: [], thumbs: {} }, parseError = '';
    try { info = parse3mf(file); } catch (e) { parseError = e.message; }
    for (const [i, buf] of Object.entries(info.thumbs)) fs.writeFileSync(path.join(FILES_DIR, `${id}_p${i}.png`), buf);
    const meta = { id, name, size, uploadedAt: now(), plates: info.plates, thumbs: Object.keys(info.thumbs).map(Number), parseError };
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
    const printerName = safeName(b.printerName || meta.name);
    const job = newJob('upload', (b.print ? 'Chép & in: ' : 'Chép: ') + printerName, {
      fileId: meta.id, printerName, size: meta.size, progress: { done: 0, size: meta.size },
      print: b.print ? { plate: +b.plate || 1, ...b.options } : null,
    });
    if (!deviceSend({ t: 'put', id: job.id, name: '/' + printerName, size: meta.size })) {
      updateJob(job, { status: 'error', err: 'ESP32 offline' });
    } else updateJob(job, { status: 'running', phase: 'Đang mở kết nối FTPS' });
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
    await sendMqtt(payload);
    log(`Đã gửi lệnh in "${full}" (plate ${+b.plate || 1})`);
    return send(res, 200, { ok: true, payload });
  }
  if (p === '/api/printer/cmd' && m === 'POST') {
    const b = await readJson(req);
    if (b.action === 'refresh') { deviceSend({ t: 'status_req' }); return send(res, 200, { ok: true }); }
    if ((b.action === 'pause' || b.action === 'stop') && b.confirm !== true)
      throw new Error('Lệnh tạm dừng/dừng cần được xác nhận');
    const f = COMMANDS[b.action];
    if (!f) throw new Error('Lệnh không hợp lệ');
    await sendMqtt(f(b));
    log(`Lệnh: ${b.action}${b.level ? ' ' + b.level : ''}${b.on !== undefined ? (b.on ? ' bật' : ' tắt') : ''}${b.line ? ' ' + b.line : ''}`);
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
  if (p === '/api/telegram' && m === 'GET') return send(res, 200, tg.publicCfg());
  if (p === '/api/telegram' && m === 'POST') return send(res, 200, await tg.update(await readJson(req)));
  if (p === '/api/telegram/detect' && m === 'POST') {
    const r = await tg.detectChat();
    await tg.send(`✅ Đã liên kết với P2S Bridge. Bạn sẽ nhận thông báo của máy in tại đây.
Gõ /status để xem trạng thái.`);
    return send(res, 200, { ...r, cfg: tg.publicCfg() });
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
    const html = '🔔 <b>Thông báo thử</b>\n' + notifier.statusText(pst, state.device);
    if (photo) await tg.sendPhoto(html, photo); else await tg.send(html);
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
    if (snapRx && snapRx.size < 2e6) { snapRx.chunks.push(data); snapRx.size += data.length; }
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
