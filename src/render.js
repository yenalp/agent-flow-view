'use strict';
// State -> one frame of truecolor text. Pure apart from string building.
// Look: per-agent colours (cards, edges, legend) + rustnet-style panels:
// coloured title bars, a braille activity chart, gradient bars and dotted counters.
const path = require('node:path');
const os = require('node:os');

const { waitingOnAgents } = require('./state');
const C = {
  bg: '#0a0c12', card: '#0f121b', text: '#e8eaf2', dim: '#8a90a6', faint: '#454b63', rule: '#232838',
  accent: '#4fd6e8', green: '#3ddc84', amber: '#feca57', red: '#ff5e57', orange: '#ff9f43',
  magenta: '#e056fd', blue: '#54a0ff', purple: '#a29bfe', pink: '#ff6b9d',
  flashBg: '#151a2b', footBg: '#06070b', web: '#4fd6e8', out: '#ff4d6d',
};
const TOOL_COLORS = {
  bash: C.green, view: C.accent, edit: C.orange, create: C.amber, apply_patch: C.orange,
  grep: C.magenta, glob: C.purple, task: C.pink, ask_user: C.amber, skill: C.blue,
  read_bash: '#2bb673', read_agent: '#c39bd3', web_fetch: '#54a0ff',
};
const FALLBACK_TOOL_COLORS = ['#7bed9f', '#70a1ff', '#eccc68', '#ff7f50', '#a4b0be'];
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const FLASH_MS = 3000;
const CHART_MS = 5 * 60 * 1000;

