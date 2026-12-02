// Telegram bot: send messages/photos, long-poll for commands from the owner's chat.
'use strict';
const fs = require('fs');

class Telegram {
  constructor(cfgFile, onCommand) {
    this.cfgFile = cfgFile;
    this.onCommand = onCommand;
    this.onCallback = null; // set by the server: async (data) => answer text
    const defEvents = { start: true, finish: true, failed: true, pause: true, resume: false, hms: true, offline: true, upload: true, humidity: true, ai: true };
    const saved = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
    this.cfg = Object.assign({ token: '', chatId: '', enabled: true }, saved);
    this.cfg.events = Object.assign({}, defEvents, saved.events || {});
    this.offset = 0;
    this.polling = false;
    this.pollGen = 0;
    this.startPolling();
  }

  save() {
    fs.writeFileSync(this.cfgFile, JSON.stringify(this.cfg, null, 2), { mode: 0o600 });
  }

  // What the web app may see (never the token itself)
  publicCfg() {
    const t = this.cfg.token;
    return {
      hasToken: !!t,
      tokenHint: t ? t.slice(0, 6) + '…' + t.slice(-4) : '',
      chatId: this.cfg.chatId,
      enabled: this.cfg.enabled,
      events: this.cfg.events,
      botName: this.botName || '',
    };
  }

  async update(patch) {
    if (typeof patch.token === 'string' && patch.token.trim()) {
      const token = patch.token.trim();
      if (!/^\d+:[\w-]{30,}$/.test(token)) throw new Error('Token không đúng định dạng (vd: 123456:ABC-xyz...)');
      const me = await this.call('getMe', {}, token);
      this.botName = me.username;
      this.cfg.token = token;
      this.offset = 0;
    }
    if (patch.chatId !== undefined) this.cfg.chatId = String(patch.chatId).trim();
    if (patch.enabled !== undefined) this.cfg.enabled = !!patch.enabled;
    if (patch.events && typeof patch.events === 'object') {
      for (const k of Object.keys(this.cfg.events)) if (k in patch.events) this.cfg.events[k] = !!patch.events[k];
    }
    this.save();
    this.startPolling();
    return this.publicCfg();
  }

  async call(method, params = {}, token = this.cfg.token) {
    if (!token) throw new Error('Chưa cấu hình bot token');
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 70000 : 20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error('Telegram: ' + (j.description || r.status));
    return j.result;
  }

  ready() {
    return !!(this.cfg.token && this.cfg.chatId);
  }

  // event = key in cfg.events (or null to always send)
  async notify(event, html, photoPath, buttons) {
    if (!this.ready() || !this.cfg.enabled) return false;
    if (event && !this.cfg.events[event]) return false;
    try {
      if (photoPath && fs.existsSync(photoPath) && html.length <= 1000) await this.sendPhoto(html, photoPath, this.cfg.chatId, buttons);
      else {
        if (photoPath && fs.existsSync(photoPath)) await this.sendPhoto('', photoPath).catch(() => {});
        await this.send(html, this.cfg.chatId, buttons);
      }
      return true;
    } catch (e) {
      console.error('telegram notify failed:', e.message);
      return false;
    }
  }

