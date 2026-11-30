// HMS / print error descriptions for the P2S (model prefix 22E).
// English text comes from Bambu Studio's public database; a rule table adds a short
// Vietnamese explanation for the common situations.
'use strict';
const fs = require('fs');

const DB_URL = 'https://raw.githubusercontent.com/bambulab/BambuStudio/master/resources/hms/hms_en_22E.json';

// first two hex digits of the HMS "attr" = module
const MODULES = { '03': 'Đầu in / máy in', '05': 'Hệ thống / mainboard', '07': 'AMS', '0C': 'Camera / AI giám sát', '12': 'AMS Lite', '18': 'AMS HT / AMS 2' };

// order matters: first match wins
const RULES = [
  [/run(s)? out|ran out|has been used up|filament is used up/i, 'Hết nhựa. Nạp cuộn nhựa mới (hoặc chọn khay khác) rồi bấm Tiếp tục trên máy in.'],
  [/(camera|lidar)[^.]*(fail|abnormal|disabled|error|timeout|timed out|disconnected)/i, 'Lỗi camera / cảm biến. Một số tính năng AI có thể bị tắt; thử khởi động lại máy in.'],
  [/calibration[^.]*(fail|timed? ?out)/i, 'Quá trình hiệu chỉnh thất bại.'],
  [/(detected|possible|suspected) spaghetti|spaghetti[^.]*(detected|defect)/i, 'AI phát hiện "mì sợi": vật in có thể đã bung khỏi bàn hoặc nhựa bị rối. Hãy xem camera.'],
  [/(detected|detects)[^.]*clump|clump[^.]*detected/i, 'Phát hiện nhựa vón cục quanh đầu phun. Kiểm tra và làm sạch đầu phun.'],
  [/first layer/i, 'Phát hiện lỗi ở lớp in đầu tiên. Kiểm tra độ bám bàn và vệ sinh bàn in.'],
  [/foreign object|objects? (left )?on the (heat)?bed|bed is not empty/i, 'Có vật lạ trên bàn in. Dọn bàn trước khi in.'],
  [/heatbed|heat bed|bed temperature/i, 'Lỗi bàn nhiệt (nhiệt độ hoặc mạch điều khiển).'],
  [/nozzle temperature|hotend temperature|extruder[^.]*temperature/i, 'Nhiệt độ đầu phun bất thường.'],
  [/chamber temperature/i, 'Nhiệt độ buồng in bất thường.'],
  [/plate marker|print plate|build plate|print sheet|build sheet/i, 'Không nhận được bàn in hoặc sai loại bàn in. Kiểm tra bàn in đặt đúng vị trí.'],
  [/entangled|tangled|stuck spool|spool is stuck/i, 'Nhựa bị rối hoặc cuộn nhựa bị kẹt. Kiểm tra cuộn nhựa và đường ống.'],
  [/pull back|failed to retract/i, 'AMS không rút được nhựa về. Có thể cuộn nhựa bị kẹt hoặc đầu nhựa bị mắc trong ống.'],
  [/failed to (feed|send out)|unable to feed|failed to extrude|extruding abnormally/i, 'Không đẩy được nhựa vào đầu in. Cắt phẳng đầu sợi nhựa, nạp lại và kiểm tra ống PTFE.'],
  [/clog/i, 'Có thể bị tắc đầu phun hoặc bộ đùn nhựa.'],
  [/filament[^.]*broken|broken[^.]*filament|broken inside/i, 'Sợi nhựa có thể đã bị gãy bên trong đường dẫn hoặc bộ đùn.'],
  [/cutter|cutting|blade/i, 'Lỗi dao cắt nhựa.'],
  [/door is open|door (was |is )?opened|cover is (open|detached)|top cover/i, 'Cửa hoặc nắp máy in đang mở.'],
  [/humidity|damp|moist/i, 'Độ ẩm trong AMS cao. Nên sấy nhựa.'],
  [/\bfan\b/i, 'Quạt hoạt động bất thường. Kiểm tra quạt có bị kẹt hoặc bám bụi không.'],
  [/micro ?sd|sd card|storage|internal memory/i, 'Lỗi thẻ nhớ / bộ nhớ của máy in.'],
  [/purge|waste|chute/i, 'Máng xả nhựa thải bị đầy hoặc tắc.'],
  [/power (loss|failure|outage)/i, 'Máy in vừa bị mất điện.'],
  [/homing/i, 'Lỗi khi về gốc trục. Kiểm tra không có vật cản đầu in.'],
  [/motor|overload/i, 'Động cơ bị quá tải hoặc lỗi.'],
  [/upgrad|firmware/i, 'Liên quan đến cập nhật firmware.'],
  [/clump/i, 'Liên quan đến phát hiện nhựa vón cục ở đầu phun.'],
  [/AMS/i, 'Lỗi liên quan đến AMS.'],
];

