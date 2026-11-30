// Software-rendered isometric preview of an STL (binary or ASCII) -> PNG (via ffmpeg).
// Used for models that are sliced on the server (Bambu Studio cannot render thumbnails headless).
'use strict';
const fs = require('fs');
const { spawn } = require('child_process');

function readStl(buf) {
  const tris = [];
  const isAscii = buf.subarray(0, 5).toString() === 'solid' && buf.indexOf('facet') > 0 && buf.indexOf('vertex') > 0;
  if (isAscii) {
    const v = [];
    const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
    const s = buf.toString('latin1');
    let m;
    while ((m = re.exec(s))) v.push([+m[1], +m[2], +m[3]]);
    for (let i = 0; i + 2 < v.length; i += 3) tris.push([v[i], v[i + 1], v[i + 2]]);
  } else {
    const n = buf.readUInt32LE(80);
    for (let i = 0; i < n && 84 + i * 50 + 50 <= buf.length; i++) {
      const o = 84 + i * 50 + 12;
      const p = (k) => [buf.readFloatLE(o + k * 12), buf.readFloatLE(o + k * 12 + 4), buf.readFloatLE(o + k * 12 + 8)];
      tris.push([p(0), p(1), p(2)]);
    }
  }
  return tris;
}

function render(tris, size = 256) {
  // isometric view: rotate 45 deg around Z, tilt 35 deg
  const a = Math.PI / 4, b = (35 * Math.PI) / 180;
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
  const P = tris.map((t) => t.map(([x, y, z]) => {
    const x1 = x * ca - y * sa, y1 = x * sa + y * ca;
    return [x1, -(z * cb - y1 * sb), y1 * cb + z * sb]; // screen x, screen y (down), depth (bigger = nearer)
  }));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const t of P) for (const [x, y] of t) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const scale = (size * 0.86) / Math.max(maxX - minX, maxY - minY, 1e-6);
  const ox = (size - (maxX - minX) * scale) / 2, oy = (size - (maxY - minY) * scale) / 2;
  const zbuf = new Float32Array(size * size).fill(-Infinity);
  const rgba = Buffer.alloc(size * size * 4); // transparent background
  const L = [-0.35, -0.55, 0.76]; // light from upper left, towards the viewer
  for (let k = 0; k < P.length; k++) {
    const [p0, p1, p2] = P[k].map(([x, y, z]) => [(x - minX) * scale + ox, (y - minY) * scale + oy, z]);
    // normal in screen space (y down) for lighting
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; } // two-sided
    const shade = 0.32 + 0.68 * Math.max(0, nx * L[0] + ny * L[1] + nz * L[2]);
    const r = Math.min(255, 70 + 180 * shade) | 0, g = Math.min(255, 150 * shade + 40) | 0, bl = Math.min(255, 40 * shade + 20) | 0; // warm orange
    const x0 = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0]))), x1 = Math.min(size - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])));
    const y0 = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1]))), y1 = Math.min(size - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])));
    const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
    if (Math.abs(area) < 1e-9) continue;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5;
        const w0 = ((p1[0] - px) * (p2[1] - py) - (p2[0] - px) * (p1[1] - py)) / area;
        const w1 = ((p2[0] - px) * (p0[1] - py) - (p0[0] - px) * (p2[1] - py)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * p0[2] + w1 * p1[2] + w2 * p2[2];
        const i = y * size + x;
        if (z <= zbuf[i]) continue;
        zbuf[i] = z;
        rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = bl; rgba[i * 4 + 3] = 255;
      }
    }
  }
  return rgba;
}

function stlToPng(stlPath, pngPath, size = 256) {
  const tris = readStl(fs.readFileSync(stlPath));
  if (!tris.length) return Promise.reject(new Error('STL rỗng'));
  const rgba = render(tris, size);
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${size}x${size}`, '-i', 'pipe:0', '-frames:v', '1', '-y', pngPath]);
    ff.on('error', reject);
    ff.on('close', (c) => (c === 0 ? resolve(pngPath) : reject(new Error('ffmpeg ' + c))));
    ff.stdin.on('error', () => {});
    ff.stdin.end(rgba);
  });
}

module.exports = { stlToPng, readStl, render };
