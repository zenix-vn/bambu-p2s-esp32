'use strict';
const $ = (s) => document.querySelector(s);
const ic = (n) => `<svg class="ic"><use href="/icons.svg#${n}"/></svg>`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const S = { device: {}, status: null, jobs: [], files: [], printerFiles: {}, log: [], settings: {} };
let ws, wsTimer;

// ------------------------------------------------------------ api
async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opts,
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body });
  if (r.status === 401) { showLogin(); throw new Error('Chưa đăng nhập'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function toast(msg, ms = 3000) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}
const act = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, 4500); } };
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
const fmtMin = (m) => (m > 0 ? (m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}m`) : '—');
const fmtSec = (s) => fmtMin(Math.round(s / 60));

// ------------------------------------------------------------ login
function showLogin() { $('#login').classList.remove('hidden'); $('#app').classList.add('hidden'); }
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  $('#loginErr').textContent = '';
  try {
    await api('/api/login', { method: 'POST', body: { password: $('#pw').value } });
    start();
  } catch (err) { $('#loginErr').textContent = err.message; }
};

async function start() {
  try { Object.assign(S, await api('/api/state')); } catch { return; }
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  renderAll();
  connectWs();
  api('/api/telegram').then(renderTg).catch(() => {});
  api('/api/firmware').then(renderFw).catch(() => {});
  api('/api/harvest').then(renderHarvest).catch(() => {});
  api('/api/ai').then((r) => { S.aiCfg = r.cfg; S.ai = r.state; renderAi(); renderAiCfg(); }).catch(() => {});
}

function connectWs() {
  clearTimeout(wsTimer);
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/client');
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    switch (m.t) {
      case 'snapshot': Object.assign(S, m); renderAll(); break;
      case 'status': S.status = m.status; S.statusAt = m.at; S.hvAt = Date.now(); renderStatus(); break;
      case 'device': S.device = m.device; renderStatus(); renderDevice(); renderFw(); break;
      case 'job': {
        const i = S.jobs.findIndex((j) => j.id === m.job.id);
        if (i >= 0) S.jobs[i] = m.job; else S.jobs.unshift(m.job);
        renderJobs(); renderFw();
        if (m.job.type === 'slice' && m.job.status === 'done' && m.job.resultFileId) {
          setTimeout(() => { const nf = S.files.find((x) => x.id === m.job.resultFileId); if (nf) openPrintDialog({ serverFile: nf }); }, 300);
        }
        if (m.job.status === 'done' && m.job.phase) toast('' + m.job.title + ' — ' + m.job.phase);
        if (m.job.status === 'error') toast(m.job.title + ': ' + m.job.err, 5000);
        break;
      }
      case 'log': S.log.push(m.line); if (S.log.length > 200) S.log.shift(); renderLog(); break;
      case 'files': S.printerFiles[m.path] = { items: m.items, at: m.at }; renderSd(); break;
      case 'pmeta': S.pmeta = S.pmeta || {}; if (m.meta) S.pmeta[m.path] = m.meta; else delete S.pmeta[m.path]; renderSd(); renderQueue(); break;
      case 'files_server': S.files = m.files; renderServerFiles(); break;
      case 'settings': S.settings = m.settings; renderDevice(); renderSettings(); if (m.settings.harvest) renderHarvest({ cfg: m.settings.harvest }); break;
      case 'queue': S.queue = m.queue; renderQueue(); break;
      case 'history_changed': if (!$('#tab-history').classList.contains('hidden')) loadHistory(); break;
      case 'camera': S.snapshot = m.snapshot; renderCam(); break;
      case 'ai': S.ai = m.ai; renderAi(); break;
    }
  };
  ws.onclose = () => { wsTimer = setTimeout(connectWs, 3000); };
}

// ------------------------------------------------------------ tabs
document.querySelectorAll('nav button').forEach((b) => (b.onclick = () => {
  document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== 'tab-' + b.dataset.tab));
  if (b.dataset.tab === 'sd' && SD_DIRS.some((d) => !S.printerFiles[d])) loadSd();
  if (b.dataset.tab === 'history') loadHistory();
  if (b.dataset.tab === 'log') loadShares();
}));

// ------------------------------------------------------------ status
const STATES = { RUNNING: ['ĐANG IN', '#22c55e'], PAUSE: ['TẠM DỪNG', '#eab308'], FINISH: ['HOÀN TẤT', '#38bdf8'], FAILED: ['LỖI', '#ef4444'],
  PREPARE: ['CHUẨN BỊ', '#f97316'], SLICING: ['ĐANG SLICE', '#f97316'], IDLE: ['SẴN SÀNG', '#38bdf8'] };
const SPEEDS = { 1: 'Im lặng', 2: 'Tiêu chuẩn', 3: 'Thể thao', 4: 'Tốc độ cao' };

function trays() {
  const p = S.status || {};
  const out = [];
  (p.ams || []).forEach((a, ai) => (a.tr || []).forEach((t, ti) => out.push({ ...t, idx: ai * 4 + ti, label: `A${ai + 1}-${ti + 1}` })));
  return out;
}

function renderStatus() {
  const p = S.status || {};
  const devOn = !!S.device.online;
  $('#dotDev').classList.toggle('on', devOn);
  $('#dotPr').classList.toggle('on', devOn && (!!p.online || !!p.paused));
  let [txt, col] = STATES[p.state] || [p.state || '—', '#8a94a6'];
  if (!devOn) [txt, col] = ['ESP32 OFFLINE', '#ef4444'];
  else if (!S.status) [txt, col] = ['ĐANG TẢI…', '#8a94a6'];
  else if (p.paused) [txt, col] = ['ĐANG CHÉP FILE', '#38bdf8'];
  else if (!p.online) [txt, col] = ['MÁY IN MẤT KẾT NỐI', '#ef4444'];
  const hvLabel = { finishing: ['ĐANG KẾT THÚC IN', '#38bdf8'], cooling: ['CHỜ NGUỘI ĐỂ GẠT', '#22c55e'], sweeping: ['ĐANG GẠT SẢN PHẨM', '#22c55e'] }[p.hv && p.hv.phase];
  if (devOn && p.online && hvLabel) [txt, col] = hvLabel;
  const chip = $('#stateChip'); chip.textContent = txt; chip.style.color = col;
  renderHvLive();
  $('#task').textContent = p.task || '(chưa có lệnh in)';
  const pct = p.pct || 0;
  $('#pct').textContent = pct + '%';
  $('#ringArc').style.strokeDashoffset = 326.7 * (1 - pct / 100);
  $('#ringArc').style.stroke = p.state === 'PAUSE' ? '#eab308' : p.state === 'FAILED' ? '#ef4444' : '#22c55e';
  $('#remain').textContent = fmtMin(p.remain);
  const running = p.state === 'RUNNING' || p.state === 'PAUSE' || p.state === 'PREPARE';
  $('#eta').textContent = running && p.remain > 0 ? new Date(Date.now() + p.remain * 60e3).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : '—';
  $('#layer').textContent = p.layers ? `${p.layer} / ${p.layers}` : '—';
  $('#tNoz').textContent = p.noz !== undefined ? `${Math.round(p.noz)}° / ${p.nozT}°` : '—';
  $('#tBed').textContent = p.bed !== undefined ? `${Math.round(p.bed)}° / ${p.bedT}°` : '—';
  $('#tCham').textContent = p.cham !== undefined ? `${p.cham}°` : '—';
  const hb = $('#hmsBox');
  const probs = p.problems || [];
  if (probs.length || p.hms > 0 || p.err) {
    hb.classList.remove('hidden');
    hb.className = 'warn';
    hb.innerHTML = probs.length ? probs.map((x) => `<div class="prob">${ic('warn')} <b>${esc(x.module)}</b>${x.vi ? ' — gợi ý: ' + esc(x.vi) : ''}<i>${esc(x.en || 'Không có mô tả')}</i><code>${esc(x.code)}</code></div>`).join('')
      : `${ic('warn')} Máy in có ${p.hms || 0} cảnh báo HMS — xem trên màn hình máy in.`;
  } else hb.classList.add('hidden');
  // tray list for "load filament"
  const sel = $('#loadTray');
  if (sel && document.activeElement !== sel) {
    const opts = trays().filter((t) => t.p).map((t) => `<option value="${t.idx}">${t.label} ${esc(t.t)}</option>`).join('');
    if (sel.dataset.v !== opts) { sel.innerHTML = opts || '<option value="">(không có khay)</option>'; sel.dataset.v = opts; }
  }
  $('#btnPause').disabled = p.state !== 'RUNNING';
  $('#btnResume').disabled = p.state !== 'PAUSE';
  $('#btnStop').disabled = !running;
  $('#btnLight').innerHTML = ic('bulb') + (p.light ? ' Đèn: bật' : ' Đèn: tắt');
  if (document.activeElement !== $('#speed') && p.spd) $('#speed').value = p.spd;
  $('#fans').textContent = p.fan ? `Quạt làm mát ${p.fan[0]}% · phụ ${p.fan[1]}% · buồng ${p.fan[2]}% · WiFi máy in ${p.wifi} dBm` : '';
  const ams = $('#ams');
  const ts = trays();
  ams.innerHTML = ts.length ? ts.map((t) => `<div class="tray ${p.trayNow === t.idx ? 'now' : ''}"><div class="sw" style="background:${t.p ? '#' + t.c.slice(0, 6) : 'transparent'}"></div>${t.p ? esc(t.t) : '—'}<br><span class="muted">${t.label}${t.r >= 0 ? ' · ' + t.r + '%' : ''}</span></div>`).join('')
    : '<span class="muted small">Không có AMS</span>';
  const a0 = (p.ams || [])[0];
  $('#amsInfo').textContent = a0 ? `Độ ẩm ${a0.h} · ${a0.tp}°C` : '';
}

const taskName = () => (S.status && S.status.task) || 'lệnh in hiện tại';
$('#btnPause').onclick = act(async () => {
  if (!confirm(`Tạm dừng "${taskName()}"?\n\nĐầu phun sẽ dừng lại trên vật in. Bấm "Tiếp tục" để in tiếp.`)) return;
  await api('/api/printer/cmd', { method: 'POST', body: { action: 'pause', confirm: true } });
  toast('Đã gửi lệnh tạm dừng');
});
$('#btnResume').onclick = act(() => api('/api/printer/cmd', { method: 'POST', body: { action: 'resume' } }));
$('#btnStop').onclick = act(async () => {
  if (!confirm(`DỪNG HẲN "${taskName()}"?`)) return;
  if (!confirm('Xác nhận lần nữa: lệnh in sẽ bị huỷ và KHÔNG THỂ in tiếp được.\n\nVẫn dừng?')) return;
  await api('/api/printer/cmd', { method: 'POST', body: { action: 'stop', confirm: true } });
  toast('Đã gửi lệnh dừng');
});
$('#btnLight').onclick = act(() => api('/api/printer/cmd', { method: 'POST', body: { action: 'light', on: !(S.status || {}).light } }));
$('#speed').onchange = act(() => api('/api/printer/cmd', { method: 'POST', body: { action: 'speed', level: +$('#speed').value } }));

// ------------------------------------------------------------ upload
$('#fileInput').onchange = () => {
  const f = $('#fileInput').files[0];
  if (!f) return;
  const box = $('#upProg'), bar = box.firstElementChild, lab = box.lastElementChild;
  box.classList.remove('hidden');
  const xhr = new XMLHttpRequest();
  xhr.open('PUT', '/api/files?name=' + encodeURIComponent(f.name));
  xhr.upload.onprogress = (e) => { const p = e.loaded / e.total * 100; bar.style.width = p + '%'; lab.textContent = `Tải lên server ${p.toFixed(0)}% (${mb(e.loaded)} / ${mb(e.total)})`; };
  xhr.onload = () => {
    box.classList.add('hidden'); $('#fileInput').value = '';
    let j = {}; try { j = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status !== 200) return toast((j.error || 'Tải lên lỗi'), 5000);
    S.files = [j, ...S.files.filter((x) => x.id !== j.id)];
    renderServerFiles();
    openPrintDialog({ serverFile: j });
  };
  xhr.onerror = () => { box.classList.add('hidden'); toast('Mất kết nối khi tải lên', 5000); };
  xhr.send(f);
};

function renderServerFiles() {
  $('#serverFiles').innerHTML = S.files.length ? S.files.map((f) => `
    <div class="it">${f.thumbs && f.thumbs.length ? `<img src="/api/files/${f.id}/thumb/${f.thumbs[0]}">` : '<img>'}
      <div class="nm">${esc(f.name)}<small>${mb(f.size)} · ${f.kind === 'model' ? 'mô hình, cần slice' : (f.plates.filter((p) => p.sliced).length ? f.plates.filter((p) => p.sliced).length + ' plate đã slice' : 'chưa slice')}</small></div>
      <button class="btn small" data-print="${f.id}">In…</button><button class="btn small" data-del="${f.id}">${ic('close')}</button></div>`).join('')
    : '<p class="muted small">Chưa có file.</p>';
  $('#serverFiles').querySelectorAll('[data-print]').forEach((b) => (b.onclick = () => openPrintDialog({ serverFile: S.files.find((x) => x.id === b.dataset.print) })));
  $('#serverFiles').querySelectorAll('[data-del]').forEach((b) => (b.onclick = act(async () => {
    if (!confirm('Xoá file khỏi server?')) return;
    await api('/api/files/' + b.dataset.del, { method: 'DELETE' });
  })));
}

function renderJobs() {
  const active = S.jobs.filter((j) => j.type === 'upload' || j.type === 'ota' || j.type === 'slice').slice(0, 5);
  $('#jobsBox').innerHTML = active.length ? `<div class="card"><b>Tiến trình</b><div class="list">${active.map((j) => {
    const pr = j.progress && j.progress.size ? j.progress.done / j.progress.size * 100 : 0;
    const st = { queued: 'Chờ', running: 'Đang chạy', done: 'Xong', error: 'Lỗi' }[j.status];
    return `<div class="it job"><div class="nm">${esc(j.title)}<small><span class="st ${j.status}">${st}</span> ${esc(j.phase || '')} ${j.err ? '· ' + esc(j.err) : ''}</small>
      ${j.status === 'running' && j.progress && j.progress.size ? `<div class="prog"><div style="width:${pr}%"></div><span>${pr.toFixed(0)}% · ${mb(j.progress.done)} / ${mb(j.progress.size)}${j.progress.speed ? ' · ' + Math.round(j.progress.speed / 1024) + ' KB/s' : ''}</span></div>` : ''}</div>
      ${j.status === 'running' ? `<button class="btn small" data-cancel="${j.id}">Huỷ</button>` : ''}</div>`;
  }).join('')}</div></div>` : '';
  $('#jobsBox').querySelectorAll('[data-cancel]').forEach((b) => (b.onclick = act(() => api(`/api/jobs/${b.dataset.cancel}/cancel`, { method: 'POST' }))));
}

// ------------------------------------------------------------ print dialog
function autoMapping(filaments) {
  const ts = trays().filter((t) => t.p);
  const dist = (a, b) => {
    const h = (s) => [0, 2, 4].map((i) => parseInt((s || '000000').replace('#', '').slice(i, i + 2), 16) || 0);
    const x = h(a), y = h(b);
    return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  };
  return filaments.map((f) => {
    const same = ts.filter((t) => t.t.toUpperCase() === (f.type || '').toUpperCase());
    const pool = same.length ? same : ts;
    if (!pool.length) return -1;
    return pool.sort((a, b) => dist(a.c, f.color) - dist(b.c, f.color))[0].idx;
  });
}


// ------------------------------------------------------------ slicing on the server
const FIL_DEFAULT = { PLA: 'Bambu PLA Basic', PETG: 'Bambu PETG HF', ABS: 'Bambu ABS', ASA: 'Bambu ASA', TPU: 'Bambu TPU', PC: 'Bambu PC' };
async function openSliceDialog(f) {
  const nz = String((S.status && S.status.nd) || '0.4');
  $('#dlgTitle').textContent = 'Slice trên server';
  $('#dlgBody').innerHTML = `<p class="small" style="word-break:break-word">${esc(f.name)} · ${mb(f.size)}</p><p class="muted small">Đang tải danh sách profile…</p>`;
  $('#dlg').classList.remove('hidden');
  const pr = await api('/api/slicer/profiles?nozzle=' + nz);
  const t = (trays().find((x) => x.p && x.idx === (S.status || {}).trayNow) || trays().find((x) => x.p) || {}).t || 'PLA';
  const want = FIL_DEFAULT[String(t).toUpperCase().split(/[-\s]/)[0]] || 'Bambu PLA Basic';
  const filDef = pr.filaments.find((x) => x.startsWith(want + ' @')) || pr.filaments[0];
  const procDef = pr.processes.find((x) => x.startsWith('0.20mm Standard')) || pr.processes[0];
  const opt = (list, sel) => list.map((x) => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('');
  $('#dlgBody').innerHTML = `
    ${f.thumbs && f.thumbs.length ? `<div class="plates"><div class="plate sel"><img src="/api/files/${f.id}/thumb/${f.thumbs[0]}"><div>Xem trước</div></div></div>` : ''}
    <p class="small" style="word-break:break-word">${esc(f.name)} · ${mb(f.size)}</p>
    <label class="small">Đầu phun</label><input value="${esc(nz)} mm (theo máy in)" disabled>
    <label class="small">Chất lượng</label><select id="slProc" class="sel" style="width:100%">${opt(pr.processes, procDef)}</select>
    <label class="small">Loại nhựa</label><select id="slFil" class="sel" style="width:100%">${opt(pr.filaments, filDef)}</select>
    <div class="opt"><span>Tạo support (dạng cây)</span><input type="checkbox" id="slSup"></div>
    ${/\.3mf$/i.test(f.name) ? '<div class="opt"><span>Giữ cài đặt có sẵn trong file 3mf</span><input type="checkbox" id="slProj"></div>' : ''}
    ${aiAdviceSlot('Gợi ý chất lượng & support')}
    <p class="muted small">Mô hình được tự xoay và xếp lên bàn. Slice xong, file mới sẽ mở ra để in hoặc thêm vào hàng đợi.</p>
    <div class="row gap"><button class="btn primary" id="slGo" style="flex:1">${ic('layers')} Slice</button></div>`;
  wireAiAdvice(() => ({ fileId: f.id, plate: 1, nozzle: nz, material: $('#slFil').value }), (adv) => {
    // pick the recommended process profile and supports in the form
    if (adv.slice.process && pr.processes.includes(adv.slice.process)) $('#slProc').value = adv.slice.process;
    $('#slSup').checked = !!adv.slice.support;
  });
  $('#slGo').onclick = act(async () => {
    await api(`/api/files/${f.id}/slice`, { method: 'POST', body: { nozzle: nz, process: $('#slProc').value, filament: $('#slFil').value,
      support: $('#slSup').checked, project: !!($('#slProj') && $('#slProj').checked) } });
    S.waitSliceOf = f.id;
    closeDlg(); toast('Đang slice trên server…', 4000); document.querySelector('nav [data-tab=print]').click();
  });
}
function openPrintDialog({ serverFile, sdPath }) {
  if (serverFile && (serverFile.kind === 'model' || (serverFile.plates.length && !serverFile.plates.some((p) => p.sliced)))) return openSliceDialog(serverFile).catch((e) => toast(e.message, 5000));
  // for files on the printer, reuse metadata of a server copy with the same name if we have one
  const name = serverFile ? serverFile.name : sdPath.split('/').pop();
  const pm = sdPath && S.pmeta && S.pmeta[sdPath];
  const meta = serverFile || (pm ? { ...pm, printer: true } : null) || S.files.find((f) => f.name === name);
  const thumbUrl = (p) => (meta.printer ? pThumb(sdPath, p) : `/api/files/${meta.id}/thumb/${p}`);
  const plates = meta ? meta.plates.filter((p) => p.sliced) : [];
  const allPlates = meta ? meta.plates : [];
  let plate = plates.length ? plates[0].index : 1;
  const st = S.settings || {};
  const ts = trays().filter((t) => t.p);
  $('#dlgTitle').textContent = serverFile ? 'Chép vào máy in & in' : 'In file trên thẻ nhớ';

  const render = () => {
    const pl = allPlates.find((p) => p.index === plate) || { filaments: [] };
    const fil = pl.filaments || [];
    const map = autoMapping(fil);
    const trayOpts = (sel) => ts.map((t) => `<option value="${t.idx}" ${t.idx === sel ? 'selected' : ''}>${t.label} ${esc(t.t)}</option>`).join('');
    $('#dlgBody').innerHTML = `
      <p class="small" style="word-break:break-word">${esc(name)}${meta && meta.size ? ' · ' + mb(meta.size) : ''}</p>
      ${sdPath && !meta ? '<p class="small muted">Đang đọc thông tin plate từ máy in…</p>' : ''}
      ${meta && meta.parseError ? `<div class="warn">Không đọc được nội dung 3mf: ${esc(meta.parseError)}</div>` : ''}
      ${meta && !plates.length ? '<div class="warn">File này chưa được slice (không có G-code) nên máy in sẽ không in được. Hãy slice trong Bambu Studio rồi "Export plate sliced file".</div>' : ''}
      ${allPlates.length ? `<div class="plates">${allPlates.map((p) => `<div class="plate ${p.index === plate ? 'sel' : ''} ${p.sliced ? '' : 'dis'}" data-plate="${p.index}">
          ${meta.thumbs.includes(p.index) ? `<img src="${thumbUrl(p.index)}">` : ''}<div>Plate ${p.index}</div>
          <div class="muted">${p.prediction ? fmtSec(p.prediction) : ''}${p.weight ? ' · ' + p.weight.toFixed(0) + 'g' : ''}</div></div>`).join('')}</div>`
        : `<label class="small">Plate số</label><input id="plateNum" type="number" min="1" value="${plate}">`}
      <div class="opt"><span>Dùng AMS</span><input type="checkbox" id="oAms" ${ts.length ? 'checked' : ''} ${ts.length ? '' : 'disabled'}></div>
      <div id="mapBox">${fil.length ? fil.map((f, i) => `<div class="fil"><span class="sw" style="background:${esc(f.color)}"></span><span class="small">${esc(f.type)} ${f.used_g ? f.used_g.toFixed(1) + 'g' : ''}</span>
          <select class="sel" data-fid="${f.id}">${trayOpts(map[i])}</select></div>`).join('')
        : (ts.length ? `<label class="small">Khay AMS cho từng màu (theo thứ tự filament trong file)</label><input id="mapText" value="${ts[0].idx}" placeholder="vd: 0,1">` : '')}</div>
      <div class="opt"><span>Cân bằng bàn (bed leveling)</span><input type="checkbox" id="oLevel" ${st.defaultBedLeveling ? 'checked' : ''}></div>
      <div class="opt"><span>Timelapse</span><input type="checkbox" id="oTl" ${st.defaultTimelapse ? 'checked' : ''}></div>
      <div class="opt"><span>Hiệu chỉnh lưu lượng (flow)</span><input type="checkbox" id="oFlow" ${st.defaultFlowCali ? 'checked' : ''}></div>
      <div class="opt"><span>Hiệu chỉnh rung (vibration)</span><input type="checkbox" id="oVib" ${st.defaultVibrationCali ? 'checked' : ''}></div>
      <div class="opt"><span>${ic('sweep')} Tự gạt vật khi in xong</span><input type="checkbox" id="oHv" ${hvReady() ? '' : 'disabled'}></div>
      <p class="small muted" style="margin:2px 0 0">${hvReady() ? 'Chờ bàn nguội rồi đẩy vật sang khe trái.' + (serverFile ? '' : ' File trong USB sẽ được tải về, chèn quy trình gạt và chép lại thành bản sao _harvest.')
        : 'Chưa dùng được: xác nhận checklist và chạy thử trong Nhật ký → Gạt vật.'}</p>
      ${aiAdviceSlot()}
      <div class="row gap" style="margin-top:14px">
        ${serverFile ? `<button class="btn" id="dCopy">Chỉ chép vào máy in</button><button class="btn" id="dQueue">${ic('plus')} Hàng đợi</button><button class="btn primary" id="dPrint">Chép & in ngay</button>`
          : `<button class="btn" id="dQueue">${ic('plus')} Hàng đợi</button><button class="btn primary" id="dPrint">In ngay</button>`}
      </div>`;
    $('#dlgBody').querySelectorAll('[data-plate]').forEach((el) => (el.onclick = () => {
      const p = allPlates.find((x) => x.index === +el.dataset.plate);
      if (p && p.sliced) { plate = p.index; render(); }
    }));
    const options = () => {
      let mapping = [];
      const sels = [...$('#dlgBody').querySelectorAll('select[data-fid]')];
      if (sels.length) {
        const maxId = Math.max(...sels.map((s) => +s.dataset.fid));
        mapping = Array(maxId).fill(-1);
        sels.forEach((s) => (mapping[+s.dataset.fid - 1] = +s.value));
      } else if ($('#mapText')) mapping = $('#mapText').value.split(',').map((x) => parseInt(x.trim(), 10)).filter((x) => !isNaN(x));
      return { useAms: $('#oAms').checked, amsMapping: mapping, bedLeveling: $('#oLevel').checked, timelapse: $('#oTl').checked,
        flowCali: $('#oFlow').checked, vibrationCali: $('#oVib').checked, harvest: !!($('#oHv') && $('#oHv').checked) };
    };
    const plateNo = () => ($('#plateNum') ? +$('#plateNum').value || 1 : plate);
    wireAiAdvice(() => (serverFile ? { fileId: serverFile.id, plate: plateNo() } : { path: sdPath, plate: plateNo() }));
    if ($('#dQueue')) $('#dQueue').onclick = act(async () => {
      const body = serverFile ? { fileId: serverFile.id } : { source: 'printer', path: sdPath };
      S.queue = await api('/api/queue', { method: 'POST', body: { ...body, plate: plateNo(), options: options() } });
      closeDlg(); renderQueue(); toast('Đã thêm vào hàng đợi'); document.querySelector('nav [data-tab=print]').click();
    });
    if ($('#dCopy')) $('#dCopy').onclick = act(async () => {
      await api(`/api/files/${serverFile.id}/send`, { method: 'POST', body: { print: false } });
      closeDlg(); toast('Đang chép vào máy in…'); document.querySelector('nav [data-tab=print]').click();
    });
    $('#dPrint').onclick = act(async () => {
      if (serverFile) {
        await api(`/api/files/${serverFile.id}/send`, { method: 'POST', body: { print: true, plate: plateNo(), options: options() } });
        closeDlg(); toast('Đang chép vào máy in, sẽ tự in khi xong…', 4000); document.querySelector('nav [data-tab=print]').click();
      } else {
        const o = options();
        await api('/api/printer/print', { method: 'POST', body: { path: sdPath, plate: plateNo(), options: o } });
        closeDlg(); toast(o.harvest ? 'Đang tải file từ USB để chèn quy trình gạt, sẽ tự in khi xong…' : 'Đã gửi lệnh in', 5000);
        document.querySelector(`nav [data-tab=${o.harvest ? 'print' : 'status'}]`).click();
      }
    });
  };
  render();
  $('#dlg').classList.remove('hidden');
  // no metadata yet for a printer file: ask the server to fetch it first, then re-open
  if (sdPath && !meta) api('/api/printer/meta?path=' + encodeURIComponent(sdPath)).then((r) => {
    if (r && r.plates) { S.pmeta = S.pmeta || {}; S.pmeta[sdPath] = r; if (!$('#dlg').classList.contains('hidden')) openPrintDialog({ sdPath }); }
  }).catch(() => {});
}
const pThumb = (path, plate) => `/api/printer/thumb?path=${encodeURIComponent(path)}&plate=${plate}&v=${(S.pmeta && S.pmeta[path] && S.pmeta[path].v) || ''}`;
function closeDlg() { $('#dlg').classList.add('hidden'); }
$('#dlgClose').onclick = closeDlg;
$('#dlg').onclick = (e) => { if (e.target.id === 'dlg') closeDlg(); };

// ------------------------------------------------------------ printer storage
// Print files only: the USB root plus the printer's /cache folder (newest first).
// Folders (export logs, ipcam, timelapse, System Volume Information) and other files are hidden.
const SD_DIRS = ['/', '/cache'];
const PRINT_RE = /\.(3mf|gcode)$/i;
const loadSd = act(async () => {
  $('#sdInfo').textContent = 'Đang đọc USB máy in qua ESP32…';
  for (const path of SD_DIRS) await api('/api/printer/ls', { method: 'POST', body: { path } });
});
$('#btnLs').onclick = loadSd;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function ftpDate(m) { // "Nov 26 16:07" (this year) or "Nov 26 2025"
  const p = String(m || '').trim().split(/\s+/); if (p.length < 3) return 0;
  const now = new Date(), mon = Math.max(0, MON.indexOf(p[0])), day = +p[1] || 1;
  if (p[2].includes(':')) {
    const [h, mi] = p[2].split(':').map(Number);
    let t = new Date(now.getFullYear(), mon, day, h, mi).getTime();
    if (t > now.getTime() + 86400e3) t = new Date(now.getFullYear() - 1, mon, day, h, mi).getTime();
    return t;
  }
  return new Date(+p[2] || 1970, mon, day).getTime();
}

function renderSd() {
  const loaded = SD_DIRS.filter((d) => S.printerFiles[d]);
  if (!loaded.length) { $('#sdList').innerHTML = ''; return; }
  const items = loaded.flatMap((d) => S.printerFiles[d].items.filter((x) => !x.d && PRINT_RE.test(x.n))
    .map((x) => ({ ...x, dir: d, path: (d === '/' ? '/' : d + '/') + x.n })))
    .sort((a, b) => ftpDate(b.m) - ftpDate(a.m));
  const total = items.reduce((s, x) => s + x.s, 0);
  const at = Math.max(...loaded.map((d) => S.printerFiles[d].at));
  $('#sdInfo').textContent = `${items.length} file in · ${mb(total)} · cập nhật ${new Date(at).toLocaleTimeString('vi-VN')}`;
  $('#sdList').innerHTML = items.map((x, i) => {
    const pm = S.pmeta && S.pmeta[x.path];
    const pl = pm && pm.plates && pm.plates[0];
    const extra = pl ? [pl.prediction > 0 ? Math.round(pl.prediction / 60) + ' phút' : '', pl.weight > 0 ? Math.round(pl.weight) + 'g' : ''].filter(Boolean) : [];
    return `<div class="it">${pm && pm.thumbs.length ? `<img src="${pThumb(x.path, pm.thumbs[0])}">` : '<img>'}
      <div class="nm">${esc(x.n.replace(/(\.gcode)?\.3mf$/i, ''))}<small>${[mb(x.s), ...extra, esc(x.m), x.dir !== '/' ? 'cache' : ''].filter(Boolean).join(' · ')}</small></div>
      ${/\.3mf$/i.test(x.n) ? `<button class="btn small" data-i="${i}" data-a="print">In</button>` : ''}
      <button class="btn small" data-i="${i}" data-a="rm">${ic('close')}</button></div>`;
  }).join('') || '<p class="muted small">Không có file in trên USB</p>';
  $('#sdList').querySelectorAll('button').forEach((b) => (b.onclick = act(async () => {
    const x = items[+b.dataset.i];
    if (b.dataset.a === 'print') openPrintDialog({ sdPath: x.path });
    else if (confirm('Xoá "' + x.n + '" khỏi USB máy in?')) { await api('/api/printer/rm', { method: 'POST', body: { path: x.path } }); toast('Đã xoá'); }
  })));
}

// ------------------------------------------------------------ device / log / settings
function renderDevice() {
  const d = S.device || {}, h = d.hello || {}, p = S.status || {};
  $('#devInfo').innerHTML = `ESP32: <b>${d.online ? 'online' : 'offline'}</b>${d.online ? ` từ ${new Date(d.connectedAt).toLocaleString('vi-VN')}` : ''}<br>
    Firmware ${esc(h.fw || '?')} · IP LAN ${esc(h.ip || '?')} · RAM trống ${p.heap ? Math.round(p.heap / 1024) + ' KB' : '?'} · WiFi ${p.rssi ?? '?'} dBm<br>
    Máy in ${esc(h.sn || '')} @ ${esc(h.pip || '')} · thẻ nhớ ${p.sd ? 'có' : 'không'} · đầu phun ${p.nd || '?'} mm`;
  if (S.settings.urlMode) $('#urlMode').value = S.settings.urlMode;
}
function renderLog() {
  $('#log').innerHTML = S.log.slice().reverse().map((l) => `<div class="${l.level}">${new Date(l.at).toLocaleTimeString('vi-VN')} ${esc(l.text)}</div>`).join('');
}
$('#urlMode').onchange = act(() => api('/api/settings', { method: 'POST', body: { urlMode: $('#urlMode').value } }));
$('#btnRefresh').onclick = act(() => api('/api/printer/cmd', { method: 'POST', body: { action: 'refresh' } }));
$('#btnReboot').onclick = act(async () => { if (confirm('Khởi động lại ESP32?')) await api('/api/device/reboot', { method: 'POST' }); });
$('#btnRaw').onclick = act(async () => { await api('/api/printer/raw', { method: 'POST', body: { payload: JSON.parse($('#raw').value) } }); toast('Đã gửi'); });
$('#btnGcode').onclick = act(async () => { await api('/api/printer/cmd', { method: 'POST', body: { action: 'gcode', line: $('#gcodeLine').value } }); toast('Đã gửi'); });
$('#btnLogout').onclick = act(async () => { await api('/api/logout'); location.reload(); });

// ------------------------------------------------------------ camera
function renderCam() {
  const s = S.snapshot;
  if (!s) return;
  $('#camImg').src = '/api/snapshot.jpg?t=' + s.at;
  $('#camMsg').textContent = '';
  const age = Math.round((Date.now() - s.at) / 1000);
  $('#camTime').textContent = new Date(s.at).toLocaleTimeString('vi-VN') + (age > 120 ? ` (${Math.round(age / 60)} phút trước)` : '');
}
let snapBusy = false;
async function snap(quiet) {
  if (snapBusy) return;
  snapBusy = true;
  $('.camBox').classList.add('busy'); $('#btnSnap').disabled = true;
  try { S.snapshot = await api('/api/snapshot', { method: 'POST' }); renderCam(); }
  catch (e) { if (!quiet) toast(e.message, 4500); }
  finally { snapBusy = false; $('.camBox').classList.remove('busy'); $('#btnSnap').disabled = false; }
}
$('#btnSnap').onclick = () => snap(false);
$('#camImg').onclick = () => window.open($('#camImg').src, '_blank');
setInterval(() => {
  if ($('#camAuto').checked && !document.hidden && !$('#tab-status').classList.contains('hidden') && S.device.online) snap(true);
}, 30000);

// ------------------------------------------------------------ advanced controls
const cmd = (body) => api('/api/printer/cmd', { method: 'POST', body });
document.querySelectorAll('[data-pre]').forEach((b) => (b.onclick = act(async () => {
  const [bed, nozzle] = b.dataset.pre.split(',').map(Number);
  await cmd({ action: 'preheat', bed, nozzle }); toast(`Đang làm nóng bàn ${bed}°`);
})));
$('#btnCool').onclick = act(async () => { await cmd({ action: 'cooldown' }); toast('Đã tắt nhiệt'); });
$('#btnHome').onclick = act(async () => { if (confirm('Đưa đầu in về gốc (G28)?')) { await cmd({ action: 'home' }); toast('Đang về gốc'); } });
$('#btnLoad').onclick = act(async () => {
  const t = $('#loadTray').value;
  if (t === '') return toast('Không có khay AMS nào có nhựa');
  if (!confirm(`Nạp nhựa từ khay ${$('#loadTray').selectedOptions[0].textContent}?`)) return;
  await cmd({ action: 'load', tray: +t, confirm: true }); toast('Đã gửi lệnh nạp nhựa');
});
$('#btnUnload').onclick = act(async () => { if (confirm('Rút nhựa khỏi đầu in?')) { await cmd({ action: 'unload', confirm: true }); toast('Đã gửi lệnh rút nhựa'); } });
$('#btnDry').onclick = act(async () => {
  if (!confirm(`Sấy AMS ${$('#dryTemp').value}°C trong ${$('#dryHours').value} giờ? (thử nghiệm)`)) return;
  await cmd({ action: 'dry_start', ams: 0, temp: +$('#dryTemp').value, hours: +$('#dryHours').value }); toast('Đã gửi lệnh sấy — xem phản hồi ở tab Nhật ký', 4500);
});
$('#btnDryStop').onclick = act(async () => { await cmd({ action: 'dry_stop', ams: 0 }); toast('Đã gửi lệnh dừng sấy'); });

// ------------------------------------------------------------ history
const fmtVnd = (n) => (n || 0).toLocaleString('vi-VN') + ' đ';
async function loadHistory() {
  const h = await api('/api/history').catch(() => null);
  if (!h) return;
  const card = (title, s) => `<div class="card stat2"><span class="muted small">${title}</span><div class="big">${s.prints} lần in</div>
    <div class="sub">${ic('check')} ${s.ok} thành công · ${s.failed} lỗi (${s.successRate}%)<br>${ic('clock')} ${s.hours} giờ · ${ic('spool')} ${s.grams} g<br>${ic('coins')} ${fmtVnd(s.cost)}</div></div>`;
  $('#statCards').innerHTML = card('Tháng này', h.stats.month) + card('Tổng cộng', h.stats.all);
  // single-series bar chart: prints per month (+ tooltip and table view)
  const max = Math.max(1, ...h.stats.months.map((m) => m.prints));
  if (!h.stats.months.some((m) => m.prints)) $('#chart').innerHTML = '<p class="muted small" style="align-self:center;margin:auto">Chưa có lần in nào hoàn tất trong 6 tháng qua.</p>';
  else $('#chart').innerHTML = h.stats.months.map((m) => `<div class="col" tabindex="0">
      <span class="tip">${m.label}: ${m.prints} lần in<br>${m.ok} thành công · ${m.hours} giờ · ${m.grams} g</span>
      ${m.prints ? `<span class="val">${m.prints}</span>` : ''}<div class="bar" style="height:${(m.prints / max) * 100}%"></div><span class="lab">${m.label}</span></div>`).join('');
  $('#chartTable').innerHTML = `<table><tr><th>Tháng</th><th>Lần in</th><th>Thành công</th><th>Giờ</th><th>Gram</th><th>Chi phí</th></tr>${h.stats.months.map((m) =>
    `<tr><td>${m.label}</td><td>${m.prints}</td><td>${m.ok}</td><td>${m.hours}</td><td>${m.grams}</td><td>${fmtVnd(m.cost)}</td></tr>`).join('')}</table>`;
  const cur = h.stats.current;
  $('#histList').innerHTML = (cur ? `<div class="it">${cur.hasThumb ? `<img src="/api/files/${cur.fileId}/thumb/${cur.plate}">` : '<img>'}<div class="nm">${esc(cur.task)}<small><span class="res" style="color:#38bdf8">Đang in</span> · bắt đầu ${new Date(cur.startAt).toLocaleString('vi-VN')}</small></div></div>` : '') +
    (h.items.map((x) => `<div class="it">${x.hasThumb ? `<img src="/api/files/${x.fileId}/thumb/${x.plate}" onerror="this.removeAttribute('src')">` : '<img>'}
      <div class="nm">${esc(x.task)}<small><span class="res ${x.result}">${x.result === 'ok' ? 'Xong' : 'Lỗi ' + x.pct + '%'}</span> · ${fmtMin(x.minutes)}${x.usedG ? ' · ' + x.usedG + ' g' : ''} · ${new Date(x.endAt).toLocaleString('vi-VN')}</small></div>
      <button class="btn small" data-hdel="${x.id}">${ic('close')}</button></div>`).join('') || (cur ? '' : '<p class="muted small">Chưa có lần in nào được ghi lại. Lịch sử bắt đầu từ lần in tiếp theo.</p>'));
  $('#histList').querySelectorAll('[data-hdel]').forEach((b) => (b.onclick = act(async () => {
    if (confirm('Xoá mục này khỏi lịch sử?')) { await api('/api/history/' + b.dataset.hdel, { method: 'DELETE' }); loadHistory(); }
  })));
}
$('#btnChartTable').onclick = () => { $('#chartTable').classList.toggle('hidden'); $('#btnChartTable').textContent = $('#chartTable').classList.contains('hidden') ? 'Bảng' : 'Ẩn bảng'; };

// ------------------------------------------------------------ queue
function renderQueue() {
  const q = S.queue || { items: [] };
  $('#qPaused').checked = !!q.paused;
  $('#qWait').classList.toggle('hidden', !q.waitingClear || !q.items.length);
  $('#queueList').innerHTML = q.items.length ? q.items.map((x, i) => {
    const f = x.source === 'printer'
      ? (S.pmeta && S.pmeta[x.path] ? { size: 0, thumbs: S.pmeta[x.path].thumbs, printer: true } : { size: 0, thumbs: [], printer: true })
      : S.files.find((y) => y.id === x.fileId);
    const tp = f && f.thumbs.length ? (f.thumbs.includes(x.plate) ? x.plate : f.thumbs[0]) : null;
    return `<div class="it">${tp ? `<img src="${f.printer ? pThumb(x.path, tp) : `/api/files/${f.id}/thumb/${tp}`}">` : '<img>'}
      <div class="nm">${i + 1}. ${esc(x.name)}<small>plate ${x.plate}${f ? (f.printer ? ' · trong máy in' : ' · ' + mb(f.size)) : ' · file đã bị xoá'}${x.harvest ? (x.harvest.pending ? ' · ' + ic('sweep') + ' đang kiểm tra để gạt…' : x.harvest.ok ? ' · ' + ic('sweep') + ' tự gạt được' : ' · ' + ic('hand') + ' dọn tay: ' + esc(x.harvest.reason)) : ''}</small></div>
      ${i ? `<button class="btn small" data-qup="${x.id}">${ic('up')}</button>` : ''}<button class="btn small" data-qdel="${x.id}">${ic('close')}</button></div>`;
  }).join('') : '<p class="muted small">Hàng đợi trống. Thêm file bằng nút "Hàng đợi" khi mở file để in.</p>';
  $('#queueList').querySelectorAll('[data-qdel]').forEach((b) => (b.onclick = act(async () => { S.queue = await api('/api/queue/' + b.dataset.qdel, { method: 'DELETE' }); renderQueue(); })));
  $('#queueList').querySelectorAll('[data-qup]').forEach((b) => (b.onclick = act(async () => { S.queue = await api(`/api/queue/${b.dataset.qup}/up`, { method: 'POST' }); renderQueue(); })));
}
// harvest progress on the status card (phase from the server, counted down locally)
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function renderHvLive() {
  const hv = (S.status || {}).hv;
  const box = $('#hvLive');
  if (!hv || !S.device.online) return box.classList.add('hidden');
  const left = Math.max(0, (hv.left || 0) - (Date.now() - (S.hvAt || Date.now())) / 1000);
  const head = (t) => `<div class="hvt">${ic('sweep')} ${t}</div>`;
  let html = '';
  if (hv.phase === 'finishing') html = head('In xong, máy đang chạy G-code kết thúc') + `Sau đó chờ bàn nguội ${hv.coolMin} phút rồi tự gạt sản phẩm.`;
  else if (hv.phase === 'cooling') {
    const pct = hv.total ? Math.min(100, 100 * (1 - left / hv.total)) : 0;
    html = head('Đang chờ bàn nguội để gạt') + `<div class="hvc">${mmss(left)}</div>Gạt lúc khoảng ${new Date(Date.now() + left * 1000).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}<div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div>`;
  } else if (hv.phase === 'sweeping') html = head('Đang gạt sản phẩm ra phía trước…') + 'Đầu phun đi từ phía sau vật ra mép trước bàn.';
  else if (hv.phase === 'done') html = head('Đã gạt sản phẩm') + 'Kiểm tra camera để chắc bàn đã sạch.';
  else if (hv.phase === 'next') html = head('Đã gạt sản phẩm') + `<div class="hvc">${Math.ceil(left)} giây</div>File kế tiếp <b>${esc(hv.next)}</b> sẽ tự in.`;
  box.innerHTML = html;
  box.classList.toggle('hidden', !html);
}
setInterval(renderHvLive, 1000);

// auto-continue countdown after a harvested print
setInterval(() => {
  const q = S.queue || {};
  const box = $('#qAuto');
  if (q.autoAt && q.autoAt > Date.now() && !q.paused) {
    box.classList.remove('hidden');
    box.innerHTML = `${ic('sweep')} Đã gạt sản phẩm. File kế tiếp tự in sau <b>${Math.ceil((q.autoAt - Date.now()) / 1000)}</b> giây. <button class="btn small" id="qStop">${ic('stop')} Dừng</button>`;
    $('#qStop').onclick = act(async () => { S.queue = await api('/api/queue/pause', { method: 'POST', body: { paused: true } }); renderQueue(); });
  } else box.classList.add('hidden');
}, 1000);

// ---- harvest (part removal) settings
const hvReady = () => { const h = (S.hv && S.hv.cfg) || (S.settings || {}).harvest || {}; return !!(h.ack && h.dryRunOk); };
const HV_FIELDS = [['#hvCool', 'coolMin'], ['#hvZ', 'pushZ'], ['#hvNudge', 'nudge'], ['#hvRounds', 'nudges'], ['#hvPush', 'pushSpeed'],
  ['#hvH', 'maxHeight'], ['#hvLeft', 'leftX'], ['#hvYMin', 'clearYMin'], ['#hvYMax', 'clearYMax'], ['#hvSec', 'autoContinueSec']];
function renderHarvest(r) {
  if (r) S.hv = r;
  const h = (S.hv || {}).cfg;
  if (!h) return;
  for (const [id, k] of HV_FIELDS) if (document.activeElement !== $(id)) $(id).value = h[k];
  document.querySelectorAll('.hvck').forEach((c) => (c.checked = !!h.ack));
  const why = [!h.ack && 'tick đủ 4 ô trong checklist', !h.dryRunOk && 'chạy thử rồi bấm "Đường đi đúng"'].filter(Boolean);
  $('#hvWhy').innerHTML = why.length ? `<span class="muted">Để dùng được: ${why.join(', ')}.</span>` : '<span style="color:#22c55e">Sẵn sàng: bật "Tự gạt vật khi in xong" khi gửi lệnh in.</span>';
  $('#hvState').textContent = hvReady() ? '— sẵn sàng' : h.dryRunOk ? '— chưa xác nhận checklist' : '— chưa chạy thử';
  $('#hvState').style.color = hvReady() ? '#22c55e' : '';
}
const hvPost = (body) => api('/api/harvest', { method: 'POST', body }).then(renderHarvest);
for (const [id, k] of HV_FIELDS) $(id).onchange = act(async () => { await hvPost({ [k]: +$(id).value }); toast('Đã lưu'); });
document.querySelectorAll('.hvck').forEach((c) => (c.onchange = act(async () => {
  await hvPost({ ack: [...document.querySelectorAll('.hvck')].every((x) => x.checked) });
})));
$('#hvDry').onclick = act(async () => {
  if (!confirm('CHẠY THỬ quy trình gạt trên không?\n\n• Bàn in phải TRỐNG (máy sẽ về gốc G28)\n• Máy không được đang in\n• Hãy đứng quan sát, sẵn sàng tắt máy nếu có gì bất thường')) return;
  if (!confirm('Xác nhận lần nữa: bàn in đang trống và bạn đang đứng cạnh máy?')) return;
  await api('/api/harvest/dryrun', { method: 'POST', body: { confirm: true } });
  toast('Đã gửi lệnh chạy thử. Quan sát: đẩy nhẹ từ phải, trái, trước; đẩy sang trái qua mép bàn; rồi đi dọc mép trái.', 7000);
});
$('#hvDryOk').onclick = act(async () => {
  if (!confirm('Đầu in đã đi đúng đường, tới được khe trái và không va chạm gì?')) return;
  renderHarvest(await api('/api/harvest/dryrun-ok', { method: 'POST' }));
  toast('Đã ghi nhận.');
});

$('#qPaused').onchange = act(async () => { S.queue = await api('/api/queue/pause', { method: 'POST', body: { paused: $('#qPaused').checked } }); renderQueue(); });
$('#btnQGo').onclick = act(async () => {
  if (!confirm('Bàn in đã sạch và sẵn sàng cho file tiếp theo?')) return;
  await api('/api/queue/go', { method: 'POST' }); toast('Đang chép & in file kế tiếp…');
});

// ------------------------------------------------------------ settings & shares
function renderSettings() {
  const st = S.settings || {};
  for (const [id, k] of [['#sPrice', 'filamentPrice'], ['#sLight', 'autoLightOffMin'], ['#sHum', 'amsHumidityAlert']])
    if (document.activeElement !== $(id)) $(id).value = st[k] ?? '';
}
for (const [id, k] of [['#sPrice', 'filamentPrice'], ['#sLight', 'autoLightOffMin'], ['#sHum', 'amsHumidityAlert']])
  $(id).onchange = act(async () => { S.settings = await api('/api/settings', { method: 'POST', body: { [k]: +$(id).value || 0 } }); toast('Đã lưu'); });

async function loadShares() {
  const list = await api('/api/shares').catch(() => []);
  $('#shareList').innerHTML = list.map((s) => {
    const url = location.origin + '/s/' + s.token;
    return `<div class="it"><div class="nm">${esc(s.name)}<small>${esc(url)}</small></div>
      <button class="btn small" data-copy="${esc(url)}">Copy</button><button class="btn small" data-sdel="${s.token}">Thu hồi</button></div>`;
  }).join('') || '<p class="muted small">Chưa có link nào.</p>';
  $('#shareList').querySelectorAll('[data-copy]').forEach((b) => (b.onclick = async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); toast('Đã copy link'); } catch { prompt('Copy link:', b.dataset.copy); }
  }));
  $('#shareList').querySelectorAll('[data-sdel]').forEach((b) => (b.onclick = act(async () => {
    if (confirm('Thu hồi link này? Người đang dùng sẽ không xem được nữa.')) { await api('/api/shares/' + b.dataset.sdel, { method: 'DELETE' }); loadShares(); }
  })));
}
$('#btnShare').onclick = act(async () => {
  await api('/api/shares', { method: 'POST', body: { name: $('#shareName').value || 'Chia sẻ' } });
  $('#shareName').value = ''; loadShares(); toast('Đã tạo link');
});

// ------------------------------------------------------------ firmware (OTA)
function renderFw(f) {
  if (f) S.fw = f;
  const st = S.fw && S.fw.stored, cur = (S.device.hello || {}).fw;
  $('#fwCur').textContent = cur ? 'đang chạy ' + cur : '';
  $('#fwInfo').innerHTML = st ? `Trên server: <b>${esc(st.version)}</b> · ${Math.round(st.size / 1024)} KB · build ${esc(st.built)}${cur === st.version ? ' · <span style="color:#22c55e">đã cài</span>' : ''}`
    : 'Chưa có firmware nào trên server.';
  const job = S.jobs.find((j) => j.type === 'ota');
  const running = job && job.status === 'running';
  $('#fwInstall').disabled = !st || running || !S.device.online;
  const box = $('#fwProg');
  if (job && (running || Date.now() - job.updatedAt < 60000)) {
    box.classList.remove('hidden');
    const pr = job.progress && job.progress.size ? job.progress.done / job.progress.size * 100 : 0;
    box.firstElementChild.style.width = pr + '%';
    box.lastElementChild.textContent = job.status === 'error' ? 'Lỗi: ' + job.err : job.status === 'done' ? job.phase : `${pr.toFixed(0)}% · ${job.phase || ''}`;
  } else box.classList.add('hidden');
}
$('#fwFile').onchange = act(async () => {
  const f = $('#fwFile').files[0];
  if (!f) return;
  const r = await fetch('/api/firmware', { method: 'PUT', body: f, credentials: 'same-origin' });
  const j = await r.json();
  $('#fwFile').value = '';
  if (!r.ok) throw new Error(j.error);
  renderFw({ stored: j });
  toast(`Đã tải firmware ${j.version} lên server`);
});
$('#fwInstall').onclick = act(async () => {
  const v = S.fw.stored.version;
  if (!confirm(`Cập nhật ESP32 lên firmware ${v}?\n\nESP32 sẽ khởi động lại. Nếu bản mới không kết nối được server trong 5 phút, nó tự quay về bản cũ.`)) return;
  await api('/api/firmware/install', { method: 'POST' });
});

// ------------------------------------------------------------ telegram
const TG_EVENTS = { start: 'Bắt đầu in', finish: 'In xong', failed: 'In lỗi / bị dừng', pause: 'Tạm dừng (hết nhựa, lỗi…)', resume: 'Tiếp tục in',
  hms: 'Cảnh báo HMS', offline: 'Mất kết nối ESP32 / máy in', upload: 'Chép file vào máy in', ai: 'AI phát hiện in hỏng / đề xuất' };
function renderTg(c) {
  if (!c) return;
  S.tg = c;
  $('#tgState').textContent = c.hasToken ? (c.chatId ? `đã liên kết${c.botName ? ' @' + c.botName : ''}` : 'chưa liên kết chat') : 'chưa cấu hình';
  $('#tgState').style.color = c.hasToken && c.chatId ? '#22c55e' : '';
  $('#tgToken').placeholder = c.hasToken ? `Token hiện tại ${c.tokenHint} (nhập để đổi)` : 'Bot token, vd 123456789:AAH...';
  $('#tgEvents').innerHTML = `<div class="opt"><span><b>Bật thông báo</b></span><input type="checkbox" data-tg="enabled" ${c.enabled ? 'checked' : ''}></div>` +
    Object.entries(TG_EVENTS).map(([k, v]) => `<div class="opt"><span>${v}</span><input type="checkbox" data-ev="${k}" ${c.events[k] ? 'checked' : ''}></div>`).join('');
  $('#tgEvents').querySelectorAll('input').forEach((el) => (el.onchange = act(async () => {
    const body = el.dataset.tg ? { enabled: el.checked } : { events: { [el.dataset.ev]: el.checked } };
    renderTg(await api('/api/telegram', { method: 'POST', body }));
  })));
}
$('#tgSave').onclick = act(async () => {
  const token = $('#tgToken').value.trim();
  if (!token) return toast('Hãy dán token của bot');
  renderTg(await api('/api/telegram', { method: 'POST', body: { token } }));
  $('#tgToken').value = '';
  toast('Đã lưu token. Giờ mở bot, bấm Start rồi bấm "Liên kết chat".', 5000);
});
$('#tgDetect').onclick = act(async () => {
  const r = await api('/api/telegram/detect', { method: 'POST' });
  renderTg(r.cfg);
  toast(`Đã liên kết với ${r.name || 'chat ' + r.chatId}`, 4000);
});
$('#tgTest').onclick = act(async () => { await api('/api/telegram/test', { method: 'POST' }); toast('Đã gửi thông báo thử'); });

// ------------------------------------------------------------ AI (OpenRouter)
const AI_VERDICT = { ok: 'Ổn', warning: 'Cảnh báo', failure: 'In hỏng' };
const AI_CONF = { low: 'thấp', medium: 'vừa', high: 'cao' };
const AI_ISSUE = { spaghetti: 'Rối sợi', detached: 'Vật bong khỏi bàn', layer_shift: 'Lệch lớp', blob: 'Cục nhựa bám đầu phun', warping: 'Cong vênh',
  stringing: 'Kéo sợi', under_extrusion: 'Thiếu nhựa', over_extrusion: 'Thừa nhựa', nozzle_clog: 'Tắc đầu phun', poor_adhesion: 'Bám bàn kém',
  support_failure: 'Support hỏng', curling: 'Mép cong lên', other: 'Khác' };
const AI_CMD = { speed: 'Tốc độ', nozzle_temp: 'Nhiệt đầu phun', bed_temp: 'Nhiệt bàn', part_fan: 'Quạt làm mát', aux_fan: 'Quạt phụ', chamber_fan: 'Quạt buồng' };
const AI_SPEED = ['', 'Im lặng', 'Tiêu chuẩn', 'Thể thao', 'Tốc độ cao'];
const aiAct = (a) => `${AI_CMD[a.cmd] || a.cmd}: ${a.cmd === 'speed' ? AI_SPEED[a.value] || a.value : a.value + (a.cmd.endsWith('_temp') ? '°C' : '%')}`;
const hhmm = (t) => new Date(t).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
const aiReady = () => !!(S.aiCfg && S.aiCfg.hasKey && S.aiCfg.model);

function renderAi() {
  const a = S.ai;
  if (!a) return;
  const printing = S.status && ['RUNNING', 'PAUSE'].includes(S.status.state);
  $('#aiState').textContent = !a.ready ? 'chưa cấu hình' : a.busy ? 'đang kiểm tra…' : a.enabled ? (printing && a.nextAt ? `lần tới ${hhmm(a.nextAt)}` : 'bật') : 'tắt';
  if (!a.ready) { $('#aiBody').innerHTML = '<span class="muted">Nhập key OpenRouter và chọn model trong tab Nhật ký → AI.</span>'; return; }
  const l = a.last;
  let h = '';
  if (l) {
    h += `<div class="row gap" style="margin-top:0"><span class="aiv ${l.verdict}">${AI_VERDICT[l.verdict]}</span><span class="muted">độ chắc ${AI_CONF[l.confidence]} · ${hhmm(l.at)}${l.layer ? ` · lớp ${l.layer}` : ''}${l.visible ? '' : ' · ảnh không rõ'}</span></div>
      <div style="margin-top:6px">${esc(l.summary)}</div>
      ${l.issues.length ? `<div class="muted" style="margin-top:4px">${l.issues.map((i) => `⚠ ${esc(AI_ISSUE[i.type] || i.type)}: ${esc(i.detail)}`).join('<br>')}</div>` : ''}`;
  } else h += `<span class="muted">${a.enabled ? 'AI sẽ tự xem camera mỗi ' + a.intervalMin + ' phút khi máy đang in (từ lớp thứ 2).' : 'Giám sát tự động đang tắt (bật trong tab Nhật ký → AI).'}</span>`;
  if (a.lastError) h += `<div class="warn">${esc(a.lastError)}</div>`;
  for (const sg of a.suggestions || []) {
    h += `<div class="aisg"><b>💡 Đề xuất</b> <span class="muted">${hhmm(sg.at)}</span><ul>${sg.actions.map((x) => `<li><b>${esc(x.text)}</b>: ${esc(x.reason)}</li>`).join('')}</ul>
      <div class="row gap" style="margin-top:0"><button class="btn small primary" data-aiapply="${sg.id}">Áp dụng</button><button class="btn small" data-aidismiss="${sg.id}">Bỏ qua</button></div></div>`;
  }
  h += `<div class="row gap"><button class="btn small" id="aiCheckNow" ${a.busy ? 'disabled' : ''}>📷 Kiểm tra ngay</button>${a.spentUsd ? `<span class="muted">Đã dùng ~$${a.spentUsd.toFixed(3)}</span>` : ''}</div>`;
  $('#aiBody').innerHTML = h;
  $('#aiCheckNow').onclick = act(async () => { toast('AI đang xem camera…', 6000); const r = await api('/api/ai/check', { method: 'POST' }); toast(`AI: ${AI_VERDICT[r.verdict]} · ${r.summary}`, 6000); });
  $('#aiBody').querySelectorAll('[data-aiapply]').forEach((b) => (b.onclick = act(async () => {
    const r = await api('/api/ai/apply', { method: 'POST', body: { suggestion: b.dataset.aiapply } });
    toast(r.applied.length ? 'Đã áp dụng: ' + r.applied.join(', ') : 'Không áp dụng được: ' + r.failed.join(', '), 5000);
  })));
  $('#aiBody').querySelectorAll('[data-aidismiss]').forEach((b) => (b.onclick = act(async () => { await api(`/api/ai/suggestions/${b.dataset.aidismiss}/dismiss`, { method: 'POST' }); })));
}

function renderAiCfg() {
  const c = S.aiCfg;
  if (!c) return;
  $('#aiCfgState').textContent = c.hasKey ? (c.model ? (c.enabled ? 'đang giám sát' : 'sẵn sàng') : 'chưa chọn model') : 'chưa có key';
  $('#aiCfgState').style.color = c.hasKey && c.model ? '#22c55e' : '';
  $('#aiKey').placeholder = c.hasKey ? `Key hiện tại ${c.keyHint} (nhập để đổi)` : 'OpenRouter API key, vd sk-or-v1-...';
  if (!S.aiModels) $('#aiModel').innerHTML = c.model ? `<option value="${esc(c.model)}">${esc(c.model)}</option>` : '<option value="">— bấm "Tải danh sách" —</option>';
  else renderAiModels();
  $('#aiCfgOpts').innerHTML = `
    <div class="opt"><span><b>Tự giám sát khi đang in</b></span><input type="checkbox" data-ai="enabled" ${c.enabled ? 'checked' : ''}></div>
    <div class="opt"><span>Tự tạm dừng khi AI chắc chắn in hỏng<br><span class="small muted">AI xem 2 ảnh liên tiếp, cả hai đều thấy hỏng mới dừng</span></span><input type="checkbox" data-ai="autoPause" ${c.autoPause ? 'checked' : ''}></div>
    <div class="opt"><span>Kiểm tra mỗi (phút)</span><input id="aiInt" type="number" min="2" max="30" value="${c.intervalMin}" style="width:80px;margin:0"></div>
    <div class="opt"><span>Mức suy nghĩ của model</span><select id="aiEffort" class="sel">${['none', 'low', 'medium', 'high'].map((e) => `<option value="${e}" ${c.effort === e ? 'selected' : ''}>${{ none: 'tắt', low: 'thấp (rẻ, nhanh)', medium: 'vừa', high: 'cao' }[e]}</option>`).join('')}</select></div>
    <div class="opt"><span>Chi phí đã dùng</span><span>~$${(c.spentUsd || 0).toFixed(3)} · ${c.calls || 0} lần <button class="btn small" id="aiReset">Đặt lại</button></span></div>`;
  const save = (body) => act(async () => { const r = await api('/api/ai', { method: 'POST', body }); S.aiCfg = r.cfg; S.ai = r.state; renderAiCfg(); renderAi(); })();
  $('#aiCfgOpts').querySelectorAll('[data-ai]').forEach((el) => (el.onchange = () => save({ [el.dataset.ai]: el.checked })));
  $('#aiInt').onchange = () => save({ intervalMin: +$('#aiInt').value });
  $('#aiEffort').onchange = () => save({ effort: $('#aiEffort').value });
  $('#aiReset').onclick = () => save({ resetSpent: true });
}
function renderAiModels() {
  const q = $('#aiModelFilter').value.trim().toLowerCase();
  const cur = S.aiCfg && S.aiCfg.model;
  const list = S.aiModels.filter((m) => !q || m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || m.id === cur);
  const price = (n) => (n >= 1 ? n.toFixed(2) : n.toPrecision(2));
  $('#aiModel').innerHTML = '<option value="">— chọn model —</option>' + list.map((m) =>
    `<option value="${esc(m.id)}" ${m.id === cur ? 'selected' : ''}>${esc(m.id)} · $${price(m.inPrice)} · $${price(m.outPrice)}${m.structured ? '' : ' · (không có JSON chuẩn)'}</option>`).join('');
}
$('#aiKeySave').onclick = act(async () => {
  const key = $('#aiKey').value.trim();
  if (!key) return toast('Hãy dán key OpenRouter');
  const r = await api('/api/ai', { method: 'POST', body: { key } });
  S.aiCfg = r.cfg; S.ai = r.state; $('#aiKey').value = ''; renderAiCfg(); renderAi(); toast('Đã lưu key. Giờ chọn model.');
});
$('#aiModelLoad').onclick = act(async () => { S.aiModels = (await api('/api/ai/models')).models; renderAiModels(); toast(`${S.aiModels.length} model đọc được ảnh`); });
$('#aiModelFilter').oninput = () => { if (S.aiModels) renderAiModels(); };
$('#aiModel').onchange = act(async () => {
  const r = await api('/api/ai', { method: 'POST', body: { model: $('#aiModel').value } });
  S.aiCfg = r.cfg; S.ai = r.state; renderAiCfg(); renderAi(); toast('Đã chọn model ' + (r.cfg.model || ''));
});

// advice block inside the print / slice dialogs
function aiAdviceSlot(label = 'AI tư vấn thông số') {
  if (!aiReady()) return '';
  return `<div class="row gap"><button class="btn small" id="aiAdv">🤖 ${label}</button></div><div id="aiAdvOut"></div>`;
}
function wireAiAdvice(target, onAdvice) {
  const b = $('#aiAdv');
  if (!b) return;
  const run = async (force) => {
    b.disabled = true; b.textContent = '🤖 AI đang xem file…';
    try {
      const r = await api('/api/ai/advise', { method: 'POST', body: { ...target(), force } });
      const a = r.advice;
      const RISK = { low: ['Rủi ro thấp', 'ok'], medium: ['Rủi ro vừa', 'warning'], high: ['Rủi ro cao', 'failure'] }[a.risk];
      const printing = S.status && ['RUNNING', 'PAUSE'].includes(S.status.state);
      $('#aiAdvOut').innerHTML = `<div class="aiadv"><span class="aiv ${RISK[1]}">${RISK[0]}</span> ${esc(a.summary)}
        ${a.settings.length ? `<table>${a.settings.map((x) => `<tr><td><b>${esc(x.name)}</b><br><span class="muted">${esc(x.reason)}</span></td><td>${esc(x.current || '—')}</td><td>→ ${esc(x.recommended)}</td></tr>`).join('')}</table>` : ''}
        ${a.slice.reason ? `<p>🧩 ${a.slice.process ? `<b>${esc(a.slice.process)}</b> · ` : ''}${a.slice.support ? 'cần support' : 'không cần support'}: ${esc(a.slice.reason)}</p>` : ''}
        ${a.warnings.length ? `<p>${a.warnings.map((w) => '⚠ ' + esc(w)).join('<br>')}</p>` : ''}
        ${a.runtime.length ? `<p><b>Chỉnh khi đang in:</b><br>${a.runtime.map((x) => `• ${esc(aiAct(x))}: ${esc(x.reason)}`).join('<br>')}</p>
          ${printing ? '<button class="btn small" id="aiAdvApply">Áp dụng ngay cho bản in đang chạy</button>' : '<span class="muted">Áp dụng được khi máy đang in file này.</span>'}` : ''}
        <p class="muted" style="margin:6px 0 0">${esc(r.model)} · ~$${(r.cost || 0).toFixed(4)} · <a href="#" id="aiAdvAgain">hỏi lại</a></p></div>`;
      if ($('#aiAdvApply')) $('#aiAdvApply').onclick = act(async () => {
        const x = await api('/api/ai/apply', { method: 'POST', body: { actions: a.runtime } });
        toast(x.applied.length ? 'Đã áp dụng: ' + x.applied.join(', ') : 'Không áp dụng được: ' + x.failed.join(', '), 5000);
      });
      $('#aiAdvAgain').onclick = (e) => { e.preventDefault(); run(true); };
      if (onAdvice) onAdvice(a);
    } catch (e) { toast(e.message, 5000); } finally { b.disabled = false; b.textContent = '🤖 Hỏi lại AI'; }
  };
  b.onclick = () => run(false);
}

function renderAll() { renderStatus(); renderJobs(); renderServerFiles(); renderSd(); renderDevice(); renderLog(); renderCam(); renderFw(); renderQueue(); renderSettings(); }
setInterval(() => { if (S.status) renderStatus(); }, 30000);
start();
