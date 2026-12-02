// AI helpers through OpenRouter (any vision model the user picks in the web app):
//  - watch():  look at a camera frame during a print -> ok / warning / failure + suggested parameter changes
//  - advise(): recommend print settings for a file (material, geometry, the settings it was sliced with)
// The API key and model live in data/ai.json (never sent back to the browser).
'use strict';
const fs = require('fs');

const API = 'https://openrouter.ai/api/v1';
const TITLE = 'P2S Bridge';

const ISSUES = ['spaghetti', 'detached', 'layer_shift', 'blob', 'warping', 'stringing', 'under_extrusion', 'over_extrusion',
  'nozzle_clog', 'poor_adhesion', 'support_failure', 'curling', 'other'];
const CMDS = ['speed', 'nozzle_temp', 'bed_temp', 'part_fan', 'aux_fan', 'chamber_fan'];

// ---------------------------------------------------------------- JSON schemas (strict: every key required)
const WATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'confidence', 'visible', 'issues', 'summary', 'actions'],
  properties: {
    verdict: { type: 'string', enum: ['ok', 'warning', 'failure'] },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    visible: { type: 'boolean', description: 'false when the print cannot be judged from this frame (dark, blurred, toolhead in the way, too early)' },
    issues: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['type', 'detail'],
        properties: { type: { type: 'string', enum: ISSUES }, detail: { type: 'string' } } },
    },
    summary: { type: 'string' },
    actions: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['cmd', 'value', 'reason'],
        properties: { cmd: { type: 'string', enum: CMDS }, value: { type: 'number' }, reason: { type: 'string' } } },
    },
  },
};

const ADVISE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'risk', 'settings', 'warnings', 'runtime', 'slice'],
  properties: {
    summary: { type: 'string' },
    risk: { type: 'string', enum: ['low', 'medium', 'high'] },
    settings: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['name', 'current', 'recommended', 'reason'],
        properties: { name: { type: 'string' }, current: { type: 'string' }, recommended: { type: 'string' }, reason: { type: 'string' } } },
    },
    warnings: { type: 'array', items: { type: 'string' } },
    runtime: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['cmd', 'value', 'reason'],
        properties: { cmd: { type: 'string', enum: CMDS }, value: { type: 'number' }, reason: { type: 'string' } } },
    },
    slice: {
      type: 'object', additionalProperties: false, required: ['process', 'support', 'reason'],
      properties: { process: { type: 'string' }, support: { type: 'boolean' }, reason: { type: 'string' } },
    },
  },
};

// ---------------------------------------------------------------- prompts
const WATCH_SYSTEM = `You watch a Bambu Lab P2S 3D printer through its built-in chamber camera (wide angle, mounted top-left front, looking at the build plate) and decide whether the current print is failing.

You get: the live camera frame, usually the slicer's preview of the finished part (what it should look like), and the printer state (progress, layer, temperatures and targets, fan speeds in %, speed level 1 silent / 2 standard / 3 sport / 4 ludicrous, material).

Judge only what the frame shows. The part is still being built, so it is shorter than the preview: that is normal. Bambu purge lines at the front-left and a prime tower are normal. Glare, the toolhead hiding part of the print, and slight wisps of stringing are not failures.

verdict:
- "failure": the print is ruined or about to damage the printer if it continues: spaghetti / loose tangled filament, the part knocked over or detached from the plate, a large blob or filament wrapped around the nozzle, a clear layer shift, extrusion stopped (printing in the air).
- "warning": a defect that will get worse but the print can still be saved: corners lifting / warping, heavy stringing, curling overhangs, under-extrusion, poor first-layer adhesion, support starting to fail.
- "ok": nothing wrong that you can see.
confidence: how sure you are of the verdict from this single frame. Use "high" only when the defect is unmistakable. If the frame does not let you judge (dark, blurred, the print is too small to see, first layers), set visible=false, verdict "ok", confidence "low".

actions: only for "warning" (or a saveable early "failure"), parameter changes that address the cause and can be applied mid-print; leave empty when nothing helps. cmd and value:
- speed: speed level 1..4 (slowing down helps adhesion, curling, layer shifts, under-extrusion)
- nozzle_temp: target °C (small steps, ±5..10 from the current target; lower for stringing / blobs, higher for under-extrusion or weak layers)
- bed_temp: target °C (raise 5..10 for lifting corners on PLA/PETG/ABS; never above the material's range)
- part_fan / aux_fan / chamber_fan: % 0..100 (more part cooling for curling overhangs on PLA; less for ABS/ASA warping or layer splitting; the chamber fan exhausts heat)
Respect the material: ABS/ASA/PC/PA want little cooling and a warm chamber; PLA wants strong cooling and bed ≤ 65 °C; PETG medium cooling; TPU slow.

summary and every detail / reason: Vietnamese, short, plain words a hobbyist understands.`;