class Hms {
  constructor(cacheFile) {
    this.cacheFile = cacheFile;
    this.hms = new Map();
    this.err = new Map();
    this.load();
    this.refresh(false);
    setInterval(() => this.refresh(true), 7 * 86400e3).unref();
  }

  load() {
    if (!fs.existsSync(this.cacheFile)) return;
    try {
      const d = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')).data;
      this.hms = new Map((d.device_hms.en || []).map((x) => [x.ecode.toUpperCase(), x.intro]));
      this.err = new Map((d.device_error.en || []).map((x) => [x.ecode.toUpperCase(), x.intro]));
    } catch (e) {
      console.error('HMS db load failed:', e.message);
    }
  }

  async refresh(force) {
    if (!force && fs.existsSync(this.cacheFile) && Date.now() - fs.statSync(this.cacheFile).mtimeMs < 7 * 86400e3) return;
    try {
      const r = await fetch(DB_URL, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const txt = await r.text();
      JSON.parse(txt); // validate
      fs.writeFileSync(this.cacheFile, txt);
      this.load();
      console.log(`HMS db loaded: ${this.hms.size} HMS, ${this.err.size} error codes`);
    } catch (e) {
      console.error('HMS db download failed:', e.message);
    }
  }

  static vi(text) {
    for (const [re, vi] of RULES) if (re.test(text || '')) return vi;
    return '';
  }

  // attr, code: 32-bit numbers from the printer's "hms" array
  describeHms(attr, code) {
    const a = (attr >>> 0).toString(16).toUpperCase().padStart(8, '0');
    const c = (code >>> 0).toString(16).toUpperCase().padStart(8, '0');
    const ecode = a + c;
    const en = this.hms.get(ecode) || '';
    const label = `HMS_${a.slice(0, 4)}_${a.slice(4)}_${c.slice(0, 4)}_${c.slice(4)}`;
    return { code: label, module: MODULES[a.slice(0, 2)] || 'Khác', en, vi: Hms.vi(en) || (en ? '' : 'Mã chưa có trong cơ sở dữ liệu.') };
  }

  // print_error (mc_print_error_code style) as a number
  describeError(err) {
    if (!err) return null;
    const c = (err >>> 0).toString(16).toUpperCase().padStart(8, '0');
    const en = this.err.get(c) || '';
    return { code: `${c.slice(0, 4)}_${c.slice(4)}`, module: MODULES[c.slice(0, 2)] || 'Khác', en, vi: Hms.vi(en) || (en ? '' : 'Mã chưa có trong cơ sở dữ liệu.') };
  }

  // all current problems of a status object (firmware >= 1.3 sends "hmsl")
  describeStatus(p) {
    if (!p) return [];
    const out = [];
    const e = this.describeError(p.err);
    if (e) out.push(e);
    for (const [a, c] of p.hmsl || []) out.push(this.describeHms(parseInt(a, 16), parseInt(c, 16)));
    return out;
  }
}

module.exports = { Hms };
