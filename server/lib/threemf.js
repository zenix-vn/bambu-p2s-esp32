// Minimal .3mf (zip) reader: plate list, thumbnails, filaments, sliced-or-not.
const fs = require('fs');
const zlib = require('zlib');

function readEntries(fd, size) {
  const tailLen = Math.min(size, 65557);
  const tail = Buffer.alloc(tailLen);
  fs.readSync(fd, tail, 0, tailLen, size - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Không phải file zip/3mf hợp lệ');
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOff = tail.readUInt32LE(eocd + 16);
  // ZIP64 end of central directory locator
  if (cdOff === 0xffffffff || count === 0xffff) {
    const loc = eocd - 20;
    if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
      const z64off = Number(tail.readBigUInt64LE(loc + 8));
      const z = Buffer.alloc(56);
      fs.readSync(fd, z, 0, 56, z64off);
      count = Number(z.readBigUInt64LE(32));
      cdSize = Number(z.readBigUInt64LE(40));
      cdOff = Number(z.readBigUInt64LE(48));
    }
  }
  const cd = Buffer.alloc(cdSize);
  fs.readSync(fd, cd, 0, cdSize, cdOff);
  const entries = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= cd.length; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break;
    const method = cd.readUInt16LE(p + 10);
    let csize = cd.readUInt32LE(p + 20);
    let usize = cd.readUInt32LE(p + 24);
    const nlen = cd.readUInt16LE(p + 28), xlen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32);
    let off = cd.readUInt32LE(p + 42);
    const name = cd.toString('utf8', p + 46, p + 46 + nlen);
    // zip64 extra field
    let x = p + 46 + nlen;
    const xend = x + xlen;
    while (x + 4 <= xend) {
      const id = cd.readUInt16LE(x), sz = cd.readUInt16LE(x + 2);
      if (id === 1) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (off === 0xffffffff) { off = Number(cd.readBigUInt64LE(q)); q += 8; }
      }
      x += 4 + sz;
    }
    entries.push({ name, method, csize, usize, off });
    p += 46 + nlen + xlen + clen;
  }
  return entries;
}

function readEntry(fd, e, maxSize = 8 * 1024 * 1024) {
  if (e.usize > maxSize) throw new Error('entry too large');
  const lh = Buffer.alloc(30);
  fs.readSync(fd, lh, 0, 30, e.off);
  const start = e.off + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  const data = Buffer.alloc(e.csize);
  fs.readSync(fd, data, 0, e.csize, start);
  if (e.method === 0) return data;
  if (e.method === 8) return zlib.inflateRawSync(data);
  throw new Error('unsupported compression ' + e.method);
}

function attr(tag, name) {
  const m = tag.match(new RegExp(name + '="([^"]*)"'));
  return m ? m[1] : '';
}

// Returns { plates: [{index, sliced, prediction, weight, filaments:[{id,type,color,used_g}]}], thumbs: {index: Buffer} }
function parse3mf(path) {
  const fd = fs.openSync(path, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const entries = readEntries(fd, size);
    const byName = new Map(entries.map((e) => [e.name, e]));
    const plates = new Map();
    for (const e of entries) {
      let m = e.name.match(/^Metadata\/plate_(\d+)\.gcode$/);
      if (m) {
        const i = +m[1];
        plates.set(i, { ...(plates.get(i) || { index: i, filaments: [] }), sliced: true });
      }
      m = e.name.match(/^Metadata\/plate_(\d+)\.png$/);
      if (m && !plates.has(+m[1])) plates.set(+m[1], { index: +m[1], sliced: false, filaments: [] });
    }
    const si = byName.get('Metadata/slice_info.config');
    if (si) {
      const xml = readEntry(fd, si).toString('utf8');
      for (const pm of xml.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
        const body = pm[1];
        const meta = {};
        for (const mm of body.matchAll(/<metadata\s+key="([^"]+)"\s+value="([^"]*)"/g)) meta[mm[1]] = mm[2];
        const index = +meta.index || 1;
        const filaments = [...body.matchAll(/<filament\s[^>]*\/?>/g)].map((f) => ({
          id: +attr(f[0], 'id'),
          type: attr(f[0], 'type'),
          color: attr(f[0], 'color'),
          used_g: +attr(f[0], 'used_g') || 0,
          used_m: +attr(f[0], 'used_m') || 0,
        }));
        const prev = plates.get(index) || { index, sliced: false };
        plates.set(index, { ...prev, index, prediction: +meta.prediction || 0, weight: +meta.weight || 0, filaments });
      }
    }
    const thumbs = {};
    for (const [i] of plates) {
      const t = byName.get(`Metadata/plate_${i}.png`);
      if (t) {
        try { thumbs[i] = readEntry(fd, t, 2 * 1024 * 1024); } catch (_) {}
      }
    }
    const list = [...plates.values()].sort((a, b) => a.index - b.index)
      .map((p) => ({ index: p.index, sliced: !!p.sliced, prediction: p.prediction || 0, weight: p.weight || 0, filaments: p.filaments || [] }));
    return { plates: list, thumbs };
  } finally {
    fs.closeSync(fd);
  }
}

// Print settings the file was sliced with (Metadata/project_settings.config), only the keys that matter
// for advice: temperatures, speeds, cooling, walls/infill, supports, adhesion. Arrays (per filament) are kept.
const SETTING_KEYS = [
  'layer_height', 'initial_layer_print_height', 'wall_loops', 'top_shell_layers', 'bottom_shell_layers', 'sparse_infill_density',
  'sparse_infill_pattern', 'enable_support', 'support_type', 'brim_type', 'brim_width', 'curr_bed_type', 'nozzle_diameter',
  'nozzle_temperature', 'nozzle_temperature_initial_layer', 'hot_plate_temp', 'hot_plate_temp_initial_layer', 'textured_plate_temp',
  'cool_plate_temp', 'eng_plate_temp', 'fan_min_speed', 'fan_max_speed', 'close_fan_the_first_x_layers', 'overhang_fan_speed',
  'outer_wall_speed', 'inner_wall_speed', 'sparse_infill_speed', 'initial_layer_speed', 'travel_speed', 'default_acceleration',
  'filament_type', 'filament_vendor', 'filament_settings_id', 'print_settings_id', 'filament_max_volumetric_speed',
  'enable_prime_tower', 'seam_position', 'ironing_type', 'chamber_temperatures', 'activate_air_filtration',
];
function readSettings(path) {
  const fd = fs.openSync(path, 'r');
  try {
    const entries = readEntries(fd, fs.fstatSync(fd).size);
    const e = entries.find((x) => x.name === 'Metadata/project_settings.config');
    if (!e) return null;
    const all = JSON.parse(readEntry(fd, e).toString('utf8'));
    const out = {};
    for (const k of SETTING_KEYS) if (all[k] !== undefined) out[k] = all[k];
    return out;
  } catch { return null; } finally { fs.closeSync(fd); }
}

module.exports = { parse3mf, readSettings };