const ADVISE_SYSTEM = `You are an expert in FDM printing on the Bambu Lab P2S (enclosed CoreXY, 256×256×256 mm, hardened 0.4 mm nozzle by default, max nozzle 300 °C, bed 110 °C, no chamber heater: the chamber is warmed by the bed, cooled by an exhaust fan; AMS for up to 4 filaments; textured PEI plate by default).

You get a print job: the slicer preview image of the plate (when available), the materials and amounts, the estimated time, and the main settings it was sliced with (when it was sliced). Recommend the best settings for this material and this kind of model, and point out what is likely to fail.

- settings: the settings worth changing or checking (nozzle / bed temperature, first layer, speed, cooling, walls, infill, supports, brim, plate type, chamber / door…). "current" is the value in the file or "" when unknown; "recommended" is your value. List only what matters for this job, at most 10, most important first. When a setting is already good, leave it out.
- warnings: concrete risks for this job (tall thin part, large flat ABS part warping, overhangs, moisture-sensitive material, door open/closed, harvest not possible…). Short.
- runtime: changes the printer can apply during the print without re-slicing (cmd speed = level 1..4, nozzle_temp / bed_temp = °C, part_fan / aux_fan / chamber_fan = %). Only when they clearly help; usually empty.
- slice: when a list of process profiles is given, the best one by its exact name (else ""), whether supports are needed, and why.
- risk: overall chance of failure with the current settings.
All text in Vietnamese, short and practical.`;

class Ai {
  constructor(cfgFile, log) {
    this.cfgFile = cfgFile;
    this.log = log || (() => {});
    const saved = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
    this.cfg = Object.assign({
      key: '', model: '', enabled: false,   // watching during prints
      intervalMin: 5, autoPause: true, effort: 'low',
      spentUsd: 0, calls: 0,
    }, saved);
    this.models = null;
    this.modelsAt = 0;
  }

  save() { fs.writeFileSync(this.cfgFile, JSON.stringify(this.cfg, null, 2), { mode: 0o600 }); }

  ready() { return !!(this.cfg.key && this.cfg.model); }

  publicCfg() {
    const k = this.cfg.key;
    const { key, ...rest } = this.cfg;
    return { ...rest, hasKey: !!k, keyHint: k ? k.slice(0, 8) + '…' + k.slice(-4) : '' };
  }

