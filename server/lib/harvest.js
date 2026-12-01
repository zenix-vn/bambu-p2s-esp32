// Automatic part removal ("harvest") for the Bambu Lab P2S.
//
// Why it is injected into the print file: the stock P2S end G-code ends with M18 (all motors
// off). After that the printer no longer knows where the toolhead is, and re-homing (G28) probes
// Z in the middle of the bed - straight into the finished part. So the sweep has to run inside
// the job, right before that final M18, while the position is still exact.
//
// How it removes the part (v2): the PEI sheet is held only by magnets and two pins at its BACK
// edge, nothing stops it at the front - pushing a part that still sticks towards the front drags
// the whole sheet out of the printer (seen on the first real test). So the nozzle never pushes
// towards the front. It first loosens the part with short nudges from the right, the left and from
// the front (pushing backwards, against the pins), then pushes it to the LEFT over the bed edge,
// where it drops into the gap between the plate and the chamber wall on the camera side.
//
// Coordinates (from Bambu Studio's P2S profile): bed 0..256 x 0..256, Y=0 is the FRONT edge,
// X=0 the LEFT edge; the toolhead may leave the bed area with soft limits off (M211). Z = nozzle
// height above the bed.
'use strict';
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const { parse3mf } = require('./threemf');

// Only materials that let go of a cooled PEI plate are swept: PLA and ABS / ASA (incl. -CF, -GF, Silk... variants).
// PETG, TPU, PC, PA... stick hard or flex: pushing them drags the plate or does nothing.
const MATERIALS = ['PLA', 'ABS', 'ASA'];
const baseType = (t) => String(t || '').toUpperCase().trim().split(/[-\s_]/)[0];
const materialOk = (t) => MATERIALS.includes(baseType(t));
// filament types used by plate N of a .3mf (from Metadata/slice_info.config)
function plateMaterials(file, plate) {
  try {
    const pl = parse3mf(file).plates.find((x) => x.index === +plate);
    const fil = (pl && pl.filaments) || [];
    const used = fil.filter((f) => !(f.used_g === 0 && f.used_m === 0));
    return [...new Set((used.length ? used : fil).map((f) => String(f.type || '').trim()).filter(Boolean))];
  } catch { return null; }
}

const DEFAULTS = {
  v: 2,                // settings layout (v2 = push to the left gap, chosen per print)
  coolMin: 20,         // wait for the PEI plate to cool before touching the part (minutes)
  pushZ: 1.5,          // nozzle height above the plate while nudging / pushing (mm)
  nudge: 3,            // how far each loosening nudge moves the part (mm)
  nudges: 3,           // rounds of nudges (right, left, front) before the final push
  nudgeSpeed: 600,     // nudge feed rate (mm/min)
  pushSpeed: 1200,     // final push to the left (mm/min)
  spacing: 12,         // distance between push lanes along Y (mm)
  leftX: -6,           // X the nozzle pushes to: past the left plate edge, over the gap
  clearYMin: 10,       // the toolhead can reach leftX between these Y values (calibrate with the dry run)
  clearYMax: 220,
  maxHeight: 30,       // never harvest taller parts (they must drop through the left gap)
  autoContinueSec: 90, // countdown before the next queued file starts
  dryRunOk: false,     // set after a supervised dry run (in the air)
  ack: false,          // user confirmed the checklist
};

// settings saved by v1 (front sweep, global switch): keep the user's timing, re-confirm everything else
function migrate(h) {
  if (h && h.v === DEFAULTS.v) return { ...DEFAULTS, ...h };
  const out = { ...DEFAULTS };
  if (h && h.autoContinueSec) out.autoContinueSec = h.autoContinueSec;
  return out;
}

// ------------------------------------------------------------------ G-code analysis
function analyzeGcode(g) {
  const head = g.slice(0, 400000);
  const model = (head.match(/; printer_model = (.*)/) || g.match(/; printer_model = (.*)/) || [])[1] || '';
  const maxZ = parseFloat((head.match(/; max_z_height: ([\d.]+)/) || [])[1]);
  const m = head.match(/G29 A\d X([\d.-]+) Y([\d.-]+) I([\d.]+) J([\d.]+)/) || g.match(/G29 A\d X([\d.-]+) Y([\d.-]+) I([\d.]+) J([\d.]+)/);
  const bbox = m ? { x0: +m[1], y0: +m[2], x1: +m[1] + +m[3], y1: +m[2] + +m[4] } : null;
  const m18 = g.lastIndexOf('\nM18');
  const harvested = g.includes('; ===== P2S Bridge harvest');  // already patched (a _harvest copy)
  return { model: model.trim(), maxZ: isNaN(maxZ) ? null : maxZ, bbox, m18: m18 >= 0 && g.length - m18 < 2000 ? m18 + 1 : -1, harvested };
}

