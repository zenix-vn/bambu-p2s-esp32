// Thumbnails + plate info for .3mf files that live on the printer's storage.
// The printer allows partial reads (REST + RETR), so only the zip directory (end of the file)
// and the small PNG / slice_info entries are fetched through the ESP32 - about 70 KB per file.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

function parseSliceInfo(xml) {
  const plates = [];
  for (const pm of xml.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
    const body = pm[1];
    const meta = {};
    for (const mm of body.matchAll(/<metadata\s+key="([^"]+)"\s+value="([^"]*)"/g)) meta[mm[1]] = mm[2];
    const attr = (tag, n) => ((tag.match(new RegExp(n + '="([^"]*)"')) || [])[1] || '');
    plates.push({
      index: +meta.index || 1,
      prediction: +meta.prediction || 0,
      weight: +meta.weight || 0,
      filaments: [...body.matchAll(/<filament\s[^>]*\/?>/g)].map((f) => ({
        id: +attr(f[0], 'id'), type: attr(f[0], 'type'), color: attr(f[0], 'color'), used_g: +attr(f[0], 'used_g') || 0,
      })),
    });
  }
  return plates;
}

function centralDirectory(buf, bufOffset) {
  let e = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('không phải file zip');
  return { count: buf.readUInt16LE(e + 10), cdSize: buf.readUInt32LE(e + 12), cdOff: buf.readUInt32LE(e + 16), bufOffset };
}

function parseEntries(cd, count) {
  const out = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= cd.length; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break;
    const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
    out.push({ method: cd.readUInt16LE(p + 10), csize: cd.readUInt32LE(p + 20), usize: cd.readUInt32LE(p + 24),
      off: cd.readUInt32LE(p + 42), nameLen: nl, name: cd.toString('utf8', p + 46, p + 46 + nl) });
    p += 46 + nl + xl + cl;
  }
  return out;
}

class PrinterMeta {
  constructor(dir, deviceGet, onUpdate) {
    this.dir = dir;
    this.thumbDir = path.join(dir, 'pthumbs');
    fs.mkdirSync(this.thumbDir, { recursive: true });
    this.file = path.join(dir, 'printer_meta.json');
    this.map = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {}; // path -> meta
    this.deviceGet = deviceGet;
    this.onUpdate = onUpdate;
    this.todo = [];
    this.busy = false;
  }

  static key(it) { return `${it.path}|${it.size}|${it.date}`; }
  save() { fs.writeFileSync(this.file, JSON.stringify(this.map)); }
  get(p) { return this.map[p] || null; }
  thumbFile(meta, plate) { return path.join(this.thumbDir, `${meta.hash}_p${plate}.png`); }

  // queue every .3mf of a listing that has no (current) metadata yet
  enqueue(dir, items) {
    for (const x of items) {
      if (x.d || !/\.3mf$/i.test(x.n)) continue;
      const p = (dir === '/' ? '/' : dir + '/') + x.n;
      const it = { path: p, size: x.s, date: x.m };
      const m = this.map[p];
      if (m && m.key === PrinterMeta.key(it) && (m.ok || Date.now() - m.at < 3600e3)) continue;
      if (!this.todo.some((t) => t.path === p)) this.todo.push(it);
    }
  }

  async step() {
    if (this.busy || !this.todo.length) return false;
    this.busy = true;
    const it = this.todo.shift();
    try {
      this.map[it.path] = await this.fetch(it);
    } catch (e) {
      this.map[it.path] = { key: PrinterMeta.key(it), ok: false, err: e.message, at: Date.now() };
    } finally {
      this.busy = false;
    }
    this.save();
    this.onUpdate(it.path, this.map[it.path]);
    return true;
  }

  async fetch(it) {
    const size = it.size;
    const tailLen = Math.min(size, 65557);
    const tailOff = size - tailLen;
    const [tail] = await this.deviceGet(it.path, [[tailOff, tailLen]]);
    const cdi = centralDirectory(tail, tailOff);
    let cd;
    if (cdi.cdOff >= tailOff) cd = tail.subarray(cdi.cdOff - tailOff, cdi.cdOff - tailOff + cdi.cdSize);
    else [cd] = await this.deviceGet(it.path, [[cdi.cdOff, cdi.cdSize]]);
    const entries = parseEntries(cd, cdi.count);
    const byName = new Map(entries.map((e) => [e.name, e]));
    const sliced = new Set(entries.map((e) => (e.name.match(/^Metadata\/plate_(\d+)\.gcode$/) || [])[1]).filter(Boolean).map(Number));
    const plateNums = [...new Set(entries.map((e) => (e.name.match(/^Metadata\/plate_(\d+)(_small)?\.png$/) || [])[1]).filter(Boolean).map(Number))].sort((a, b) => a - b);
    const want = [];
    const si = byName.get('Metadata/slice_info.config');
    if (si && si.csize < 200000) want.push({ kind: 'si', e: si });
    for (const n of plateNums.slice(0, 7)) {
      const e = byName.get(`Metadata/plate_${n}_small.png`) || byName.get(`Metadata/plate_${n}.png`);
      if (e && e.csize < 300000) want.push({ kind: 'png', plate: n, e });
    }
    const hash = crypto.createHash('sha1').update(PrinterMeta.key(it)).digest('hex').slice(0, 16);
    const meta = { key: PrinterMeta.key(it), hash, ok: true, at: Date.now(), plates: [], thumbs: [] };
    if (want.length) {
      const ranges = want.map((w) => [w.e.off, Math.min(30 + w.e.nameLen + 256 + w.e.csize, size - w.e.off)]);
      const parts = await this.deviceGet(it.path, ranges);
      let infoPlates = [];
      want.forEach((w, i) => {
        const b = parts[i];
        if (!b || b.length < 30 || b.readUInt32LE(0) !== 0x04034b50) return;
        const start = 30 + b.readUInt16LE(26) + b.readUInt16LE(28);
        const raw = b.subarray(start, start + w.e.csize);
        if (raw.length < w.e.csize) return;
        const data = w.e.method === 8 ? zlib.inflateRawSync(raw) : raw;
        if (w.kind === 'si') infoPlates = parseSliceInfo(data.toString('utf8'));
        else { fs.writeFileSync(path.join(this.thumbDir, `${hash}_p${w.plate}.png`), data); meta.thumbs.push(w.plate); }
      });
      const idx = new Set([...plateNums, ...sliced, ...infoPlates.map((p) => p.index)]);
      meta.plates = [...idx].sort((a, b) => a - b).map((n) => {
        const ip = infoPlates.find((p) => p.index === n) || {};
        return { index: n, sliced: sliced.has(n), prediction: ip.prediction || 0, weight: ip.weight || 0, filaments: ip.filaments || [] };
      });
    }
    return meta;
  }
}

module.exports = { PrinterMeta, parseSliceInfo };