  async update(b) {
    if (typeof b.key === 'string' && b.key.trim()) {
      const key = b.key.trim();
      const check = (u) => fetch(u, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
      let r = await check(`${API}/key`);
      if (r.status === 404) r = await check(`${API}/auth/key`);
      if (!r.ok) throw new Error('OpenRouter không nhận key này');
      this.cfg.key = key;
    }
    if (typeof b.model === 'string') this.cfg.model = b.model.trim().slice(0, 120);
    if (b.enabled !== undefined) this.cfg.enabled = !!b.enabled;
    if (b.autoPause !== undefined) this.cfg.autoPause = !!b.autoPause;
    if (b.intervalMin !== undefined) {
      const v = +b.intervalMin;
      if (!(v >= 2 && v <= 30)) throw new Error('Chu kỳ kiểm tra phải từ 2 đến 30 phút');
      this.cfg.intervalMin = v;
    }
    if (b.effort !== undefined && ['none', 'low', 'medium', 'high'].includes(b.effort)) this.cfg.effort = b.effort;
    if (b.resetSpent) { this.cfg.spentUsd = 0; this.cfg.calls = 0; }
    this.save();
    return this.publicCfg();
  }

  /** Vision models on OpenRouter with their price (USD per 1M tokens), cached for an hour. */
  async listModels() {
    if (this.models && Date.now() - this.modelsAt < 3600e3) return this.models;
    const r = await fetch(`${API}/models`, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('Không tải được danh sách model từ OpenRouter');
    const { data } = await r.json();
    this.models = data
      .filter((m) => (m.architecture?.input_modalities || []).includes('image') && !m.id.endsWith(':batch'))
      .map((m) => ({
        id: m.id, name: m.name,
        inPrice: +(m.pricing?.prompt || 0) * 1e6, outPrice: +(m.pricing?.completion || 0) * 1e6,
        structured: (m.supported_parameters || []).includes('structured_outputs'),
        reasoning: (m.supported_parameters || []).includes('reasoning'),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    this.modelsAt = Date.now();
    return this.models;
  }

  /** One chat completion that must return JSON matching `schema`. */
  async callJson(system, content, schema, name, maxTokens = 4000) {
    if (!this.ready()) throw new Error('Chưa cấu hình AI (key OpenRouter và model)');
    const info = (await this.listModels().catch(() => [])).find((m) => m.id === this.cfg.model);
    const body = {
      model: this.cfg.model,
      max_tokens: maxTokens,
      messages: [{ role: 'system', content: system }, { role: 'user', content }],
    };
    // strict JSON when the model supports it, otherwise ask for it in the prompt and parse leniently
    if (!info || info.structured) body.response_format = { type: 'json_schema', json_schema: { name, strict: true, schema } };
    else body.messages[0].content += `\n\nAnswer with one JSON object only, no other text, matching this JSON schema:\n${JSON.stringify(schema)}`;
    if (info?.reasoning && this.cfg.effort !== 'none') body.reasoning = { effort: this.cfg.effort };
    const t0 = Date.now();
    const r = await fetch(`${API}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.cfg.key}`, 'Content-Type': 'application/json', 'X-Title': TITLE },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error('OpenRouter: ' + (j.error?.message || r.statusText));
    const choice = j.choices?.[0];
    const text = choice?.message?.content || '';
    // usage.cost is reported by OpenRouter in USD; fall back to the listed price
    const u = j.usage || {};
    const cost = typeof u.cost === 'number' ? u.cost
      : info ? ((u.prompt_tokens || 0) * info.inPrice + (u.completion_tokens || 0) * info.outPrice) / 1e6 : 0;
    this.cfg.spentUsd = +(this.cfg.spentUsd + cost).toFixed(6);
    this.cfg.calls++;
    this.save();
    const parsed = parseJson(text);
    if (!parsed) throw new Error(choice?.finish_reason === 'length' ? 'AI trả lời bị cắt (quá dài)' : 'AI không trả về JSON hợp lệ');
    return { data: parsed, cost, ms: Date.now() - t0, model: j.model || this.cfg.model };
  }

  /**
   * Judge one camera frame. ctx: { frame: Buffer(jpeg), preview: Buffer(png)|null, state: {...} }.
   */
  async watch({ frame, preview, state, previous }) {
    const content = [{ type: 'text', text: 'Camera frame now:' }, img(frame, 'image/jpeg')];
    if (preview) content.push({ type: 'text', text: 'Slicer preview of the finished part on the plate:' }, img(preview, 'image/png'));
    content.push({ type: 'text', text: 'Printer state:\n' + JSON.stringify(state, null, 1) + (previous ? `\nPrevious check (${previous.ago} min ago): ${previous.verdict} - ${previous.summary}` : '') });
    const r = await this.callJson(WATCH_SYSTEM, content, WATCH_SCHEMA, 'print_check', 3000);
    return { ...r, data: normWatch(r.data) };
  }

  async advise({ job, preview, profiles }) {
    const content = [];
    if (preview) content.push({ type: 'text', text: 'Slicer preview of the plate:' }, img(preview, 'image/png'));
    content.push({ type: 'text', text: 'Print job:\n' + JSON.stringify(job, null, 1) + (profiles && profiles.length ? `\n\nAvailable process profiles for slicing:\n${profiles.join('\n')}` : '') });
    const r = await this.callJson(ADVISE_SYSTEM, content, ADVISE_SCHEMA, 'print_advice', 6000);
    const d = r.data;
    return { ...r, data: {
      summary: String(d.summary || ''), risk: ['low', 'medium', 'high'].includes(d.risk) ? d.risk : 'medium',
      settings: arr(d.settings).slice(0, 12).map((s) => ({ name: String(s.name || ''), current: String(s.current ?? ''), recommended: String(s.recommended ?? ''), reason: String(s.reason || '') })),
      warnings: arr(d.warnings).map(String).slice(0, 8),
      runtime: arr(d.runtime).filter((a) => CMDS.includes(a.cmd) && Number.isFinite(+a.value)).map((a) => ({ cmd: a.cmd, value: +a.value, reason: String(a.reason || '') })),
      slice: { process: String(d.slice?.process || ''), support: !!d.slice?.support, reason: String(d.slice?.reason || '') },
    } };
  }
}

const img = (buf, type) => ({ type: 'image_url', image_url: { url: `data:${type};base64,${buf.toString('base64')}` } });
const arr = (x) => (Array.isArray(x) ? x : []);

function parseJson(text) {
  try { return JSON.parse(text); } catch {}
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) try { return JSON.parse(text.slice(a, b + 1)); } catch {}
  return null;
}

function normWatch(d) {
  return {
    verdict: ['ok', 'warning', 'failure'].includes(d.verdict) ? d.verdict : 'ok',
    confidence: ['low', 'medium', 'high'].includes(d.confidence) ? d.confidence : 'low',
    visible: d.visible !== false,
    issues: arr(d.issues).map((i) => ({ type: ISSUES.includes(i.type) ? i.type : 'other', detail: String(i.detail || '') })).slice(0, 6),
    summary: String(d.summary || ''),
    actions: arr(d.actions).filter((a) => CMDS.includes(a.cmd) && Number.isFinite(+a.value)).map((a) => ({ cmd: a.cmd, value: +a.value, reason: String(a.reason || '') })).slice(0, 4),
  };
}

const ISSUE_VN = { spaghetti: 'Rối sợi', detached: 'Vật bong khỏi bàn', layer_shift: 'Lệch lớp', blob: 'Cục nhựa bám đầu phun', warping: 'Cong vênh',
  stringing: 'Kéo sợi', under_extrusion: 'Thiếu nhựa', over_extrusion: 'Thừa nhựa', nozzle_clog: 'Tắc đầu phun', poor_adhesion: 'Bám bàn kém',
  support_failure: 'Support hỏng', curling: 'Mép cong lên', other: 'Khác' };
const CMD_VN = { speed: 'Tốc độ', nozzle_temp: 'Nhiệt đầu phun', bed_temp: 'Nhiệt bàn', part_fan: 'Quạt làm mát', aux_fan: 'Quạt phụ', chamber_fan: 'Quạt buồng' };
const SPEED_VN = ['', 'Im lặng', 'Tiêu chuẩn', 'Thể thao', 'Tốc độ cao'];
function actionText(a) {
  if (a.cmd === 'speed') return `${CMD_VN.speed}: ${SPEED_VN[a.value] || a.value}`;
  if (a.cmd.endsWith('_temp')) return `${CMD_VN[a.cmd]}: ${a.value}°C`;
  return `${CMD_VN[a.cmd]}: ${a.value}%`;
}

module.exports = { Ai, ISSUE_VN, CMD_VN, actionText, CMDS };