// clearance beside the part before the nozzle goes down (the toolhead body is wider than the nozzle)
const margin = (maxZ) => (maxZ > 4 ? 35 : 10);

// Reasons why a file cannot be harvested automatically ('' = OK)
function checkHarvestable(info, cfg) {
  if (info.harvested) return 'File đã có sẵn quy trình gạt (bản sao _harvest), không chèn thêm';
  if (!/P2S/i.test(info.model)) return `File slice cho máy "${info.model || '?'}", không phải P2S`;
  if (info.materials) {
    if (!info.materials.length) return 'Không đọc được loại nhựa của plate này';
    const bad = info.materials.filter((t) => !materialOk(t));
    if (bad.length) return `Nhựa ${bad.join(', ')} bám chặt tấm PEI, không tự gạt (chỉ ${MATERIALS.join(', ')})`;
  }
  if (info.maxZ == null) return 'Không đọc được chiều cao vật in';
  if (!info.bbox) return 'Không đọc được vị trí vật trên bàn (cần bật "bed leveling" khi slice)';
  if (info.m18 < 0) return 'Không tìm thấy điểm kết thúc G-code (M18)';
  if (info.maxZ > cfg.maxHeight) return `Vật cao ${info.maxZ}mm > giới hạn ${cfg.maxHeight}mm (phải lọt khe trái)`;
  if (info.maxZ < cfg.pushZ + 0.5) return `Vật quá mỏng (${info.maxZ}mm) so với độ cao gạt ${cfg.pushZ}mm`;
  const b = info.bbox, m = margin(info.maxZ), back = (cfg.nudges || 0) * (cfg.nudge || 0);
  if (b.x1 + m > 254) return `Vật quá sát mép phải (X=${b.x1.toFixed(0)}), đầu phun không hạ xuống bên phải vật được`;
  if (b.x0 - m < cfg.leftX) return `Vật quá sát mép trái (X=${b.x0.toFixed(0)})`;
  if (b.y0 - m < -10) return `Vật quá sát mép trước (Y=${b.y0.toFixed(0)})`;
  if (b.y0 < cfg.clearYMin || b.y1 + back > cfg.clearYMax)
    return `Vật phải nằm trong khoảng Y ${cfg.clearYMin}..${cfg.clearYMax - back}mm (hiện Y=${b.y0.toFixed(0)}..${b.y1.toFixed(0)})`;
  return '';
}

