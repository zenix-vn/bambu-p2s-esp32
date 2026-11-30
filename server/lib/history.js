// Print history built from printer status transitions, plus simple statistics.
'use strict';
const fs = require('fs');
const crypto = require('crypto');

class History {
  constructor(file, { metaFor }) {
    this.file = file;
    this.metaFor = metaFor; // (task, plate) => { fileId, plateInfo } | null
    const d = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    this.items = d.items || [];   // newest first
    this.current = d.current || null;
    this.prev = null;
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify({ items: this.items.slice(0, 1000), current: this.current }));
  }

  plateOf(p) {
    const m = String(p.file || '').match(/plate_(\d+)\.gcode/);
    return m ? +m[1] : 1;
  }

  // returns the record that was just closed (or null)
  onStatus(p) {
    if (!p || !p.have || !p.online || !p.state) return null;
    const prev = this.prev;
    this.prev = p.state;
    if (!prev) {
      // after a server restart: forget a stale open record if the printer is no longer printing
      if (this.current && !['RUNNING', 'PAUSE', 'PREPARE'].includes(p.state)) this.close(p, p.state === 'FINISH' ? 'ok' : 'failed');
      // a print already running when we started watching: open a record with an estimated start time
      if (!this.current && (p.state === 'RUNNING' || p.state === 'PAUSE') && p.pct > 0 && p.pct < 100 && p.remain > 0) {
        const elapsedMin = (p.remain * p.pct) / (100 - p.pct);
        this.open(p, Date.now() - elapsedMin * 60e3);
        this.current.estimatedStart = true;
        this.save();
      }
      return null;
    }
    if (p.state === prev) {
      if (this.current) { this.current.pct = p.pct; this.current.layer = p.layer; this.current.layers = p.layers; }
      return null;
    }
    if (p.state === 'RUNNING' && prev !== 'PAUSE' && !this.current) {
      this.open(p, Date.now());
      this.save();
    } else if (p.state === 'PAUSE' && this.current) {
      this.current.pauses++;
    } else if (p.state === 'FINISH' && this.current) {
      return this.close(p, 'ok');
    } else if (p.state === 'FAILED' && this.current) {
      return this.close(p, 'failed');
    }
    return null;
  }

  open(p, startAt) {
    const plate = this.plateOf(p);
    const m = this.metaFor(p.task, plate);
    this.current = {
      id: crypto.randomBytes(5).toString('hex'),
      task: p.task || '(không tên)',
      plate,
      startAt,
      fileId: m ? m.fileId : null,
      hasThumb: !!(m && m.hasThumb),
      plannedMin: m && m.plate ? Math.round(m.plate.prediction / 60) : 0,
      weight: m && m.plate ? m.plate.weight : 0,
      filaments: m && m.plate ? m.plate.filaments.map((f) => ({ type: f.type, color: f.color, g: f.used_g })) : [],
      pauses: 0,
    };
  }

  close(p, result) {
    const c = this.current;
    this.current = null;
    if (!c) return null;
    c.endAt = Date.now();
    c.minutes = Math.round((c.endAt - c.startAt) / 60e3);
    c.result = result;
    c.pct = result === 'ok' ? 100 : p.pct || c.pct || 0;
    c.layer = p.layer;
    c.layers = p.layers;
    c.err = p.err || 0;
    // filament actually used: full plate weight on success, proportional on failure
    c.usedG = c.weight ? Math.round(c.weight * (result === 'ok' ? 1 : (c.pct || 0) / 100) * 10) / 10 : 0;
    this.items.unshift(c);
    this.save();
    return c;
  }

  remove(id) {
    this.items = this.items.filter((x) => x.id !== id);
    this.save();
  }

  stats(pricePerKg) {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const sum = (list) => {
      const ok = list.filter((x) => x.result === 'ok').length;
      const g = list.reduce((s, x) => s + (x.usedG || 0), 0);
      return {
        prints: list.length,
        ok,
        failed: list.length - ok,
        successRate: list.length ? Math.round((ok / list.length) * 100) : 0,
        hours: Math.round(list.reduce((s, x) => s + (x.minutes || 0), 0) / 6) / 10,
        grams: Math.round(g),
        cost: Math.round((g / 1000) * (pricePerKg || 0)),
      };
    };
    // last 6 months for a small chart
    const months = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const a = d.getTime(), b = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
      const s = sum(this.items.filter((x) => x.endAt >= a && x.endAt < b));
      months.push({ label: `${d.getMonth() + 1}/${String(d.getFullYear()).slice(2)}`, ...s });
    }
    return { month: sum(this.items.filter((x) => x.endAt >= monthStart)), all: sum(this.items), months, current: this.current };
  }
}

module.exports = { History };