// ---- colour + canvas -------------------------------------------------------------
const rgbCache = new Map();
function rgbOf(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function rgb(h) { let v = rgbCache.get(h); if (!v) { v = rgbOf(h).join(';'); rgbCache.set(h, v); } return v; }
function mix(a, b, t) { // t=0 -> a, t=1 -> b
  const x = rgbOf(a), y = rgbOf(b);
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}
const fade = (col, t = 0.6) => mix(col, C.bg, t);

class Canvas {
  constructor(w, h) {
    this.w = w; this.h = h;
    this.rows = Array.from({ length: h }, () => Array.from({ length: w }, () => ({ ch: ' ', fg: C.text, bg: C.bg, b: false })));
  }
  put(x, y, str, fg, o = {}) {
    if (y < 0 || y >= this.h) return x;
    for (const ch of String(str)) {
      if (x >= this.w) break;
      if (x >= 0) { const c = this.rows[y][x]; c.ch = ch; if (fg) c.fg = fg; if (o.bg) c.bg = o.bg; c.b = !!o.b; }
      x++;
    }
    return x;
  }
  fill(x, y, w, h, bg) {
    for (let j = Math.max(0, y); j < y + h && j < this.h; j++)
      for (let i = Math.max(0, x); i < x + w && i < this.w; i++) { const c = this.rows[j][i]; c.ch = ' '; c.bg = bg; }
  }
  toLines() {
    return this.rows.map((r) => {
      let out = '', fg = null, bg = null, b = null;
      for (const c of r) {
        if (c.fg !== fg) { out += `\x1b[38;2;${rgb(c.fg)}m`; fg = c.fg; }
        if (c.bg !== bg) { out += `\x1b[48;2;${rgb(c.bg)}m`; bg = c.bg; }
        if (c.b !== b) { out += c.b ? '\x1b[1m' : '\x1b[22m'; b = c.b; }
        out += c.ch;
      }
      return out + '\x1b[0m';
    });
  }
}

// ---- text helpers ------------------------------------------------------------------
const len = (s) => Array.from(String(s)).length;
function fit(str, n) {
  const a = Array.from(String(str || '').replace(/\s+/g, ' ').trim());
  if (n <= 0) return '';
  return a.length <= n ? a.join('') : a.slice(0, Math.max(0, n - 1)).join('') + '…';
}
function fmtDur(ms) {
  if (!(ms >= 0)) return '';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
function fmtNum(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e4) return Math.round(n / 1e3) + 'k';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}
function tilde(p) {
  const home = os.homedir();
  return p && (p === home || p.startsWith(home + '/')) ? '~' + p.slice(home.length) : (p || '');
}
function tailFit(str, n) { const a = Array.from(str); return a.length <= n ? str : '…' + a.slice(a.length - n + 1).join(''); }

// Panel title bar, rustnet style:  ▍Title · extra ──────────────── right
function panelTitle(cv, x, y, w, title, color, extra = '', right = '', rightColor = C.dim) {
  cv.put(x, y, '▍', color, { b: true });
  let nx = cv.put(x + 1, y, title, C.text, { b: true });
  if (extra) nx = cv.put(nx, y, ' · ' + extra, color);
  const rl = right ? len(right) + 1 : 0;
  nx = cv.put(nx, y, ' ', C.rule);
  for (let i = nx; i < x + w - rl; i++) cv.put(i, y, '─', C.rule);
  if (right) cv.put(x + w - len(right), y, right, rightColor, { b: true });
}

// label ··········· value
function leader(cv, x, y, w, label, value, labelColor, valueColor) {
  const nx = cv.put(x, y, label, labelColor, { b: true });
  const vx = x + w - len(value);
  for (let i = nx + 1; i < vx - 1; i++) cv.put(i, y, '·', C.faint);
  cv.put(vx, y, value, valueColor, { b: true });
}

// ---- flow: cards + edges -----------------------------------------------------------
function card(cv, x, y, w, o) {
  cv.fill(x + 1, y + 1, w - 2, 3, C.card);
  cv.put(x, y, '╭' + '─'.repeat(w - 2) + '╮', o.border);
  for (let j = 1; j <= 3; j++) { cv.put(x, y + j, '│', o.border, { bg: C.card }); cv.put(x + w - 1, y + j, '│', o.border, { bg: C.card }); }
  cv.put(x, y + 4, '╰' + '─'.repeat(w - 2) + '╯', o.border);
  if (o.badge) { // label sitting in the top border, like "╭─ explore ─╮"
    cv.put(x + 2, y, ` ${o.badge} `, o.badgeColor || o.border, { b: true });
  }
  const inner = w - 4;
  let tx = x + 2;
  if (o.tag) tx = cv.put(tx, y + 1, o.tag + ' ', o.tagColor, { b: true, bg: C.card });
  cv.put(tx, y + 1, fit(o.title, x + w - 4 - tx), o.titleColor || C.text, { b: true, bg: C.card });
  cv.put(x + w - 3, y + 1, '●', o.dot, { bg: C.card });
  cv.put(x + 2, y + 2, fit(o.sub, inner), C.dim, { bg: C.card });
  let sx = cv.put(x + 2, y + 3, fit(o.status, inner), o.statusColor || C.text, { b: true, bg: C.card });
  if (o.gauge && sx < x + w - 10) { // mini tool-count gauge at the right of the status line
    const g = o.gauge; const gx = x + w - 2 - 6;
    for (let i = 0; i < 5; i++) cv.put(gx + i, y + 3, i < g.n ? '▮' : '▯', i < g.n ? g.color : C.faint, { bg: C.card });
  }
}

function edgeCell(cv, x, y, horiz, p, mode, tick, color) {
  const thin = horiz ? '┈' : '┊';
  if (mode === 'idle') { cv.put(x, y, horiz ? '─' : '│', fade(color, 0.7)); return; }
  const lit = (((p - tick) % 4) + 4) % 4 < 2;
  const col = mode === 'wait' ? C.amber : color;
  if (lit) cv.put(x, y, horiz ? '━' : '┃', col, { b: true });
  else cv.put(x, y, thin, fade(col, 0.45));
}

function sessionStatus(st, now, tick) {
  const { s } = st; const S = s.session;
  const waits = [...s.waits.values()];
  const main = st.colorOf(null);
  if (waits.length) {
    const w = waits.find((x) => !x.agent) || waits[0];
    const who = w.agent ? 'Agent needs you' : 'Waiting for you';
    return { mode: 'wait', text: `${who} · ${w.text}`, color: C.amber, dot: C.amber, border: tick % 8 < 4 ? C.amber : fade(C.amber, 0.55) };
  }
  if (S.ended) return { mode: 'idle', text: 'Session ended', color: C.dim, dot: C.faint, border: fade(main, 0.7) };
  if (now - s.lastAt > 10 * 60 * 1000 && s.lastAt) return { mode: 'idle', text: `Quiet · last event ${fmtDur(now - s.lastAt)} ago`, color: C.dim, dot: C.faint, border: fade(main, 0.6) };
  if (s.mainTools.size) return { mode: 'run', text: `Running ${S.lastTool || 'tool'}`, color: C.text, dot: main, border: main };
  if (S.turn === 'thinking' || now - S.turnAt < 1500) return { mode: 'run', text: `Thinking · ${fmtDur(now - S.turnAt)}`, color: C.text, dot: main, border: main };
  const agents = waitingOnAgents(s);
  if (agents) return { mode: 'run', text: agents, color: C.text, dot: main, border: main };
  return { mode: 'idle', text: 'Idle · your turn', color: C.green, dot: C.green, border: fade(main, 0.45) };
}

function agentView(st, a, now, tick) {
  const wait = [...st.s.waits.values()].find((w) => w.agent === a.id);
  const tools = `${a.tools} tool${a.tools === 1 ? '' : 's'}`;
  const gauge = { n: Math.min(5, Math.ceil(Math.log2(a.tools + 1))), color: a.color };
  if (wait) return { mode: 'wait', status: `Waiting for you · ${wait.text}`, statusColor: C.amber, dot: C.amber, border: tick % 8 < 4 ? C.amber : fade(C.amber, 0.55), gauge };
  if (a.status === 'running') return { mode: 'run', status: `Running · ${tools} · ${fmtDur(now - a.startedAt)}`, statusColor: C.text, dot: a.color, border: a.color, gauge };
  const dur = fmtDur(a.durationMs ?? (a.endedAt - a.startedAt));
  if (a.status === 'done') return { mode: 'idle', status: `✓ Done · ${tools} · ${dur}`, statusColor: C.green, dot: C.green, border: fade(a.color, 0.6), gauge };
  return { mode: 'idle', status: `✗ ${a.note === 'aborted' ? 'Aborted' : 'Failed'} · ${tools} · ${dur}`, statusColor: C.red, dot: C.red, border: fade(C.red, 0.4), gauge };
}

function drawFlow(cv, st, y0, h, W, now, tick) {
  const { s } = st; const S = s.session;
  const running = [...s.agents.values()].filter((a) => a.status === 'running').length;
  const right = s.waits.size ? '● waiting on you' : running ? `${running} running` : '';
  panelTitle(cv, 1, y0, W - 2, 'Flow', st.colorOf(null), S.cwd ? tailFit(tilde(S.cwd), Math.max(10, W - 30)) : '', right, s.waits.size ? C.amber : C.green);

  const ss = sessionStatus(st, now, tick);
  const sessW = Math.min(W - 2, 60);
  const main = st.colorOf(null);
  card(cv, 1, y0 + 1, sessW, {
    badge: 'main session', badgeColor: main, tag: S.tool === 'claude' ? 'Claude' : 'Copilot', tagColor: main,
    title: S.model ? `· ${S.model}` : '', titleColor: C.purple,
    sub: S.name || (S.id ? `session ${S.id.slice(0, 8)}` : ''),
    status: ss.text, statusColor: ss.color, dot: ss.dot, border: ss.border,
  });

  let agents = [...s.agents.values()].sort((a, b) => a.startedAt - b.startedAt);
  let fitCount = Math.max(0, Math.floor((h - 7) / 5));
  let hidden = 0;
  if (agents.length > fitCount) {
    fitCount = Math.max(0, Math.floor((h - 8) / 5));
    const ranked = [...agents].sort((a, b) => (b.status === 'running') - (a.status === 'running') || b.startedAt - a.startedAt);
    const keep = new Set(ranked.slice(0, fitCount));
    hidden = agents.length - keep.size;
    agents = agents.filter((a) => keep.has(a));
  }
  const trunkX = 4;
  const agentX = W >= 40 ? trunkX + 4 : trunkX + 2;
  const agentW = Math.min(W - agentX - 1, 56);
  let used = 6;
  if (agents.length && agentW >= 16) {
    const top = y0 + 6; // row right under the session card
    cv.put(trunkX, top - 1, '┬', ss.border);
    const views = agents.map((a) => agentView(st, a, now, tick));
    const mids = agents.map((_, i) => top + 1 + i * 5 + 2);
    const lastMid = mids[mids.length - 1];
    for (let y = top; y <= lastMid; y++) {
      const below = views.map((v, i) => ({ v, a: agents[i], mid: mids[i] })).filter((o) => o.mid >= y);
      const w = below.find((o) => o.v.mode === 'wait'); const r = below.find((o) => o.v.mode === 'run');
      const mode = w ? 'wait' : r ? 'run' : 'idle';
      const color = (w || r || below[below.length - 1]).a.color;
      const j = mids.indexOf(y);
      if (j >= 0) cv.put(trunkX, y, j === mids.length - 1 ? '╰' : '├', mode === 'idle' ? fade(color, 0.7) : mode === 'wait' ? C.amber : color);
      else edgeCell(cv, trunkX, y, false, y - top, mode, tick, color);
    }
    agents.forEach((a, i) => {
      const v = views[i]; const y = top + 1 + i * 5;
      for (let x = trunkX + 1; x < agentX; x++) edgeCell(cv, x, mids[i], true, mids[i] - top + (x - trunkX), v.mode, tick, a.color);
      const title = a.title && a.title !== a.name ? `${a.name} · ${a.title}` : a.name;
      card(cv, agentX, y, agentW, {
        badge: a.status === 'running' ? 'subagent' : a.status, badgeColor: v.border,
        title, titleColor: a.status === 'running' ? a.color : fade(a.color, 0.3), sub: a.desc || '',
        status: v.status, statusColor: v.statusColor, dot: v.dot, border: v.border, gauge: v.gauge,
      });
    });
    used = 7 + agents.length * 5;
    if (hidden) { cv.put(trunkX, y0 + used, `┊ +${hidden} more agent${hidden === 1 ? '' : 's'}`, C.faint); used++; }
  }
  return used;
}

// ---- activity chart (braille, 2 buckets per cell, 4 dots high per row) -------------
const LEFT_BITS = [0x40, 0x04, 0x02, 0x01];  // bottom -> top
const RIGHT_BITS = [0x80, 0x20, 0x10, 0x08];

function drawActivity(cv, st, y0, h, W, now) {
  const { s } = st;
  const labelW = 5;
  const cx = 1 + labelW + 1; const cw = W - cx - 2; const rows = h - 2;
  const nb = cw * 2; const bms = CHART_MS / nb;
  const counts = new Array(nb).fill(0); const colorTally = Array.from({ length: nb }, () => new Map());
  for (const e of s.hist) {
    const age = now - e.at; if (age < 0 || age >= CHART_MS) continue;
    const i = nb - 1 - Math.floor(age / bms);
    counts[i]++; colorTally[i].set(e.color, (colorTally[i].get(e.color) || 0) + 1);
  }
  const total = counts.reduce((a, b) => a + b, 0);
  const max = Math.max(1, ...counts);
  const lastMin = s.hist.filter((e) => now - e.at < 60000).length;
  panelTitle(cv, 1, y0, W - 2, 'Activity', C.accent, 'tool calls · 5m', `${lastMin}/min  peak ${max}`, C.accent);
  cv.put(1, y0 + 1, String(max).padStart(labelW), C.dim);
  cv.put(1, y0 + rows, '0'.padStart(labelW), C.dim);
  for (let r = 0; r < rows; r++) cv.put(cx - 1, y0 + 1 + r, '│', C.rule);
  const levels = counts.map((c) => (c ? Math.max(1, Math.round((c / max) * rows * 4)) : 0));
  const dom = colorTally.map((m) => { let best = null, n = -1; for (const [k, v] of m) if (v > n) { best = k; n = v; } return best; });
  for (let col = 0; col < cw; col++) {
    const l = levels[col * 2], rgt = levels[col * 2 + 1];
    const color = dom[col * 2 + 1] || dom[col * 2] || C.faint;
    for (let r = 0; r < rows; r++) { // r = 0 is the bottom row
      let bits = 0;
      for (let k = 0; k < 4; k++) {
        if (l > r * 4 + k) bits |= LEFT_BITS[k];
        if (rgt > r * 4 + k) bits |= RIGHT_BITS[k];
      }
      if (bits) {
        const shade = mix(color, '#ffffff', r === rows - 1 ? 0.15 : 0); // brighter peaks
        cv.put(cx + col, y0 + rows - r, String.fromCharCode(0x2800 + bits), shade);
      }
    }
  }
  if (!total) cv.put(cx + Math.max(0, Math.floor(cw / 2) - 16), y0 + Math.ceil(rows / 2), 'no tool calls in the last 5 minutes', C.faint);
  // time axis
  const ay = y0 + rows + 1;
  for (let x = cx; x < cx + cw; x++) cv.put(x, ay, '─', C.rule);
  cv.put(cx - 1, ay, '└', C.rule);
  cv.put(cx, ay, ' -5m ', C.dim);
  cv.put(cx + Math.floor(cw / 2) - 3, ay, ' -2.5m ', C.dim);
  cv.put(cx + cw - 4, ay, ' now', C.dim);
}

// ---- tools distribution + session counters ------------------------------------------
function toolColor(name, i) { return TOOL_COLORS[name] || FALLBACK_TOOL_COLORS[i % FALLBACK_TOOL_COLORS.length]; }

function drawTools(cv, st, x, y0, w, h) {
  const entries = [...st.s.toolCounts].sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((a, e) => a + e[1], 0);
  panelTitle(cv, x, y0, w, 'Tools', C.magenta, `${fmtNum(total)} calls`);
  if (!total) { cv.put(x + 2, y0 + 1, 'no tool calls yet', C.faint); return; }
  const rowsAvail = h - 1;
  const shown = entries.length > rowsAvail ? entries.slice(0, rowsAvail - 1) : entries;
  if (entries.length > rowsAvail) {
    const rest = entries.slice(rowsAvail - 1).reduce((a, e) => a + e[1], 0);
    shown.push(['other', rest]);
  }
  const nameW = 11; const pctW = 6; const bw = Math.max(4, w - nameW - pctW - 2);
  shown.forEach(([name, n], i) => {
    const y = y0 + 1 + i; const col = name === 'other' ? C.dim : toolColor(name, i);
    const pct = n / total;
    cv.put(x, y, fit(name, nameW - 1), col, { b: true });
    const filled = Math.max(1, Math.round(pct * bw));
    for (let k = 0; k < bw; k++) {
      if (k < filled) { // gradient: dim -> full colour, like rustnet's bars
        const t = filled <= 1 ? 0 : k / (filled - 1);
        cv.put(x + nameW + k, y, k === filled - 1 ? '█' : t < 0.33 ? '░' : t < 0.66 ? '▒' : '▓', mix(fade(col, 0.55), col, t));
      } else cv.put(x + nameW + k, y, '·', C.faint);
    }
    const p = (pct * 100).toFixed(1) + '%';
    cv.put(x + w - len(p), y, p, C.text, { b: true });
  });
}

function drawStats(cv, st, x, y0, w, h, now) {
  const { s } = st; const S = s.session; const t = s.stats;
  const running = [...s.agents.values()].filter((a) => a.status === 'running').length;
  panelTitle(cv, x, y0, w, 'Session', C.green, S.version ? `${S.tool || 'copilot'} ${S.version}` : '');
  const rows = [
    ['Elapsed', S.startedAt ? fmtDur(now - S.startedAt) : '–', C.accent],
    ['Turns', String(t.turns), C.text],
    ['Tool calls', fmtNum(t.tools), C.magenta],
    ['Agents', `${t.agents} spawned · ${running} live`, running ? C.green : C.dim],
    ['Commands', `✓ ${t.cmdOk}  ✗ ${t.cmdFail}`, t.cmdFail ? C.red : C.green],
    ['Files changed', String(t.files.size), C.orange],
    ['Output tokens', fmtNum(Math.max(t.outTokens, st.s.cloud.outTok)), C.purple],
    ['Model requests', fmtNum(st.s.cloud.calls), C.web || C.accent],
  ];
  rows.slice(0, h - 1).forEach(([l, v, c], i) => leader(cv, x, y0 + 1 + i, w, l, v, C.text, c));
}

// ---- folders ----------------------------------------------------------------------
function buildTree(st, root, dirList) {
  const { s } = st;
  const byPath = new Map(dirList.map((d) => [d.path, d]));
  const cmdsByDir = new Map();
  for (const c of [...s.cmds.values()].sort((a, b) => a.startedAt - b.startedAt)) {
    if (!cmdsByDir.has(c.dir)) cmdsByDir.set(c.dir, []);
    cmdsByDir.get(c.dir).push(c);
  }
  const inside = new Map(); const outside = [];
  for (const d of dirList) {
    const rel = root ? path.relative(root, d.path) : null;
    if (rel === null || rel.startsWith('..') || path.isAbsolute(rel)) { outside.push(d); continue; }
    const segs = rel ? rel.split(path.sep) : [];
    for (let i = 0; i <= segs.length; i++) {
      const key = segs.slice(0, i).join('/');
      if (!inside.has(key)) inside.set(key, segs.slice(0, i));
    }
  }
  const rows = [];
  const keys = [...inside.keys()].sort((a, b) => a.split('/').join('\0').localeCompare(b.split('/').join('\0')));
  for (const key of keys) {
    const segs = inside.get(key);
    const abs = key ? path.join(root, key) : root;
    const hasKids = keys.some((k) => k !== key && (key === '' ? k !== '' : k.startsWith(key + '/')));
    rows.push({ kind: 'dir', depth: segs.length, name: (segs.length ? segs[segs.length - 1] : path.basename(root) || root) + '/', d: byPath.get(abs), hasKids });
    for (const c of cmdsByDir.get(abs) || []) rows.push({ kind: 'cmd', depth: segs.length + 1, c });
  }
  for (const d of outside.sort((a, b) => a.path.localeCompare(b.path))) {
    rows.push({ kind: 'dir', depth: 0, name: tilde(d.path) + '/', d, outside: true });
    for (const c of cmdsByDir.get(d.path) || []) rows.push({ kind: 'cmd', depth: 1, c });
  }
  return rows;
}

function drawFolders(cv, st, y0, h, W, now, tick) {
  const { s } = st; const S = s.session;
  const runningCmds = [...s.cmds.values()].filter((c) => c.status === 'running').length;
  const vis = st.visibleDirs();
  const web = st.visibleWeb().sort((a, b) => b.lastAt - a.lastAt);
  const outN = vis.filter((d) => st.isOutside(d.path)).length;
  const right = [web.length ? `⊕ ${web.length} web` : '', outN ? `⚠ ${outN} outside repo` : '', runningCmds ? `${runningCmds} running` : ''].filter(Boolean).join('  ');
  panelTitle(cv, 1, y0, W - 2, 'Folders', C.amber, `${vis.length} this turn`, right, outN ? C.out : web.length ? C.web : C.green);
  const maxRows = h - 1;
  if (maxRows < 1) return;
  const webRows = web.map((w) => ({ kind: 'web', depth: 0, w }));
  if (!vis.length && webRows.length) {
    webRows.slice(0, maxRows).forEach((r, i) => drawWebRow(cv, r, y0 + 1 + i, W, now, tick));
    return;
  }
  if (!vis.length) { cv.put(3, y0 + 1, fit(s.dirs.size ? 'Nothing touched since your last prompt (c clears).' : 'No files or commands yet.', W - 4), C.faint); return; }
  const byRecent = vis.sort((a, b) => b.lastAt - a.lastAt);
  let rows = []; let dropped = 0;
  for (let k = byRecent.length; k >= 1; k--) {
    rows = buildTree(st, S.cwd, byRecent.slice(0, k)).concat(webRows);
    dropped = byRecent.length - k;
    if (rows.length + (dropped ? 1 : 0) <= maxRows) break;
  }
  const maxHeat = Math.max(...byRecent.map((d) => d.heat));
  let y = y0 + 1; const end = y0 + h - (dropped ? 1 : 0);
  for (const r of rows) {
    if (y >= end) break;
    if (r.kind === 'dir') drawDirRow(cv, st, r, y, W, now, maxHeat);
    else if (r.kind === 'web') drawWebRow(cv, r, y, W, now, tick);
    else drawCmdRow(cv, st, r, y, W, now, tick);
    y++;
  }
  if (dropped) cv.put(3, y0 + h - 1, `+${dropped} quieter folder${dropped === 1 ? '' : 's'}`, C.faint);
}

function drawWebRow(cv, r, y, W, now, tick) {
  const w = r.w;
  const live = w.running.size > 0;
  if (live || now - w.lastAt < FLASH_MS) cv.fill(1, y, W - 2, 1, '#0f2430');
  const bg = live || now - w.lastAt < FLASH_MS ? '#0f2430' : undefined;
  let nx = cv.put(2, y, live ? SPIN[tick % SPIN.length] + ' ' : '⊕ ', C.web, { b: true, bg });
  nx = cv.put(nx, y, fit(w.host, W - nx - 22), C.web, { b: true, bg });
  cv.put(nx, y, `  ${w.calls}× ${w.via}`, live ? C.web : C.faint, { bg });
}

function drawDirRow(cv, st, r, y, W, now, maxHeat) {
  const d = r.d;
  const x = 2 + r.depth * 2;
  const flash = d && now - d.lastAt < FLASH_MS;
  const col = d ? st.colorOf(d.agent) : C.faint;
  if (flash) cv.fill(1, y, W - 2, 1, C.flashBg);
  const bg = flash ? C.flashBg : undefined;
  // tree guides
  for (let i = 0; i < r.depth; i++) cv.put(2 + i * 2, y, '│', C.rule, { bg });
  const glyph = r.hasKids ? '▾' : '▸';
  const nx = cv.put(x, y, glyph + ' ', d ? col : C.faint, { bg });
  const nameW = W - nx - 12;
  const outside = d && st.isOutside(d.path);
  if (outside) {  // outside the session's repo: red, flagged
    const tag = ' ⚠ OUTSIDE REPO';
    const nm = tailFit(r.name, Math.max(4, nameW - tag.length));
    const ex = cv.put(nx, y, nm, C.out, { b: true, bg });
    cv.put(ex, y, tag, C.out, { b: true, bg });
  } else cv.put(nx, y, r.outside ? tailFit(r.name, nameW) : fit(r.name, nameW), flash ? col : d ? C.text : C.dim, { b: !!flash || !!d, bg });
  if (d) {
    const bars = Math.max(1, Math.round((d.heat / maxHeat) * 6));
    for (let i = 0; i < 6; i++) cv.put(W - 10 + i, y, i < bars ? '▮' : '▯', i < bars ? mix(fade(col, 0.6), col, i / 5) : C.rule, { bg });
    cv.put(W - 3, y, '●', col, { bg });
  }
}

function drawCmdRow(cv, st, r, y, W, now, tick) {
  const c = r.c;
  const x = 2 + r.depth * 2;
  for (let i = 0; i < r.depth; i++) cv.put(2 + i * 2, y, '│', C.rule);
  const col = st.colorOf(c.agent);
  let sym, symCol, textCol, suffix = '';
  if (c.status === 'running') { sym = SPIN[tick % SPIN.length]; symCol = col; textCol = col; suffix = ` ${fmtDur(now - c.startedAt)}`; }
  else if (c.status === 'ok') { sym = '✓'; symCol = C.green; textCol = C.dim; }
  else { sym = '✗'; symCol = C.red; textCol = C.dim; suffix = typeof c.exitCode === 'number' ? ` exit ${c.exitCode}` : ''; }
  let nx = cv.put(x, y, sym + ' ', symCol, { b: true });
  if (c.guessed) nx = cv.put(nx, y, '~', C.faint);
  const first = String(c.command).split('\n')[0];
  const room = W - nx - suffix.length - 2;
  nx = cv.put(nx, y, '$ ' + fit(first, room - 2), textCol);
  cv.put(nx, y, suffix, c.status === 'fail' ? C.red : C.faint, { b: c.status === 'fail' });
}

// ---- header / footer ----------------------------------------------------------------
function drawHeader(cv, st, W, now, tick) {
  const { s } = st; const S = s.session;
  let x = cv.put(1, 0, 'agent-flow', C.accent, { b: true });
  x = cv.put(x, 0, '  │  ', C.rule);
  if (S.name) x = cv.put(x, 0, fit(S.name, Math.max(0, W - x - 30)), C.text, { b: true });
  const right = [S.model, S.startedAt ? fmtDur(now - S.startedAt) : ''].filter(Boolean).join(' · ');
  if (right) cv.put(W - 1 - len(right), 0, right, C.purple, { b: true });
  // legend: one swatch per colour on screen
  let lx = cv.put(1, 1, '■ ', st.colorOf(null));
  lx = cv.put(lx, 1, 'main', C.dim);
  const seen = new Set();
  for (const a of [...s.agents.values()].sort((p, q) => p.startedAt - q.startedAt)) {
    const label = a.title || a.name; if (seen.has(label)) continue; seen.add(label);
    if (lx + len(label) + 5 > W - 18) { cv.put(lx, 1, '  …', C.faint); break; }
    lx = cv.put(lx, 1, '  ■ ', a.status === 'running' ? a.color : fade(a.color, 0.5));
    lx = cv.put(lx, 1, label, a.status === 'running' ? C.text : C.dim);
  }
  if (s.waits.size) {
    const msg = '● WAITING ON YOU';
    cv.put(W - 1 - len(msg), 1, msg, tick % 8 < 4 ? C.amber : fade(C.amber, 0.5), { b: true });
  }
  for (let i = 1; i < W - 1; i++) cv.put(i, 2, '━', i < 13 ? C.accent : C.rule);
}

function drawFooter(cv, W, H, f, st) {
  const y = H - 1;
  cv.fill(0, y, W, 1, C.footBg);
  const label = st.s.session.id ? st.s.session.id.slice(0, 8) : '';
  const right = fit(`${label}${f.matched === false && st.s.session.id ? ' (other folder)' : ''}`, Math.floor(W / 2));
  const o = { bg: C.footBg };
  if (f.warn) cv.put(1, y, fit(`⚠ ${f.warn}`, W - 3 - len(right)), C.amber, o);
  else {
    let x = cv.put(1, y, 's', C.accent, { ...o, b: true });
    x = cv.put(x, y, ' switch  ', C.dim, o);
    x = cv.put(x, y, 'c', C.accent, { ...o, b: true });
    x = cv.put(x, y, ' clear  ', C.dim, o);
    x = cv.put(x, y, 'o', C.accent, { ...o, b: true });
    x = cv.put(x, y, ' grid  ', C.dim, o);
    x = cv.put(x, y, 'q', C.accent, { ...o, b: true });
    cv.put(x, y, ' quit', C.dim, o);
  }
  cv.put(W - 1 - len(right), y, right, C.faint, o);
}

// ---- layout -------------------------------------------------------------------------
function render(st, { width: W, height: H, now, tick, footer = {} }) {
  const cv = new Canvas(W, H);
  const { s } = st; const S = s.session;

  if (W < 24 || H < 8) {
    cv.put(1, 0, fit('pane too small', W - 2), C.dim);
    return cv.toLines();
  }
  if (!S.id) {
    cv.put(1, 0, 'agent-flow', C.accent, { b: true });
    const mid = Math.floor(H / 2) - 2;
    cv.put(2, mid, fit('Waiting for a Copilot or Claude session in', W - 4), C.dim);
    cv.put(2, mid + 1, tailFit(tilde(footer.cwd || ''), W - 4), C.accent, { b: true });
    cv.put(2, mid + 3, fit('Start `copilot` in that folder, or press s to pick a session.', W - 4), C.faint);
    drawFooter(cv, W, H, footer, st);
    return cv.toLines();
  }

  drawHeader(cv, st, W, now, tick);
  // Vertical budget, by priority: flow (session card) + folders, then activity, then tools/session, then more agents/folders.
  const agentsAll = s.agents.size;
  const visDirs = st.visibleDirs();
  const treeNeed = (visDirs.length ? buildTree(st, S.cwd, visDirs).length : 1) + 1;
  let rest = H - 3 /*header*/ - 1 /*footer*/;
  const flowMin = 6; const foldersMin = Math.min(treeNeed, Math.max(5, Math.floor(H * 0.25)));
  rest -= flowMin + foldersMin + 1;
  // agent cards outrank the charts: they are the live part of the picture
  const agentRows = agentsAll ? Math.min(agentsAll * 5 + 1, Math.max(0, rest)) : 0;
  rest -= agentRows;
  const side = W >= 90;
  const actH = 7; const tsH = side ? 8 : 16; const statsOnlyH = 8;
  const showAct = rest >= actH + 1; if (showAct) rest -= actH + 1;
  let showTools = false, showStats = false;
  if (rest >= tsH + 1) { showTools = showStats = true; rest -= tsH + 1; }
  else if (!side && rest >= statsOnlyH + 1) { showStats = true; rest -= statsOnlyH + 1; }
  const flowH = flowMin + agentRows;
  const foldersH = foldersMin + rest; // leftovers go to folders

  let y = 3;
  const used = drawFlow(cv, st, y, Math.max(flowH, 6), W, now, tick);
  y += Math.min(used, flowH) + 1;
  if (showAct) { drawActivity(cv, st, y, actH, W, now); y += actH + 1; }
  if (showTools && side) {
    const lw = Math.floor((W - 5) / 2);
    drawTools(cv, st, 1, y, lw, tsH);
    drawStats(cv, st, 1 + lw + 3, y, W - 2 - lw - 3, tsH, now);
    y += tsH + 1;
  } else {
    if (showStats) { drawStats(cv, st, 1, y, W - 2, statsOnlyH, now); y += statsOnlyH + 1; }
    if (showTools) { drawTools(cv, st, 1, y, W - 2, tsH - statsOnlyH - 1); y += tsH - statsOnlyH; }
  }
  drawFolders(cv, st, y, Math.max(2, H - 1 - y), W, now, tick);
  drawFooter(cv, W, H, footer, st);
  return cv.toLines();
}

// ---- grid: one card per open session ----------------------------------------------------
const SPARK = '▁▂▃▄▅▆▇█';
const GRID_CARD_H = 8;

function gridLook(c, tick) {
  const main = c.mainColor || C.orange;
  switch (c.mode) {
    case 'wait': return { border: tick % 8 < 4 ? C.amber : fade(C.amber, 0.55), status: C.amber };
    case 'run': return { border: main, status: C.text };
    case 'agents': return { border: main, status: C.text };
    case 'idle': return { border: fade(main, 0.45), status: C.green };
    default: return { border: C.faint, status: C.dim };
  }
}

function gridCard(cv, x, y, w, c, i, now, tick) {
  const look = gridLook(c, tick);
  const inner = w - 4; const o = { bg: C.card };
  cv.fill(x + 1, y + 1, w - 2, GRID_CARD_H - 2, C.card);
  cv.put(x, y, '╭' + '─'.repeat(w - 2) + '╮', look.border);
  for (let j = 1; j < GRID_CARD_H - 1; j++) { cv.put(x, y + j, '│', look.border, o); cv.put(x + w - 1, y + j, '│', look.border, o); }
  cv.put(x, y + GRID_CARD_H - 1, '╰' + '─'.repeat(w - 2) + '╯', look.border);
  const badge = ` ${i < 9 ? i + 1 + ' · ' : ''}${c.toolName} `;
  cv.put(x + 2, y, fit(badge, w - 6), c.mode === 'wait' ? C.amber : look.border, { b: true });
  const ago = c.active ? 'live' : c.lastAt ? fmtDur(now - c.lastAt).split(' ')[0] + ' ago' : '';
  if (ago && len(badge) + len(ago) + 8 < w) cv.put(x + w - 3 - len(ago), y, ` ${ago} `, c.active ? C.green : C.faint);

  const name = c.name || (c.fresh ? 'New session' : 'Untitled session');
  cv.put(x + 2, y + 1, fit(name, inner - 2), C.text, { ...o, b: true });
  if (c.selected) cv.put(x + w - 3, y + 1, '◆', C.accent, o);
  cv.put(x + 2, y + 2, tailFit(tilde(c.cwd || '?'), inner), C.dim, o);
  cv.put(x + 2, y + 3, fit((c.mode === 'run' || c.mode === 'wait' ? SPIN[tick % SPIN.length] + ' ' : '') + c.text, inner), look.status, { ...o, b: true });

  // agents at work, or the model when there are none
  let ax = x + 2;
  if (c.agents.length) {
    let shown = 0;
    for (const a of c.agents) {
      const label = fit(a.name, 14);
      if (ax + len(label) + 3 > x + w - 6) break;
      ax = cv.put(ax, y + 4, '■ ', a.waiting ? C.amber : a.color, o);
      ax = cv.put(ax, y + 4, label + ' ', C.text, o);
      shown++;
    }
    if (c.agentsBusy > shown) cv.put(ax, y + 4, `+${c.agentsBusy - shown}`, C.dim, o);
  } else if (c.model) cv.put(ax, y + 4, fit(c.model, inner), C.purple, o);

  if (c.cmd) {
    const t = ` ${fmtDur(now - c.cmd.startedAt)}`;
    const nx = cv.put(x + 2, y + 5, '$ ' + fit(c.cmd.command, inner - 2 - len(t)), c.mode === 'wait' ? C.amber : C.text, o);
    cv.put(nx, y + 5, t, C.faint, o);
  } else if (c.lastPrompt) cv.put(x + 2, y + 5, fit('› ' + c.lastPrompt, inner), C.faint, o);

  const peak = Math.max(1, ...c.spark);
  for (let k = 0; k < inner; k++) {
    const v = c.spark[Math.floor((k * c.spark.length) / inner)];
    cv.put(x + 2 + k, y + 6, v ? SPARK[Math.min(7, Math.round((v / peak) * 7))] : '·', v ? c.mainColor || C.orange : C.rule, o);
  }
}

// cards: summaries from snapshot.summary(), oldest session first
function renderGrid(cards, { width: W, height: H, now, tick, footer = {} }) {
  const cv = new Canvas(W, H);
  if (W < 24 || H < 8) { cv.put(1, 0, fit('pane too small', W - 2), C.dim); return cv.toLines(); }
  let x = cv.put(1, 0, 'agent-flow', C.accent, { b: true });
  x = cv.put(x, 0, '  │  ', C.rule);
  cv.put(x, 0, `${cards.length} open session${cards.length === 1 ? '' : 's'}`, C.text, { b: true });
  const waiting = cards.filter((c) => c.mode === 'wait').length;
  if (waiting) {
    const msg = `● ${waiting} WAITING ON YOU`;
    cv.put(W - 1 - len(msg), 0, msg, tick % 8 < 4 ? C.amber : fade(C.amber, 0.5), { b: true });
  }
  for (let i = 1; i < W - 1; i++) cv.put(i, 1, '━', i < 13 ? C.accent : C.rule);

  if (!cards.length) {
    const mid = Math.floor(H / 2) - 2;
    cv.put(2, mid, fit('No open Copilot or Claude Code sessions.', W - 4), C.dim);
    cv.put(2, mid + 1, fit('Start `copilot` or `claude` and it appears here.', W - 4), C.faint);
  } else {
    const cols = Math.max(1, Math.min(cards.length, Math.floor((W - 1) / 34)));
    const cw = Math.floor((W - 2 - (cols - 1)) / cols);
    const rows = Math.max(1, Math.floor((H - 3) / GRID_CARD_H));
    const fits = cols * rows;
    cards.slice(0, fits).forEach((c, i) => {
      gridCard(cv, 1 + (i % cols) * (cw + 1), 2 + Math.floor(i / cols) * GRID_CARD_H, cw, c, i, now, tick);
    });
    if (cards.length > fits) {
      const more = `+${cards.length - fits} more · make the pane bigger`;
      cv.put(W - 1 - len(more), H - 2, more, C.faint);
    }
  }

  const y = H - 1; const o = { bg: C.footBg };
  cv.fill(0, y, W, 1, C.footBg);
  let fx = 1;
  for (const [k, label] of [['1-9', ' open  '], ['o', ' detail  '], ['q', ' quit']]) {
    fx = cv.put(fx, y, k, C.accent, { ...o, b: true });
    fx = cv.put(fx, y, label, C.dim, o);
  }
  if (footer.warn) cv.put(fx + 2, y, fit(`⚠ ${footer.warn}`, W - fx - 3), C.amber, o);
  return cv.toLines();
}

module.exports = { render, renderGrid, fmtDur, fit, Canvas, C };