// ------------------------------------------------------------------ sweep G-code
// dry: everything happens in the air (Z never goes below the safe height) for a supervised test.
function buildHarvest(info, cfg, { dry = false, home = false } = {}) {
  const r = (v) => Math.round(v * 100) / 100;
  let { x0, y0, x1, y1 } = info.bbox;
  const m = margin(info.maxZ);
  const safeZ = Math.min(250, info.maxZ + 10);
  const pushZ = dry ? safeZ : Math.max(0.8, cfg.pushZ);
  const nudge = Math.max(0, +cfg.nudge || 0), rounds = Math.max(0, Math.round(+cfg.nudges || 0));
  const fN = Math.round(cfg.nudgeSpeed || 600), fP = Math.round(cfg.pushSpeed || 1200);
  const L = [];
  L.push(`; ===== P2S Bridge harvest${dry ? ' (DRY RUN - in the air)' : ''} =====`);
  L.push(`; part X${r(x0)}..${r(x1)} Y${r(y0)}..${r(y1)} max_z ${info.maxZ}: ${rounds} nudge rounds, then push left to X${cfg.leftX}`);
  if (home) L.push('G28 ; bed must be EMPTY');
  L.push('M400');
  // M73 R = minutes left, reported back by the printer: the server derives the harvest phase from it
  // (R >= 2: cooling, R = 1: removing the part, then R0).
  const cool = dry ? 0 : Math.max(0, Math.round(cfg.coolMin));
  if (!dry) L.push(`M73 P100 R${cool + 1} ; P2S Bridge: harvest starts`);
  if (cool > 0) {
    L.push('M106 P1 S255 ; part fan');
    L.push('M106 P2 S255 ; aux fan');
    L.push('M106 P3 S255 ; chamber fan');
    for (let i = 0; i < cool; i++) {
      L.push(`M400 S60 ; cooling the PEI plate ${i + 1}/${cool} min`);
      L.push(`M73 P100 R${cool - i}`);
    }
    L.push('M106 P1 S0', 'M106 P2 S0', 'M106 P3 S0');
  }
  L.push('M211 X0 Y0 Z0 ; soft limits off: the push ends past the left plate edge');
  L.push('G90');
  L.push(`G1 Z${r(safeZ)} F900`);
  const at = (x, y) => { L.push(`G1 X${r(x)} Y${r(y)} F12000`); L.push(`G1 Z${r(pushZ)} F600`); };
  const up = () => L.push(`G1 Z${r(safeZ)} F900`);
  // 1) loosen: short nudges from the right, the left and the front (backwards, against the pins)
  for (let k = 0; k < rounds && nudge > 0; k++) {
    const ym = (y0 + y1) / 2;
    L.push(`; nudge round ${k + 1}`);
    at(x1 + m, ym); L.push(`G1 X${r(x1 - nudge)} F${fN}`); up(); x0 -= nudge; x1 -= nudge;
    at(x0 - m, ym); L.push(`G1 X${r(x0 + nudge)} F${fN}`); up(); x0 += nudge; x1 += nudge;
    at((x0 + x1) / 2, y0 - m); L.push(`G1 Y${r(y0 + nudge)} F${fN}`); up(); y0 += nudge; y1 += nudge;
  }
  // 2) push it to the left, over the plate edge, in lanes across its depth
  const ys = [];
  const ya = y0 + 2, yb = y1 - 2;
  if (yb <= ya) ys.push((y0 + y1) / 2);
  else { for (let y = ya; y < yb; y += cfg.spacing) ys.push(y); if (yb - ys[ys.length - 1] > cfg.spacing / 2) ys.push(yb); }
  L.push(`; push left, ${ys.length} lanes`);
  for (const y of ys) { at(x1 + m, y); L.push(`G1 X${r(cfg.leftX)} F${fP}`); up(); }
  if (dry) {
    // calibration: run along the left gap over the whole allowed Y range, slowly, to watch for collisions
    L.push(`; check the left gap Y${cfg.clearYMin}..${cfg.clearYMax}`);
    L.push(`G1 X${r(cfg.leftX)} Y${r(cfg.clearYMin)} F6000`);
    L.push(`G1 Y${r(cfg.clearYMax)} F3000`);
  }
  L.push(`G1 X128 Y${r(Math.min(230, y1 + m))} F12000`);
  if (!dry) L.push('M73 P100 R0');
  L.push('M211 X1 Y1 Z1');
  L.push('M400');
  L.push('; ===== end harvest =====');
  return L.join('\n') + '\n';
}

// ------------------------------------------------------------------ zip helpers
function readZip(fd, size) {
  const tailLen = Math.min(size, 65557);
  const tail = Buffer.alloc(tailLen);
  fs.readSync(fd, tail, 0, tailLen, size - tailLen);
  let e = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('Không phải file zip/3mf');
  const count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
  if (count === 0xffff || cdOff === 0xffffffff) throw new Error('File 3mf dạng ZIP64 chưa được hỗ trợ');
  const cd = Buffer.alloc(cdSize);
  fs.readSync(fd, cd, 0, cdSize, cdOff);
  const out = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
    out.push({
      flags: cd.readUInt16LE(p + 8), method: cd.readUInt16LE(p + 10), time: cd.readUInt16LE(p + 12), date: cd.readUInt16LE(p + 14),
      crc: cd.readUInt32LE(p + 16), csize: cd.readUInt32LE(p + 20), usize: cd.readUInt32LE(p + 24),
      off: cd.readUInt32LE(p + 42), nameBuf: cd.subarray(p + 46, p + 46 + nl), name: cd.toString('utf8', p + 46, p + 46 + nl),
    });
    p += 46 + nl + xl + cl;
  }
  return out;
}

