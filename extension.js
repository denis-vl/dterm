'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const { Client } = require('ssh2');

const STATE_DIR = path.join(os.homedir(), '.devin', 'devin-ssh');
const SESSION_FILE = path.join(STATE_DIR, 'session.json');
const MAX_OUTPUT_CHARS = 200_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 300_000;

const ANSI_PATTERN = /[\u001b\u009b](?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()#;?][0-9;]*[@-~]|[@-Z\\-_])/g;

function stripAnsi(value) {
  return String(value).replace(ANSI_PATTERN, '').replace(/\r/g, '');
}

function normalizeTerminalText(data) {
  return String(data).replace(/\r?\n/g, '\r\n');
}

function expandHome(value) {
  if (!value) return value;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function errorText(error) {
  if (!error) return 'Unknown error';
  return error.message || String(error);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error('Request body is too large');
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function sendJson(res, statusCode, value) {
  const body = JSON.stringify(value);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, statusCode, value) {
  res.writeHead(statusCode, { 'content-type': 'text/html; charset=utf-8' });
  res.end(value);
}

class Transcript {
  constructor() {
    this.emitter = new vscode.EventEmitter();
    this.onDidWrite = this.emitter.event;
    this.raw = '';
  }

  write(data) {
    const text = String(data);
    this.emitter.fire(normalizeTerminalText(text));
    this.raw += text;
    if (this.raw.length > MAX_TRANSCRIPT_CHARS) {
      this.raw = this.raw.slice(this.raw.length - MAX_TRANSCRIPT_CHARS);
    }
    this.onData?.(text);
  }

  tail(chars = 20_000) {
    const limit = Math.max(1, Math.min(Number(chars) || 20_000, MAX_TRANSCRIPT_CHARS));
    return this.raw.slice(-limit);
  }

  line(data = '') {
    this.write(`[2K\r${data}\r\n`);
  }

  dispose() {
    this.emitter.dispose();
  }
}

// Minimal telnet (RFC 854) option negotiation: accepts SGA/ECHO, answers
// TTYPE, reports window size via NAWS, refuses everything else.
class TelnetFilter {
  static IAC = 255;
  static SE = 240;
  static SB = 250;
  static WILL = 251;
  static DO = 253;
  static DONT = 254;
  static WONT = 252;

  constructor(socket, getSize) {
    this.socket = socket;
    this.getSize = getSize;
    this.buf = Buffer.alloc(0);
    this.nawsEnabled = false;
  }

  respond(...bytes) {
    try { this.socket.write(Buffer.from([TelnetFilter.IAC, ...bytes])); } catch {}
  }

  sendNaws() {
    if (!this.nawsEnabled) return;
    const { cols, rows } = this.getSize();
    this.socket.write(Buffer.from([
      TelnetFilter.IAC, TelnetFilter.SB, 31,
      cols >> 8, cols & 0xff, rows >> 8, rows & 0xff,
      TelnetFilter.IAC, TelnetFilter.SE,
    ]));
  }

  negotiate(cmd, opt) {
    const { WILL, WONT, DO, DONT } = TelnetFilter;
    if (cmd === DO) {
      if (opt === 3 || opt === 24) this.respond(WILL, opt);                 // SGA, TTYPE
      else if (opt === 31) { this.nawsEnabled = true; this.respond(WILL, opt); this.sendNaws(); }
      else this.respond(WONT, opt);
    } else if (cmd === WILL) {
      this.respond(opt === 1 || opt === 3 ? DO : DONT, opt);               // ECHO, SGA
    }
  }

  feed(chunk) {
    const data = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.buf = Buffer.alloc(0);
    const { IAC, SE, SB } = TelnetFilter;
    const out = [];
    let i = 0;
    while (i < data.length) {
      if (data[i] !== IAC) { out.push(data[i]); i++; continue; }
      if (i + 1 >= data.length) { this.buf = data.slice(i); break; }
      const cmd = data[i + 1];
      if (cmd === IAC) { out.push(IAC); i += 2; continue; }
      if (cmd === SB) {
        let end = -1;
        for (let j = i + 2; j + 1 < data.length; j++) {
          if (data[j] === IAC && data[j + 1] === SE) { end = j; break; }
        }
        if (end === -1) { this.buf = data.slice(i); break; }
        const sub = data.slice(i + 2, end);
        if (sub[0] === 24 && sub[1] === 1) {                               // TTYPE SEND
          this.socket.write(Buffer.concat([
            Buffer.from([IAC, SB, 24, 0]), Buffer.from('xterm-256color'), Buffer.from([IAC, SE]),
          ]));
        }
        i = end + 2;
        continue;
      }
      if (cmd >= 251 && cmd <= 254) {
        if (i + 2 >= data.length) { this.buf = data.slice(i); break; }
        this.negotiate(cmd, data[i + 2]);
        i += 3;
        continue;
      }
      i += 2;
    }
    return Buffer.from(out);
  }
}

function buildTerminalHtml(webview, extensionUri, nonce) {
  const asset = (...parts) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...parts));
  const xtermJs = asset('node_modules', '@xterm', 'xterm', 'lib', 'xterm.js');
  const xtermCss = asset('node_modules', '@xterm', 'xterm', 'css', 'xterm.css');
  const fitJs = asset('node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js');
  const linksJs = asset('node_modules', '@xterm', 'addon-web-links', 'lib', 'addon-web-links.js');
  const searchJs = asset('node_modules', '@xterm', 'addon-search', 'lib', 'addon-search.js');
  const iosevka = (w) => asset('assets', 'fonts', `iosevka-latin-${w}-normal.woff2`);
  const jbm = (w) => asset('assets', 'fonts', `jetbrains-mono-latin-${w}-normal.woff2`);
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;">
<link rel="stylesheet" href="${xtermCss}">
<style>
  @font-face { font-family:'DevinIosevka'; font-weight:400; src:url('${iosevka(400)}') format('woff2'); }
  @font-face { font-family:'DevinIosevka'; font-weight:700; src:url('${iosevka(700)}') format('woff2'); }
  @font-face { font-family:'DevinJBM'; font-weight:400; src:url('${jbm(400)}') format('woff2'); }
  @font-face { font-family:'DevinJBM'; font-weight:700; src:url('${jbm(700)}') format('woff2'); }
  html, body { margin:0; padding:0; height:100%; background:var(--bg,#282a36); overflow:hidden; }
  #bar { display:flex; align-items:center; gap:8px; padding:4px 12px; height:26px;
         background:var(--barbg,#21222c); color:var(--dim,#6272a4); border-bottom:1px solid var(--border,#44475a);
         font:12px/1.4 -apple-system,"Segoe UI",sans-serif; user-select:none; }
  #bar .title { color:var(--text,#f8f8f2); font-weight:600; }
  #bar .state { color:var(--ok,#50fa7b); }
  #bar .state.down { color:var(--err,#ff5555); }
  #bar button, #bar select { background:var(--btn,#44475a); color:var(--text,#f8f8f2); border:1px solid var(--border,#6272a4);
                border-radius:4px; padding:1px 6px; font:inherit; cursor:pointer; }
  #bar button:hover { filter:brightness(1.25); }
  #search { display:none; margin-left:auto; align-items:center; gap:4px; }
  #search input { background:var(--bg,#282a36); color:var(--text,#f8f8f2); border:1px solid var(--border,#6272a4);
                  border-radius:4px; padding:1px 6px; font:inherit; width:180px; }
  #term { position:absolute; top:35px; bottom:0; left:0; right:0; padding:6px; }
  #term .xterm { height:100%; }
  #act { color:var(--dim,#6272a4); max-width:40%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  #feed { position:absolute; left:0; right:0; bottom:0; height:160px; display:none; overflow-y:auto;
          background:var(--barbg,#21222c); border-top:1px solid var(--border,#44475a);
          font:11px/1.45 Consolas,monospace; padding:4px 10px; color:var(--dim,#6272a4); box-sizing:border-box; }
  #feed div { white-space:pre-wrap; word-break:break-all; }
  #feed .t { opacity:.5; margin-right:8px; }
  #feed .err { color:var(--err,#ff5555); }
  #feed .ok { color:var(--ok,#50fa7b); }
  #conn { position:absolute; inset:35px 0 0 0; display:none; align-items:center; justify-content:center;
          background:color-mix(in srgb, var(--bg,#282a36) 78%, transparent); z-index:5; }
  #conn .card { display:flex; flex-direction:column; gap:10px; width:280px; padding:18px;
                background:var(--barbg,#21222c); border:1px solid var(--border,#44475a); border-radius:8px;
                font:12px/1.4 -apple-system,"Segoe UI",sans-serif; color:var(--text,#f8f8f2); }
  #conn .cap { font-weight:600; font-size:13px; }
  #conn input, #conn select { background:var(--bg,#282a36); color:var(--text,#f8f8f2);
                border:1px solid var(--border,#6272a4); border-radius:4px; padding:6px 8px; font:inherit; }
  #conn input:focus, #conn select:focus { outline:1px solid var(--ok,#50fa7b); }
  #conn button { background:var(--ok,#50fa7b); color:#111; border:0; border-radius:4px;
                padding:6px 8px; font:inherit; font-weight:600; cursor:pointer; }
  #conn button:disabled { opacity:.5; cursor:default; }
  #conn .toggle { color:var(--dim,#6272a4); cursor:pointer; font-size:11px; user-select:none; width:fit-content; }
  #conn .toggle:hover { color:var(--text,#f8f8f2); }
  #conn .row { display:flex; gap:6px; }
  #conn .row input { flex:1; min-width:0; }
  #conn #browse { flex:0 0 auto; width:30px; padding:0; }
  #sshFields, #keyFields { display:flex; flex-direction:column; gap:10px; }
  #conn .hint { color:var(--dim,#6272a4); font-size:11px; }
  #connErr { color:var(--err,#ff5555); min-height:14px; font-size:11px; }
</style></head><body>
<div id="bar">
  <span class="title">dTerm</span>
  <span class="state" id="state">connecting…</span>
  <span id="act"></span>
  <select id="themeSel" title="Color theme"></select>
  <select id="fontSel" title="Font"></select>
  <select id="spaceSel" title="Letter spacing (px)"></select>
  <button id="fsDown" title="Font size -">A&#8722;</button>
  <button id="fsUp" title="Font size +">A+</button>
  <button id="feedBtn" title="Agent activity feed">&#9656; activity</button>
  <span id="search">
    <input id="q" placeholder="Search scrollback (Ctrl+Shift+F)">
    <button id="prev" title="Previous">&#8593;</button>
    <button id="next" title="Next">&#8595;</button>
  </span>
</div>
<div id="term"></div>
<div id="conn">
  <div class="card">
    <div class="cap">Connect to host</div>
    <input id="host" placeholder="host or user@host[:port]" spellcheck="false" autocomplete="off">
    <select id="proto">
      <option value="ssh">ssh</option>
      <option value="telnet">telnet</option>
    </select>
    <div id="authToggle" class="toggle">▸ auth</div>
    <div id="sshFields" style="display:none">
      <input id="user" placeholder="username (optional if in host)" spellcheck="false" autocomplete="off">
      <select id="auth">
        <option value="agent">SSH agent / Pageant</option>
        <option value="key">Private key file</option>
        <option value="password">Password</option>
      </select>
      <div id="keyFields">
        <div class="row">
          <input id="keyPath" placeholder="private key path (~/.ssh/id_ed25519)" spellcheck="false" autocomplete="off">
          <button id="browse" title="Browse…">…</button>
        </div>
        <input id="passphrase" type="password" placeholder="key passphrase (if encrypted)" autocomplete="off">
      </div>
      <input id="password" type="password" placeholder="password" autocomplete="off">
    </div>
    <button id="connGo">Connect</button>
    <div id="connErr"></div>
    <div class="hint" id="connHint">telnet logs in inside the terminal.</div>
  </div>
</div>
<div id="feed"></div>
<script nonce="${nonce}" src="${xtermJs}"></script>
<script nonce="${nonce}" src="${fitJs}"></script>
<script nonce="${nonce}" src="${linksJs}"></script>
<script nonce="${nonce}" src="${searchJs}"></script>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const post = (m) => vscode.postMessage(m);

  const THEMES = {
    'Dracula': {
      ui: { bg:'#282a36', barbg:'#21222c', border:'#44475a', dim:'#6272a4', text:'#f8f8f2', ok:'#50fa7b', err:'#ff5555', btn:'#44475a' },
      term: { background:'#282a36', foreground:'#f8f8f2', cursor:'#f8f8f2', cursorAccent:'#282a36', selectionBackground:'#44475a',
        black:'#21222c', red:'#ff5555', green:'#50fa7b', yellow:'#f1fa8c', blue:'#bd93f9', magenta:'#ff79c6', cyan:'#8be9fd', white:'#f8f8f2',
        brightBlack:'#6272a4', brightRed:'#ff6e6e', brightGreen:'#69ff94', brightYellow:'#ffffa5', brightBlue:'#d6acff', brightMagenta:'#ff92df', brightCyan:'#a4ffff', brightWhite:'#ffffff' } },
    'Catppuccin Mocha': {
      ui: { bg:'#1e1e2e', barbg:'#181825', border:'#45475a', dim:'#6c7086', text:'#cdd6f4', ok:'#a6e3a1', err:'#f38ba8', btn:'#45475a' },
      term: { background:'#1e1e2e', foreground:'#cdd6f4', cursor:'#f5e0dc', cursorAccent:'#1e1e2e', selectionBackground:'#585b70',
        black:'#45475a', red:'#f38ba8', green:'#a6e3a1', yellow:'#f9e2af', blue:'#89b4fa', magenta:'#f5c2e7', cyan:'#94e2d5', white:'#bac2de',
        brightBlack:'#585b70', brightRed:'#f38ba8', brightGreen:'#a6e3a1', brightYellow:'#f9e2af', brightBlue:'#89b4fa', brightMagenta:'#f5c2e7', brightCyan:'#94e2d5', brightWhite:'#a6adc8' } },
    'Tokyo Night': {
      ui: { bg:'#1a1b26', barbg:'#16161e', border:'#414868', dim:'#565f89', text:'#c0caf5', ok:'#9ece6a', err:'#f7768e', btn:'#414868' },
      term: { background:'#1a1b26', foreground:'#c0caf5', cursor:'#c0caf5', cursorAccent:'#1a1b26', selectionBackground:'#33467c',
        black:'#15161e', red:'#f7768e', green:'#9ece6a', yellow:'#e0af68', blue:'#7aa2f7', magenta:'#bb9af7', cyan:'#7dcfff', white:'#a9b1d6',
        brightBlack:'#414868', brightRed:'#f7768e', brightGreen:'#9ece6a', brightYellow:'#e0af68', brightBlue:'#7aa2f7', brightMagenta:'#bb9af7', brightCyan:'#7dcfff', brightWhite:'#c0caf5' } },
    'Solarized Dark': {
      ui: { bg:'#002b36', barbg:'#073642', border:'#586e75', dim:'#657b83', text:'#93a1a1', ok:'#859900', err:'#dc322f', btn:'#073642' },
      term: { background:'#002b36', foreground:'#839496', cursor:'#93a1a1', cursorAccent:'#002b36', selectionBackground:'#073642',
        black:'#073642', red:'#dc322f', green:'#859900', yellow:'#b58900', blue:'#268bd2', magenta:'#d33682', cyan:'#2aa198', white:'#eee8d5',
        brightBlack:'#002b36', brightRed:'#cb4b16', brightGreen:'#586e75', brightYellow:'#657b83', brightBlue:'#839496', brightMagenta:'#6c71c4', brightCyan:'#93a1a1', brightWhite:'#fdf6e3' } },
    'Gruvbox Dark': {
      ui: { bg:'#282828', barbg:'#1d2021', border:'#504945', dim:'#928374', text:'#ebdbb2', ok:'#b8bb26', err:'#fb4934', btn:'#504945' },
      term: { background:'#282828', foreground:'#ebdbb2', cursor:'#ebdbb2', cursorAccent:'#282828', selectionBackground:'#504945',
        black:'#282828', red:'#cc241d', green:'#98971a', yellow:'#d79921', blue:'#458588', magenta:'#b16286', cyan:'#689d6a', white:'#a89984',
        brightBlack:'#928374', brightRed:'#fb4934', brightGreen:'#b8bb26', brightYellow:'#fabd2f', brightBlue:'#83a598', brightMagenta:'#d3869b', brightCyan:'#8ec07c', brightWhite:'#ebdbb2' } },
    'Nord': {
      ui: { bg:'#2e3440', barbg:'#3b4252', border:'#4c566a', dim:'#616e88', text:'#d8dee9', ok:'#a3be8c', err:'#bf616a', btn:'#4c566a' },
      term: { background:'#2e3440', foreground:'#d8dee9', cursor:'#d8dee9', cursorAccent:'#2e3440', selectionBackground:'#434c5e',
        black:'#3b4252', red:'#bf616a', green:'#a3be8c', yellow:'#ebcb8b', blue:'#81a1c1', magenta:'#b48ead', cyan:'#88c0d0', white:'#e5e9f0',
        brightBlack:'#4c566a', brightRed:'#bf616a', brightGreen:'#a3be8c', brightYellow:'#ebcb8b', brightBlue:'#81a1c1', brightMagenta:'#b48ead', brightCyan:'#8fbcbb', brightWhite:'#eceff4' } },
    'One Dark': {
      ui: { bg:'#282c34', barbg:'#21252b', border:'#3e4451', dim:'#5c6370', text:'#abb2bf', ok:'#98c379', err:'#e06c75', btn:'#3e4451' },
      term: { background:'#282c34', foreground:'#abb2bf', cursor:'#528bff', cursorAccent:'#282c34', selectionBackground:'#3e4451',
        black:'#282c34', red:'#e06c75', green:'#98c379', yellow:'#d19a66', blue:'#61afef', magenta:'#c678dd', cyan:'#56b6c2', white:'#abb2bf',
        brightBlack:'#5c6370', brightRed:'#e06c75', brightGreen:'#98c379', brightYellow:'#d19a66', brightBlue:'#61afef', brightMagenta:'#c678dd', brightCyan:'#56b6c2', brightWhite:'#ffffff' } },
    'Monokai': {
      ui: { bg:'#272822', barbg:'#1e1f1a', border:'#49483e', dim:'#75715e', text:'#f8f8f2', ok:'#a6e22e', err:'#f92672', btn:'#49483e' },
      term: { background:'#272822', foreground:'#f8f8f2', cursor:'#f8f8f0', cursorAccent:'#272822', selectionBackground:'#49483e',
        black:'#272822', red:'#f92672', green:'#a6e22e', yellow:'#f4bf75', blue:'#66d9ef', magenta:'#ae81ff', cyan:'#a1efe4', white:'#f8f8f2',
        brightBlack:'#75715e', brightRed:'#f92672', brightGreen:'#a6e22e', brightYellow:'#f4bf75', brightBlue:'#66d9ef', brightMagenta:'#ae81ff', brightCyan:'#a1efe4', brightWhite:'#f9f8f5' } },
  };

  const FONTS = {
    'Iosevka (compact)': 'DevinIosevka, monospace',
    'JetBrains Mono': 'DevinJBM, monospace',
    'Cascadia Mono': '"Cascadia Mono", Consolas, monospace',
    'Consolas': 'Consolas, monospace',
    'Courier New': '"Courier New", monospace',
  };

  const saved = vscode.getState() || {};
  let fontSize = saved.fontSize || 14;

  const term = new Terminal({
    cursorBlink: true,
    cursorStyle: 'bar',
    fontSize,
    fontFamily: 'DevinIosevka, monospace',
    letterSpacing: 0,
    lineHeight: 1,
    fontWeight: 500,
    fontWeightBold: 700,
    drawBoldTextInBrightColors: true,
    minimumContrastRatio: 3,
    scrollback: 50000,
    copyOnSelect: true,
    fastScrollModifier: 'alt',
    allowProposedApi: true,
    theme: THEMES['Tokyo Night'].term,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon.WebLinksAddon());
  const search = new SearchAddon.SearchAddon();
  term.loadAddon(search);
  term.open(document.getElementById('term'));
  // WebGL отключён: на части связок шрифт/GPU он криво меряет ширину глифов
  // и вставляет лишние промежутки после отдельных символов.
  // try { term.loadAddon(new WebglAddon.WebglAddon()); } catch (e) {}

  const doFit = () => { fit.fit(); post({ type:'resize', cols: term.cols, rows: term.rows }); };
  window.addEventListener('resize', doFit);
  term.onData((d) => post({ type:'input', data:d }));
  term.onBinary((d) => post({ type:'input', data:d }));

  const copySelection = () => {
    const sel = term.getSelection();
    if (!sel) return;
    (navigator.clipboard ? navigator.clipboard.writeText(sel) : Promise.reject()).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = sel;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    });
  };
  term.element.addEventListener('mouseup', copySelection);
  term.element.addEventListener('keyup', copySelection);

  const applyTheme = (name) => {
    const t = THEMES[name];
    if (!t) return;
    term.options.theme = t.term;
    const r = document.documentElement.style;
    for (const [k, v] of Object.entries(t.ui)) r.setProperty('--' + k, v);
  };
  const applyFont = (name) => { if (FONTS[name]) { term.options.fontFamily = FONTS[name]; doFit(); } };
  const applySize = (size) => { fontSize = Math.max(8, Math.min(28, size)); term.options.fontSize = fontSize; doFit(); };
  const applySpacing = (px) => { term.options.letterSpacing = Number(px) || 0; doFit(); };
  const feedEl = document.getElementById('feed');
  const feedBtn = document.getElementById('feedBtn');
  const actEl = document.getElementById('act');
  const termEl = document.getElementById('term');
  let feedOpen = Boolean(saved.feed);
  let feedCount = 0;
  const addAct = (line, t) => {
    const d = document.createElement('div');
    const tm = t ? new Date(t) : null;
    const ts = tm ? [tm.getHours(), tm.getMinutes(), tm.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':') : '';
    const tEl = document.createElement('span');
    tEl.className = 't'; tEl.textContent = ts;
    const s = document.createElement('span');
    s.textContent = line;
    if (/error|failed|rejected|timeout|denied/i.test(line)) s.className = 'err';
    else if (/code=0|connected|trusted/.test(line)) s.className = 'ok';
    d.appendChild(tEl); d.appendChild(s);
    feedEl.appendChild(d);
    if (++feedCount > 600) { feedEl.removeChild(feedEl.firstChild); feedCount--; }
    feedEl.scrollTop = feedEl.scrollHeight;
  };
  const applyFeed = () => {
    feedEl.style.display = feedOpen ? 'block' : 'none';
    termEl.style.bottom = feedOpen ? '166px' : '0';
    feedBtn.innerHTML = (feedOpen ? '&#9662;' : '&#9656;') + ' activity';
    doFit();
  };
  feedBtn.onclick = () => { feedOpen = !feedOpen; applyFeed(); save(); };

  const save = () => vscode.setState({ theme: themeSel.value, font: fontSel.value, spacing: spaceSel.value, fontSize, feed: feedOpen });

  const themeSel = document.getElementById('themeSel');
  const fontSel = document.getElementById('fontSel');
  const spaceSel = document.getElementById('spaceSel');
  for (const n of Object.keys(THEMES)) themeSel.appendChild(new Option(n, n));
  for (const n of Object.keys(FONTS)) fontSel.appendChild(new Option(n, n));
  for (const v of ['-1', '-0.5', '0', '0.5', '1']) spaceSel.appendChild(new Option('spacing ' + v, v));
  themeSel.value = THEMES[saved.theme] ? saved.theme : 'Tokyo Night';
  fontSel.value = FONTS[saved.font] ? saved.font : 'Iosevka (compact)';
  spaceSel.value = saved.spacing !== undefined ? saved.spacing : '0';
  themeSel.onchange = () => { applyTheme(themeSel.value); save(); };
  fontSel.onchange = () => { applyFont(fontSel.value); save(); };
  spaceSel.onchange = () => { applySpacing(spaceSel.value); save(); };
  document.getElementById('fsUp').onclick = () => { applySize(fontSize + 1); save(); };
  document.getElementById('fsDown').onclick = () => { applySize(fontSize - 1); save(); };
  applyTheme(themeSel.value);
  applyFont(fontSel.value);
  applySpacing(spaceSel.value);
  applySize(fontSize);
  applyFeed();

  let readySent = false;
  const sendReady = () => { if (!readySent) { readySent = true; post({ type:'ready' }); } };

  Promise.all([
    document.fonts.load('400 14px DevinIosevka'),
    document.fonts.load('700 14px DevinIosevka'),
    document.fonts.load('400 14px DevinJBM'),
    document.fonts.load('700 14px DevinJBM'),
  ]).then(() => {
    applyFont(fontSel.value);
    doFit();
    post({ type: 'fonts', iosevka: document.fonts.check('14px DevinIosevka'), jbm: document.fonts.check('14px DevinJBM') });
    sendReady();
  });
  setTimeout(sendReady, 2000);

  const searchBox = document.getElementById('search');
  const q = document.getElementById('q');
  const toggleSearch = () => {
    const show = searchBox.style.display !== 'flex';
    searchBox.style.display = show ? 'flex' : 'none';
    if (show) q.focus(); else search.clearDecorations();
  };
  term.attachCustomKeyEventHandler((e) => {
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyF' && e.type === 'keydown') { toggleSearch(); return false; }
    if (e.key === 'Escape' && searchBox.style.display === 'flex' && e.type === 'keydown') { toggleSearch(); return false; }
    return true;
  });
  q.addEventListener('input', () => search.findNext(q.value, { incremental: true }));
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') search.findNext(q.value); });
  document.getElementById('next').onclick = () => search.findNext(q.value);
  document.getElementById('prev').onclick = () => search.findPrevious(q.value);

  const connEl = document.getElementById('conn');
  const hostEl = document.getElementById('host');
  const protoEl = document.getElementById('proto');
  const authEl = document.getElementById('auth');
  const userEl = document.getElementById('user');
  const keyPathEl = document.getElementById('keyPath');
  const passEl = document.getElementById('passphrase');
  const pwdEl = document.getElementById('password');
  const connGo = document.getElementById('connGo');
  const connErr = document.getElementById('connErr');
  let authOpen = false;
  const authToggle = document.getElementById('authToggle');
  const syncForm = () => {
    const ssh = protoEl.value === 'ssh';
    authToggle.style.display = ssh ? '' : 'none';
    authToggle.textContent = (authOpen ? '▾' : '▸') + ' auth';
    document.getElementById('sshFields').style.display = (ssh && authOpen) ? '' : 'none';
    document.getElementById('keyFields').style.display = (ssh && authEl.value === 'key') ? '' : 'none';
    document.getElementById('connHint').style.display = ssh ? 'none' : '';
    pwdEl.style.display = (ssh && authEl.value === 'password') ? '' : 'none';
  };
  authToggle.onclick = () => { authOpen = !authOpen; syncForm(); };
  protoEl.onchange = syncForm;
  authEl.onchange = syncForm;
  syncForm();
  document.getElementById('browse').onclick = () => post({ type: 'pick-key' });
  const submitConnect = () => {
    const host = hostEl.value.trim();
    connErr.textContent = '';
    if (!host) { connErr.textContent = 'Enter a host'; return; }
    const msg = { type: 'connect', host, proto: protoEl.value };
    if (msg.proto === 'ssh') {
      if (authOpen && userEl.value.trim()) msg.username = userEl.value.trim();
      if (!msg.username && !/[^@/\s]+@/.test(host)) {
        authOpen = true; syncForm();
        connErr.textContent = 'Enter a username or use user@host';
        return;
      }
      msg.authMethod = authOpen ? authEl.value : 'agent';
      if (msg.authMethod === 'key') {
        if (!keyPathEl.value.trim()) { connErr.textContent = 'Enter a private key path'; return; }
        msg.keyPath = keyPathEl.value.trim();
        if (passEl.value) msg.passphrase = passEl.value;
      } else if (msg.authMethod === 'password') {
        if (!pwdEl.value) { connErr.textContent = 'Enter a password'; return; }
        msg.password = pwdEl.value;
      }
    }
    connGo.disabled = true;
    post(msg);
  };
  connGo.onclick = submitConnect;
  for (const el of [hostEl, protoEl, authEl, userEl, keyPathEl, passEl, pwdEl]) {
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitConnect(); });
  }

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (m.type === 'out') {
      term.write(m.data);
    } else if (m.type === 'activity') {
      addAct(m.line, m.t);
    } else if (m.type === 'activity-history') {
      feedEl.innerHTML = ''; feedCount = 0;
      for (const item of m.items || []) addAct(item.line, item.t);
    } else if (m.type === 'activity-status') {
      actEl.textContent = m.text;
    } else if (m.type === 'status') {
      const el = document.getElementById('state');
      el.textContent = m.text;
      el.className = 'state' + (m.connected ? '' : ' down');
      document.title = 'dTerm' + (m.target ? ' — ' + m.target : '');
      connEl.style.display = m.connected ? 'none' : 'flex';
      if (m.connected) { connErr.textContent = ''; connGo.disabled = false; }
      else if (!m.connecting) connGo.disabled = false;
    } else if (m.type === 'connect-error') {
      connErr.textContent = m.text;
      connGo.disabled = false;
    } else if (m.type === 'key-path') {
      keyPathEl.value = m.path;
    }
  });

</script></body></html>`;
}

class SshService {
  constructor(context) {
    this.context = context;
    this.transcript = new Transcript();
    this.conn = undefined;
    this.proto = undefined;
    this.sftp = undefined;
    this.sftpPromise = undefined;
    this.target = undefined;
    this.connectingPromise = undefined;
    this.activeExecs = new Set();
    this.lastExec = undefined;
    this.knownHosts = context.globalState.get('dterm.knownHosts')
      || context.globalState.get('devinSsh.knownHosts', {});
    this.userShell = undefined;
    this.shellSize = { cols: 80, rows: 24 };
    this.panels = new Set();
    this.activityTail = [];
    this.agentBuffer = '';
    this.lastHintAt = 0;
    this.transcript.onData = (data) => this.broadcast(data);
  }

  broadcast(message) {
    for (const panel of this.panels) {
      try {
        panel.webview.postMessage({ type: 'out', data: message });
      } catch {}
    }
  }

  pushStatus(panel) {
    const message = {
      type: 'status',
      target: this.target,
      connected: this.isConnected(),
      connecting: Boolean(this.connectingPromise),
      proto: this.proto,
      shell: Boolean(this.userShell),
      text: this.isConnected()
        ? `${this.target}${this.userShell ? ' · shell' : ''}`
        : 'disconnected',
    };
    const targets = panel ? [panel] : [...this.panels];
    for (const p of targets) {
      try {
        p.title = `dTerm${this.target ? ` — ${this.target}` : ''}`;
        p.webview.postMessage(message);
      } catch {}
    }
  }

  agentLog(line) {
    this.agentBuffer = (this.agentBuffer + `${line}\n`).slice(-MAX_TRANSCRIPT_CHARS);
    this.pushActivity(line);
    if (!this.userShell) this.transcript.line(line);
  }

  sessionLog(line) {
    this.agentBuffer = (this.agentBuffer + `${line}\n`).slice(-MAX_TRANSCRIPT_CHARS);
    this.pushActivity(line);
    this.transcript.line(line);
  }

  pushActivity(line) {
    const t = Date.now();
    this.activityTail.push({ line, t });
    if (this.activityTail.length > 300) this.activityTail.shift();
    const message = { type: 'activity', line, t };
    for (const p of this.panels) {
      try { p.webview.postMessage(message); } catch {}
    }
    this.updateActivityStatus(line);
  }

  updateActivityStatus(line) {
    const message = { type: 'activity-status', text: line };
    for (const p of this.panels) {
      try { p.webview.postMessage(message); } catch {}
    }
  }

  // Parse "user@host:port" / "host:port" / "host" coming from the console form.
  async consoleConnect({ host, proto, username, authMethod, keyPath, password, passphrase } = {}) {
    const m = /^(?:([^@/\s]+)@)?(\[[^\]]+\]|[^:\s]+)(?::(\d+))?$/.exec(String(host || '').trim());
    if (!m) throw new Error('Enter a host, user@host or user@host:port');
    const [, hostUser, hostPart, portPart] = m;
    const parsedHost = hostPart.replace(/^\[|\]$/g, '');
    const port = portPart ? Number(portPart) : undefined;
    if (proto === 'telnet') {
      return this.connectTelnet({ host: parsedHost, port });
    }
    return this.connect({
      host: parsedHost,
      port,
      username: username || hostUser,
      authMethod: authMethod || 'interactive',
      keyPath: keyPath || undefined,
      password,
      passphrase: passphrase || undefined,
    });
  }

  async connectTelnet(params = {}) {
    if (this.conn) await this.disconnect();
    const host = await this.promptForMissing(params.host, {
      title: 'dTerm: Connect (telnet)',
      prompt: 'Telnet host',
      placeHolder: 'example.com or 10.0.0.1',
    });
    const port = Number(params.port || 23);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error('Invalid telnet port');
    }
    const targetName = `${host}:${port}`;
    this.sessionLog(`[connect] ${targetName} (telnet)`);

    const socket = net.connect({ host, port, timeout: 15_000 });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
      socket.once('timeout', () => reject(new Error('telnet connect timed out')));
    });
    socket.setTimeout(0);

    this.conn = socket;
    this.proto = 'telnet';
    this.target = `${targetName} (telnet)`;
    this.sessionLog(`[connected] ${targetName}`);

    const filter = new TelnetFilter(socket, () => this.shellSize);
    socket.on('data', (data) => {
      const clean = filter.feed(data);
      if (clean.length) this.transcript.write(clean.toString('utf8'));
    });
    socket.on('error', (error) => {
      this.sessionLog(`[telnet-error] ${errorText(error)}`);
    });
    socket.on('close', () => {
      if (this.conn === socket) {
        this.conn = undefined;
        this.proto = undefined;
        this.target = undefined;
      }
      this.userShell = undefined;
      this.sessionLog(`[closed] ${targetName}`);
      this.pushStatus();
    });

    this.userShell = {
      stream: {
        write: (data) => {
          const text = String(data)
            .replace(/\xff/g, '\xff\xff')
            .replace(/\r(?!\n)/g, '\r\n');
          socket.write(text, 'binary');
        },
        setWindow: (rows, cols) => filter.sendNaws(),
        destroy: () => socket.destroy(),
      },
    };
    this._telnetFilter = filter;
    this.saveSession({
      host, port, username: '',
      auth: { method: 'telnet' },
      proto: 'telnet',
    }).catch(() => {});
    this.pushStatus();
    return this.status();
  }

  consoleInput(data) {
    if (this.userShell) {
      this.userShell.stream.write(data);
      return;
    }
    if (this.isConnected()) {
      this.startUserShell()
        .then((shell) => shell.stream.write(data))
        .catch((error) => this.transcript.line(`[shell-error] ${errorText(error)}`));
      return;
    }
    if (Date.now() - this.lastHintAt > 3000) {
      this.lastHintAt = Date.now();
      this.transcript.line('Not connected — use the form above, run "dTerm: Connect...", or ask the agent to connect.');
    }
  }

  isConnected() {
    return Boolean(this.conn);
  }

  targetKey(host, port) {
    return `${host}:${port}`;
  }

  status() {
    return {
      connected: this.isConnected(),
      connecting: Boolean(this.connectingPromise),
      proto: this.proto,
      target: this.target,
      activeCommands: this.activeExecs.size,
      shell: Boolean(this.userShell),
      panels: this.panels.size,
      transcriptChars: this.transcript.raw.length,
    };
  }

  ensureConnected() {
    if (!this.conn) {
      throw new Error('Not connected. Run "dTerm: Connect..." or connect first.');
    }
    return this.conn;
  }

  ensureSsh() {
    this.ensureConnected();
    if (this.proto !== 'ssh') {
      throw new Error('This operation requires SSH — the current session is telnet.');
    }
    return this.conn;
  }

  async getSftp() {
    this.ensureSsh();
    if (this.sftp) return this.sftp;
    if (!this.sftpPromise) {
      this.sftpPromise = new Promise((resolve, reject) => {
        this.conn.sftp((error, sftp) => {
          if (error) reject(error);
          else resolve(sftp);
        });
      });
    }

    try {
      this.sftp = await this.sftpPromise;
      this.sftp.on('close', () => {
        this.sftp = undefined;
        this.sftpPromise = undefined;
      });
      this.sftp.on('error', () => {
        this.sftp = undefined;
        this.sftpPromise = undefined;
      });
      return this.sftp;
    } finally {
      if (!this.sftp) this.sftpPromise = undefined;
    }
  }

  async promptForMissing(value, options) {
    if (value !== undefined && value !== null && value !== '') return value;
    const answer = await vscode.window.showInputBox({
      ignoreFocusOut: true,
      ...options,
    });
    if (answer === undefined || answer === '') {
      throw new Error('SSH connect cancelled');
    }
    return answer;
  }

  async resolveConnectParams(params) {
    const host = await this.promptForMissing(params.host, {
      title: 'dTerm: Connect',
      prompt: 'SSH host',
      placeHolder: 'example.com or 10.0.0.1',
    });
    const port = Number(params.port || 22);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error('Invalid SSH port');
    }
    const username = await this.promptForMissing(params.username, {
      title: 'dTerm: Connect',
      prompt: `SSH user for ${host}`,
      placeHolder: 'root',
    });

    let authMethod = params.authMethod;
    if (!authMethod || authMethod === 'interactive') {
      const picked = await vscode.window.showQuickPick(
        [
          { label: 'SSH agent', value: 'agent', description: 'Use OpenSSH agent/Pageant' },
          { label: 'Private key file', value: 'key', description: 'Use a local private key' },
          { label: 'Password', value: 'password', description: 'Prompt once for a password' },
        ],
        {
          title: `Authenticate ${username}@${host}:${port}`,
          ignoreFocusOut: true,
        },
      );
      if (!picked) throw new Error('SSH connect cancelled');
      authMethod = picked.value;
    }

    const auth = { method: authMethod };
    if (authMethod === 'password') {
      auth.password = params.password === undefined
        ? await this.promptForMissing(params.password, {
            title: `SSH password for ${username}@${host}`,
            prompt: 'Password is kept only in memory',
            password: true,
          })
        : params.password;
    } else if (authMethod === 'key') {
      const defaultKey = path.join(os.homedir(), '.ssh', 'id_ed25519');
      const keyPath = expandHome(await this.promptForMissing(params.keyPath, {
        title: `SSH private key for ${username}@${host}`,
        prompt: 'Path to private key',
        value: fs.existsSync(defaultKey) ? defaultKey : path.join(os.homedir(), '.ssh', 'id_rsa'),
      }));
      auth.keyPath = keyPath;
      auth.passphrase = params.passphrase || undefined;
    } else if (authMethod === 'agent') {
      auth.agentPath = params.agentPath
        || process.env.SSH_AUTH_SOCK
        || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
    } else {
      throw new Error(`Unsupported authMethod: ${authMethod}`);
    }

    return { host, port, username, auth };
  }

  async saveSession(target) {
    const auth = { method: target.auth.method };
    if (target.auth.keyPath) auth.keyPath = target.auth.keyPath;
    if (target.auth.agentPath) auth.agentPath = target.auth.agentPath;
    if (target.auth.method === 'key') auth.needsPassphrase = Boolean(target.auth.passphrase);
    // Пароли и passphrase не сохраняются никогда.
    await this.context.globalState.update('dterm.lastSession', {
      host: target.host, port: target.port, username: target.username, auth,
    });
  }

  async forgetSession() {
    await this.context.globalState.update('dterm.lastSession', undefined);
  }

  savedSession() {
    return this.context.globalState.get('dterm.lastSession')
      || this.context.globalState.get('devinSsh.lastSession');
  }

  async saveKnownHost(key, fingerprint) {
    this.knownHosts = { ...this.knownHosts, [key]: fingerprint };
    await this.context.globalState.update('dterm.knownHosts', this.knownHosts);
  }

  verifyHostKey(host, port, rawKey, verify) {
    const fingerprint = `SHA256:${crypto.createHash('sha256').update(rawKey).digest('base64').replace(/=+$/, '')}`;
    const key = this.targetKey(host, port);
    const known = this.knownHosts[key];

    if (known === fingerprint) {
      verify(true);
      return;
    }

    const changed = Boolean(known);
    const title = changed ? 'SSH host key changed' : 'Trust SSH host?';
    const detail = changed
      ? `The key for ${key} changed.\nOld: ${known}\nNew: ${fingerprint}\nOnly trust it if this change is expected.`
      : `${key}\nFingerprint: ${fingerprint}`;

    this.sessionLog(`[host-key] ${title}: ${key} ${fingerprint}`);
    vscode.window.showWarningMessage(
      `${title}\n${detail}`,
      { modal: true, detail },
      changed ? 'Trust new key' : 'Trust',
      'Reject',
    ).then(async (choice) => {
      if (choice === 'Trust' || choice === 'Trust new key') {
        await this.saveKnownHost(key, fingerprint);
        this.sessionLog(`[host-key] trusted ${key}`);
        verify(true);
      } else {
        this.sessionLog(`[host-key] rejected ${key}`);
        verify(false);
      }
    }, () => verify(false));
  }

  buildConnectConfig(target) {
    const config = {
      host: target.host,
      port: target.port,
      username: target.username,
      readyTimeout: 30_000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 4,
      tryKeyboard: true,
      hostVerifier: (rawKey, verify) => this.verifyHostKey(target.host, target.port, rawKey, verify),
    };

    if (target.auth.method === 'password') {
      config.password = target.auth.password;
    } else if (target.auth.method === 'key') {
      config.privateKey = fs.readFileSync(target.auth.keyPath);
      if (target.auth.passphrase) config.passphrase = target.auth.passphrase;
    } else if (target.auth.method === 'agent') {
      if (!target.auth.agentPath) {
        throw new Error('SSH agent path is not configured. Set SSH_AUTH_SOCK or use key/password auth.');
      }
      config.agent = target.auth.agentPath;
    }

    return config;
  }

  async connect(params = {}) {
    if (this.conn && !params.force) {
      const requested = params.host && params.username
        ? `${params.username}@${params.host}:${params.port || 22}`
        : undefined;
      if (!requested || requested === this.target) return this.status();
      throw new Error(`Already connected to ${this.target}. Disconnect or use force=true.`);
    }
    if (this.conn && params.force) await this.disconnect();
    if (this.connectingPromise) return this.connectingPromise;

    this.connectingPromise = (async () => {
      const target = await this.resolveConnectParams(params);
      const targetName = `${target.username}@${target.host}:${target.port}`;

      this.sessionLog(`[connect] ${targetName} (${target.auth.method})`);

      const attempt = (config) => new Promise((resolve, reject) => {
        const conn = new Client();
        let settled = false;

        conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
          Promise.all(prompts.map((prompt) => vscode.window.showInputBox({
            title: `SSH keyboard-interactive: ${targetName}`,
            prompt: prompt.prompt || 'Response',
            password: prompt.echo === false,
            ignoreFocusOut: true,
          }))).then((answers) => {
            if (answers.some((answer) => answer === undefined)) finish([]);
            else finish(answers);
          }, () => finish([]));
        });

        conn.once('ready', () => {
          settled = true;
          this.conn = conn;
          this.proto = 'ssh';
          this.target = targetName;
          this.sessionLog(`[connected] ${targetName}`);
          this.saveSession(target).catch(() => {});
          resolve();
        });

        conn.on('error', (error) => {
          this.sessionLog(`[ssh-error] ${errorText(error)}`);
          if (!settled) {
            settled = true;
            reject(error);
          }
        });

        conn.on('close', () => {
          if (this.conn === conn) {
            this.conn = undefined;
            this.proto = undefined;
            this.sftp = undefined;
            this.sftpPromise = undefined;
            this.target = undefined;
            this._muxCmd = undefined;
          }
          this.activeExecs.clear();
          this.lastExec = undefined;
          this.userShell = undefined;
          this.sessionLog(`[closed] ${targetName}`);
          this.pushStatus();
        });

        conn.connect(config);
      });

      try {
        await attempt(this.buildConnectConfig(target));
      } catch (error) {
        if (target.auth.method !== 'key' || target.auth.passphrase
            || !/passphrase|encrypted/i.test(errorText(error))) {
          throw error;
        }
        const passphrase = await vscode.window.showInputBox({
          title: `Private key passphrase for ${targetName}`,
          prompt: 'The key is encrypted — enter its passphrase',
          password: true,
          ignoreFocusOut: true,
        });
        if (!passphrase) throw error;
        target.auth.passphrase = passphrase;
        this.sessionLog('[connect] retrying with key passphrase');
        await attempt(this.buildConnectConfig(target));
      }

      this.startUserShell().catch((error) => {
        this.transcript.line(`[shell-error] ${errorText(error)}`);
      });
      this.pushStatus();

      return this.status();
    })();

    try {
      return await this.connectingPromise;
    } finally {
      this.connectingPromise = undefined;
    }
  }

  _detectMux(conn) {
    if (this._muxCmd !== undefined) return Promise.resolve(this._muxCmd);
    return new Promise((resolve) => {
      conn.exec('command -v tmux || command -v screen || true', (error, stream) => {
        if (error) {
          this._muxCmd = null;
          resolve(null);
          return;
        }
        let out = '';
        stream.on('data', (d) => (out += d));
        stream.once('close', () => {
          const bin = out.trim().split('\n')[0].trim();
          this._muxCmd = bin
            ? bin.endsWith('tmux')
              ? `${bin} -2 new-session -A -s devin-ssh`
              : `${bin} -xRR devin-ssh`
            : null;
          if (!this._muxCmd) {
            this.sessionLog('[shell] no tmux/screen on host — install tmux to keep remote session state across reconnects');
          }
          resolve(this._muxCmd);
        });
      });
    });
  }

  async startUserShell() {
    if (this.userShell) return this.userShell;
    const conn = this.ensureSsh();
    const { cols, rows } = this.shellSize;
    const pty = { term: 'xterm-256color', cols, rows, width: 0, height: 0 };
    const mux = await this._detectMux(conn).catch(() => null);

    return new Promise((resolve, reject) => {
      const onStream = (error, stream) => {
        if (error) {
          reject(error);
          return;
        }

        const shell = { stream };
        this.userShell = shell;
        stream.on('data', (data) => this.transcript.write(data.toString('utf8')));
        stream.stderr?.on('data', (data) => this.transcript.write(data.toString('utf8')));
        stream.once('exit', (code, signal) => {
          this.sessionLog(`[shell] exited code=${code ?? 'null'}${signal ? ` signal=${signal}` : ''}`);
        });
        stream.once('close', () => {
          if (this.userShell === shell) this.userShell = undefined;
          this.transcript.line('[shell] session ended — press any key to reopen');
          this.pushStatus();
        });
        if (mux) this.sessionLog(`[shell] via ${mux}`);
        this.pushStatus();
        resolve(shell);
      };

      if (mux) conn.exec(mux, { pty }, onStream);
      else conn.shell(pty, onStream);
    });
  }

  async shellInput(data) {
    if (!this.userShell) await this.startUserShell();
    this.userShell.stream.write(data);
    return { sent: true };
  }

  stopUserShell() {
    const shell = this.userShell;
    this.userShell = undefined;
    try {
      shell?.stream.destroy();
    } catch {}
  }



  resizeShell(cols, rows) {
    if (cols > 0 && rows > 0) this.shellSize = { cols, rows };
    try {
      this.userShell?.stream.setWindow(rows, cols, 0, 0);
    } catch {}
  }

  async disconnect({ forget = true } = {}) {
    if (forget) this.forgetSession().catch(() => {});
    this.stopUserShell();
    this.sftp = undefined;
    this.sftpPromise = undefined;
    if (!this.conn) {
      this.pushStatus();
      return this.status();
    }
    const conn = this.conn;
    this.conn = undefined;
    this.proto = undefined;
    this.target = undefined;
    conn.end();
    this.pushStatus();
    return this.status();
  }

  hasActiveExec() {
    return this.activeExecs.size > 0;
  }

  sendInput(data) {
    if (!this.lastExec) return;
    this.lastExec.stream.write(data);
    if (!this.lastExec.pty) this.transcript.write(data);
  }

  interruptActive() {
    if (!this.lastExec) return;
    if (this.lastExec.pty) this.lastExec.stream.write('\x03');
    else this.lastExec.stream.destroy();
  }

  exec(command, options = {}) {
    const conn = this.ensureSsh();
    const source = options.source || 'agent';
    const timeoutMs = options.timeoutMs || 120_000;
    this.agentLog(`[${source}] $ ${command}`);

    return new Promise((resolve, reject) => {
      conn.exec(command, { pty: Boolean(options.pty) }, (error, stream) => {
        if (error) {
          this.agentLog(`[exec-error] ${errorText(error)}`);
          reject(error);
          return;
        }

        let stdout = '';
        let stderr = '';
        let stdoutTruncated = false;
        let stderrTruncated = false;
        let settled = false;
        let timedOut = false;
        const startedAt = Date.now();
        const execState = { stream, pty: Boolean(options.pty) };
        this.activeExecs.add(execState);
        this.lastExec = execState;

        const append = (current, chunk, limit) => {
          if (current.length >= limit) return [current, true];
          const next = current + chunk.toString('utf8');
          return [next.slice(0, limit), next.length > limit];
        };

        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.activeExecs.delete(execState);
          if (this.lastExec === execState) this.lastExec = undefined;
          if (result.error) reject(result.error);
          else resolve(result);
        };

        const timer = setTimeout(() => {
          timedOut = true;
          this.agentLog('[timeout] command exceeded timeout; closing channel');
          try {
            stream.destroy();
          } catch {
            stream.end();
          }
        }, timeoutMs);

        stream.on('data', (data) => {
          if (!this.userShell) this.transcript.write(data.toString('utf8'));
          [stdout, stdoutTruncated] = append(stdout, data, MAX_OUTPUT_CHARS);
        });
        stream.stderr?.on('data', (data) => {
          if (!this.userShell) this.transcript.write(`\x1b[31m${data.toString('utf8')}\x1b[0m`);
          [stderr, stderrTruncated] = append(stderr, data, MAX_OUTPUT_CHARS);
        });
        stream.on('error', (streamError) => {
          finish({ error: streamError });
        });
        stream.on('close', (code, signal) => {
          const ms = Date.now() - startedAt;
          this.agentLog(`[exit] code=${code ?? 'null'}${signal ? ` signal=${signal}` : ''} (${ms}ms)`);
          finish({
            exitCode: code ?? null,
            signal: signal || null,
            stdout,
            stderr,
            timedOut,
            truncated: stdoutTruncated || stderrTruncated,
          });
        });

        if (options.stdin !== undefined) {
          stream.write(options.stdin);
          stream.end();
        }
      });
    });
  }

  async readFile(remotePath, maxBytes = MAX_FILE_BYTES) {
    const sftp = await this.getSftp();
    const limit = Math.max(1, Math.min(Number(maxBytes || MAX_FILE_BYTES), MAX_FILE_BYTES));
    this.agentLog(`[sftp] read ${remotePath}`);

    const stat = await new Promise((resolve, reject) => {
      sftp.stat(remotePath, (error, stats) => error ? reject(error) : resolve(stats));
    });
    const size = Number(stat.size || 0);
    if (size === 0) {
      return {
        path: remotePath,
        size: 0,
        bytesRead: 0,
        truncated: false,
        content: '',
        base64: '',
      };
    }

    const readStream = await new Promise((resolve, reject) => {
      const end = Math.min(size, limit) - 1;
      const stream = sftp.createReadStream(remotePath, { start: 0, end });
      const chunks = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });

    return {
      path: remotePath,
      size,
      bytesRead: readStream.length,
      truncated: size > readStream.length,
      content: readStream.toString('utf8'),
      base64: readStream.toString('base64'),
    };
  }

  async writeFile(remotePath, contentBase64, append = false) {
    const sftp = await this.getSftp();
    const content = Buffer.from(contentBase64 || '', 'base64');
    this.agentLog(`[sftp] ${append ? 'append' : 'write'} ${remotePath} (${content.length} bytes)`);
    await new Promise((resolve, reject) => {
      const fn = append ? sftp.appendFile.bind(sftp) : sftp.writeFile.bind(sftp);
      fn(remotePath, content, (error) => error ? reject(error) : resolve());
    });
    return { path: remotePath, bytesWritten: content.length, append };
  }

  async listDir(remotePath = '.') {
    const sftp = await this.getSftp();
    this.agentLog(`[sftp] ls ${remotePath}`);
    const entries = await new Promise((resolve, reject) => {
      sftp.readdir(remotePath, (error, list) => error ? reject(error) : resolve(list));
    });
    return {
      path: remotePath,
      entries: entries.map((entry) => ({
        name: entry.filename,
        longname: entry.longname,
        size: entry.attrs.size,
        mode: entry.attrs.mode,
        mtime: entry.attrs.mtime,
        directory: entry.attrs.isDirectory(),
      })),
    };
  }
}

class LocalApi {
  constructor(service, openConsole) {
    this.service = service;
    this.openConsole = openConsole;
    this.server = undefined;
    this.port = undefined;
    this.token = crypto.randomBytes(24).toString('base64url');
  }

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;

    fs.mkdirSync(STATE_DIR, { recursive: true });
    const payload = {
      port: this.port,
      token: this.token,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(SESSION_FILE, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  isAuthorized(req) {
    const header = req.headers.authorization || '';
    return header === `Bearer ${this.token}`;
  }

  async handle(req, res) {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        const status = this.service.status();
        sendHtml(res, 200, `<!doctype html><title>dTerm</title><pre>${JSON.stringify(status, null, 2)}</pre><p>Open the "dTerm" terminal in the IDE.</p>`);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (!this.isAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      const body = req.method === 'POST' || req.method === 'PUT' ? await readJsonBody(req) : {};
      let result;

      if (req.method === 'GET' && url.pathname === '/status') {
        result = this.service.status();
      } else if (req.method === 'POST' && url.pathname === '/open') {
        this.openConsole();
        result = { opened: true };
      } else if (req.method === 'POST' && url.pathname === '/connect') {
        result = body.proto === 'telnet'
          ? await this.service.connectTelnet(body)
          : await this.service.connect(body);
      } else if (req.method === 'POST' && url.pathname === '/disconnect') {
        result = await this.service.disconnect();
      } else if (req.method === 'POST' && url.pathname === '/exec') {
        result = await this.service.exec(String(body.command || ''), {
          timeoutMs: body.timeoutMs,
          stdin: body.stdin,
          pty: body.pty,
          source: 'agent',
        });
      } else if (req.method === 'POST' && url.pathname === '/input') {
        this.service.sendInput(String(body.data || ''));
        result = { sent: true };
      } else if (req.method === 'POST' && url.pathname === '/shell-input') {
        result = await this.service.shellInput(String(body.data || ''));
      } else if (req.method === 'GET' && url.pathname === '/transcript') {
        const chars = Number(url.searchParams.get('chars') || 20_000);
        const raw = this.service.transcript.tail(chars);
        result = {
          chars: raw.length,
          totalChars: this.service.transcript.raw.length,
          text: url.searchParams.get('plain') === '1' ? stripAnsi(raw) : raw,
        };
      } else if (req.method === 'GET' && url.pathname === '/agent-log') {
        const chars = Math.max(1, Math.min(Number(url.searchParams.get('chars') || 20_000), MAX_TRANSCRIPT_CHARS));
        const raw = this.service.agentBuffer.slice(-chars);
        result = {
          chars: raw.length,
          totalChars: this.service.agentBuffer.length,
          text: url.searchParams.get('plain') === '1' ? stripAnsi(raw) : raw,
        };
      } else if (req.method === 'POST' && url.pathname === '/read') {
        result = await this.service.readFile(String(body.path || ''), body.maxBytes);
      } else if (req.method === 'POST' && url.pathname === '/write') {
        result = await this.service.writeFile(
          String(body.path || ''),
          body.contentBase64 || Buffer.from(String(body.content || ''), 'utf8').toString('base64'),
          Boolean(body.append),
        );
      } else if (req.method === 'POST' && url.pathname === '/list') {
        result = await this.service.listDir(String(body.path || '.'));
      } else {
        sendJson(res, 404, { ok: false, error: 'Not found' });
        return;
      }

      sendJson(res, 200, { ok: true, result });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errorText(error) });
    }
  }

  stop() {
    if (this.server) this.server.close();
    try {
      if (fs.existsSync(SESSION_FILE)) {
        const current = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
        if (current.token === this.token) fs.unlinkSync(SESSION_FILE);
      }
    } catch {}
  }
}

function activate(context) {
  const service = new SshService(context);

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = '$(terminal) dTerm';
  statusItem.command = 'dterm.openConsole';
  statusItem.tooltip = 'Open dTerm console';
  statusItem.show();
  context.subscriptions.push(statusItem);

  const wirePanel = (panel) => {
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri)],
    };
    const nonce = crypto.randomBytes(16).toString('hex');
    panel.webview.html = buildTerminalHtml(panel.webview, context.extensionUri, nonce);
    panel.webview.onDidReceiveMessage((msg) => {
      if (msg?.type === 'input') {
        service.consoleInput(String(msg.data || ''));
      } else if (msg?.type === 'resize') {
        service.resizeShell(Number(msg.cols) || 80, Number(msg.rows) || 24);
      } else if (msg?.type === 'connect') {
        service.consoleConnect(msg).catch((error) => {
          panel.webview.postMessage({ type: 'connect-error', text: errorText(error) });
        });
      } else if (msg?.type === 'pick-key') {
        vscode.window.showOpenDialog({
          title: 'Choose private key',
          canSelectMany: false,
          openLabel: 'Use key',
        }).then((uris) => {
          if (uris?.[0]) panel.webview.postMessage({ type: 'key-path', path: uris[0].fsPath });
        });
      } else if (msg?.type === 'fonts') {
        service.agentLog(`[fonts] iosevka=${Boolean(msg.iosevka)} jetbrains=${Boolean(msg.jbm)}`);
      } else if (msg?.type === 'ready') {
        const tail = service.transcript.tail(50_000);
        if (tail) panel.webview.postMessage({ type: 'out', data: '[0m[2J[H' + tail });
        panel.webview.postMessage({ type: 'activity-history', items: service.activityTail });
        service.pushStatus(panel);
      }
    });
    panel.onDidDispose(() => service.panels.delete(panel));
    service.panels.add(panel);
  };

  const openConsole = () => {
    const existing = [...service.panels][0];
    if (existing) {
      existing.reveal();
      return;
    }
    wirePanel(vscode.window.createWebviewPanel(
      'dtermConsole',
      'dTerm',
      vscode.ViewColumn.Active,
      { retainContextWhenHidden: true },
    ));
  };

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('dtermConsole', {
      deserializeWebviewPanel: async (panel) => {
        wirePanel(panel);
      },
    }),
    vscode.commands.registerCommand('dterm.openConsole', openConsole),
    vscode.commands.registerCommand('dterm.connect', async () => {
      await service.connect({ authMethod: 'interactive' });
    }),
    vscode.commands.registerCommand('dterm.disconnect', async () => {
      await service.disconnect();
    }),
    vscode.commands.registerCommand('dterm.status', async () => {
      const status = service.status();
      vscode.window.showInformationMessage(JSON.stringify(status));
    }),
  );

  const saved = service.savedSession();
  if (saved?.proto === 'telnet' && saved?.host) {
    service.sessionLog(`[restore] reconnecting ${saved.host}:${saved.port || 23} (telnet)…`);
    service.connectTelnet({ host: saved.host, port: saved.port })
      .catch((error) => service.sessionLog(`[restore-failed] ${errorText(error)}`));
  } else if (saved?.host && saved?.username) {
    if (saved.auth?.method === 'password') {
      service.sessionLog('[restore] saved session needs a password — run "dTerm: Connect..."');
    } else {
      service.sessionLog(`[restore] reconnecting ${saved.username}@${saved.host}:${saved.port || 22}…`);
      (saved.auth?.needsPassphrase
        ? vscode.window.showInputBox({
            title: `Private key passphrase for ${saved.username}@${saved.host}`,
            prompt: 'The saved session uses an encrypted key',
            password: true,
            ignoreFocusOut: true,
          })
        : Promise.resolve(undefined)
      ).then((passphrase) => {
        if (saved.auth?.needsPassphrase && !passphrase) {
          service.sessionLog('[restore] skipped — passphrase needed');
          return undefined;
        }
        return service.connect({
          host: saved.host,
          port: saved.port,
          username: saved.username,
          authMethod: saved.auth?.method,
          keyPath: saved.auth?.keyPath,
          agentPath: saved.auth?.agentPath,
          passphrase,
        });
      }).catch((error) => {
        service.sessionLog(`[restore-failed] ${errorText(error)}`);
      });
    }
  }

  const api = new LocalApi(service, openConsole);
  api.start().catch((error) => {
    vscode.window.showErrorMessage(`dTerm API failed: ${errorText(error)}`);
  });

  context.subscriptions.push({
    dispose: () => {
      api.stop();
      service.transcript.dispose();
      service.disconnect({ forget: false });
    },
  });
}

function deactivate() {}

module.exports = { activate, deactivate };