  send(html, chatId = this.cfg.chatId, buttons) {
    const p = { chat_id: chatId, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true } };
    if (buttons) p.reply_markup = { inline_keyboard: buttons };
    return this.call('sendMessage', p);
  }

  // buttons: [[{ text, callback_data }]]
  sendButtons(html, buttons) {
    if (!this.ready() || !this.cfg.enabled) return Promise.resolve(false);
    return this.call('sendMessage', { chat_id: this.cfg.chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true,
      reply_markup: { inline_keyboard: buttons } });
  }

  async sendPhoto(html, file, chatId = this.cfg.chatId, buttons) {
    const fd = new FormData();
    fd.append('chat_id', chatId);
    if (html) { fd.append('caption', html); fd.append('parse_mode', 'HTML'); }
    if (buttons) fd.append('reply_markup', JSON.stringify({ inline_keyboard: buttons }));
    const jpg = /\.jpe?g$/i.test(file);
    fd.append('photo', new Blob([fs.readFileSync(file)], { type: jpg ? 'image/jpeg' : 'image/png' }), jpg ? 'camera.jpg' : 'plate.png');
    const r = await fetch(`https://api.telegram.org/bot${this.cfg.token}/sendPhoto`, { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error('Telegram: ' + (j.description || r.status));
  }

  // Find the chat of whoever last wrote to the bot (used once during setup)
  async detectChat() {
    this.pollGen++; // stop the poll loop so getUpdates does not race
    await new Promise((r) => setTimeout(r, 300));
    try {
      const ups = await this.call('getUpdates', { timeout: 0, allowed_updates: ['message'] });
      const msgs = ups.map((u) => u.message).filter(Boolean);
      const chat = msgs.length ? msgs[msgs.length - 1].chat : this.lastChat;
      if (!chat) throw new Error('Chưa thấy tin nhắn nào. Hãy mở bot trên Telegram, bấm Start hoặc gửi 1 tin bất kỳ rồi thử lại.');
      const m = { chat };
      this.cfg.chatId = String(m.chat.id);
      this.save();
      if (ups.length) this.offset = ups[ups.length - 1].update_id + 1;
      return { chatId: this.cfg.chatId, name: [m.chat.first_name, m.chat.last_name].filter(Boolean).join(' ') || m.chat.title || m.chat.username || '' };
    } finally {
      this.startPolling(true);
    }
  }

  // command menu shown next to the message box in Telegram
  setCommands() {
    if (!this.cfg.token) return;
    this.call('setMyCommands', { commands: [
      { command: 'status', description: 'Trạng thái máy in' },
      { command: 'anh', description: 'Chụp ảnh camera' },
    ] }).catch(() => {});
  }

  startPolling(force = false) {
    if (!this.cfg.token) return;
    if (!this.commandsSet) { this.commandsSet = true; this.setCommands(); }
    if (this.polling && !force) return;
    const gen = ++this.pollGen;
    this.polling = true;
    const loop = async () => {
      while (gen === this.pollGen && this.cfg.token) {
        try {
          const ups = await this.call('getUpdates', { timeout: 50, offset: this.offset, allowed_updates: ['message', 'callback_query'] });
          if (gen !== this.pollGen) return;
          for (const u of ups) {
            this.offset = u.update_id + 1;
            const cq = u.callback_query;
            if (cq) {
              if (!this.cfg.chatId || String(cq.message?.chat?.id) !== String(this.cfg.chatId)) continue;
              let answer = '';
              try { answer = this.onCallback ? (await this.onCallback(cq.data)) || '' : ''; } catch (e) { answer = '⚠ ' + e.message; }
              await this.call('answerCallbackQuery', { callback_query_id: cq.id, text: answer.slice(0, 190) }).catch(() => {});
              if (answer) await this.send(esc(answer)).catch(() => {});
              continue;
            }
            const m = u.message;
            if (!m || !m.text) continue;
            // remember who wrote last, so "Liên kết chat" works even after this loop consumed the update
            this.lastChat = m.chat;
            // only the configured owner chat may use commands
            if (!this.cfg.chatId || String(m.chat.id) !== String(this.cfg.chatId)) continue;
            const cmd = m.text.trim().split(/[\s@]/)[0].toLowerCase();
            try {
              await this.onCommand(cmd, m);
            } catch (e) {
              await this.send('⚠ ' + esc(e.message)).catch(() => {});
            }
          }
        } catch (e) {
          if (gen !== this.pollGen) return;
          await new Promise((r) => setTimeout(r, 10000));
        }
      }
    };
    loop().finally(() => { if (gen === this.pollGen) this.polling = false; });
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

module.exports = { Telegram, esc };