function rawData(fd, e) {
  const lh = Buffer.alloc(30);
  fs.readSync(fd, lh, 0, 30, e.off);
  const start = e.off + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  const b = Buffer.alloc(e.csize);
  fs.readSync(fd, b, 0, e.csize, start);
  return b;
}

function entryText(fd, e) {
  const raw = rawData(fd, e);
  return (e.method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
}

// analyse plate N of a .3mf without rewriting it
function analyze3mf(file, plate) {
  const fd = fs.openSync(file, 'r');
  try {
    const ents = readZip(fd, fs.fstatSync(fd).size);
    const g = ents.find((x) => x.name === `Metadata/plate_${plate}.gcode`);
    if (!g) throw new Error(`Không có G-code cho plate ${plate}`);
    return { ...analyzeGcode(entryText(fd, g)), materials: plateMaterials(file, plate) };
  } finally {
    fs.closeSync(fd);
  }
}

// Write a copy of the .3mf with the harvest sequence inserted before the final M18 of plate N.
function inject3mf(src, dst, plate, cfg) {
  const fd = fs.openSync(src, 'r');
  let out;
  try {
    const ents = readZip(fd, fs.fstatSync(fd).size);
    const gName = `Metadata/plate_${plate}.gcode`;
    const ge = ents.find((x) => x.name === gName);
    if (!ge) throw new Error(`Không có G-code cho plate ${plate}`);
    const g = entryText(fd, ge);
    const info = { ...analyzeGcode(g), materials: plateMaterials(src, plate) };
    const why = checkHarvestable(info, cfg);
    if (why) throw new Error(why);
    const newG = Buffer.from(g.slice(0, info.m18) + buildHarvest(info, cfg) + g.slice(info.m18), 'utf8');
    const md5 = crypto.createHash('md5').update(newG).digest('hex').toUpperCase();
    const replace = new Map([
      [gName, newG],
      [gName + '.md5', Buffer.from(md5)],
    ]);
    out = fs.openSync(dst, 'w');
    let pos = 0;
    const central = [];
    const write = (b) => { fs.writeSync(out, b); pos += b.length; };
    for (const e of ents) {
      let data, method = e.method, crc = e.crc, usize = e.usize;
      if (replace.has(e.name)) {
        const plain = replace.get(e.name);
        data = zlib.deflateRawSync(plain, { level: 6 });
        method = 8;
        crc = zlib.crc32(plain) >>> 0;
        usize = plain.length;
      } else data = rawData(fd, e);
      if (pos > 0xffffffff - data.length) throw new Error('File quá lớn');
      const lh = Buffer.alloc(30);
      const flags = e.flags & ~0x0008; // sizes are written up front, no data descriptor
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
      lh.writeUInt16LE(e.time, 10); lh.writeUInt16LE(e.date, 12); lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(usize, 22); lh.writeUInt16LE(e.nameBuf.length, 26); lh.writeUInt16LE(0, 28);
      central.push({ e, flags, method, crc, csize: data.length, usize, off: pos });
      write(lh); write(e.nameBuf); write(data);
    }
    const cdStart = pos;
    for (const c of central) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(c.flags, 8); h.writeUInt16LE(c.method, 10);
      h.writeUInt16LE(c.e.time, 12); h.writeUInt16LE(c.e.date, 14); h.writeUInt32LE(c.crc, 16); h.writeUInt32LE(c.csize, 20); h.writeUInt32LE(c.usize, 24);
      h.writeUInt16LE(c.e.nameBuf.length, 28); h.writeUInt32LE(c.off, 42);
      write(h); write(c.e.nameBuf);
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(central.length, 8); eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(pos - cdStart, 12); eocd.writeUInt32LE(cdStart, 16);
    write(eocd);
    return { info, size: pos, lanes: buildHarvest(info, cfg).split('\n').filter((l) => l.startsWith(`G1 X${Math.round(cfg.leftX * 100) / 100} F`)).length };
  } finally {
    fs.closeSync(fd);
    if (out !== undefined) fs.closeSync(out);
  }
}

module.exports = { MATERIALS, materialOk, DEFAULTS, migrate, analyzeGcode, analyze3mf, checkHarvestable, buildHarvest, inject3mf };
