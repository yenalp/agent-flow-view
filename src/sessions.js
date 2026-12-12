'use strict';
// Finding Copilot CLI and Claude Code sessions on disk and tailing their logs.
const fs = require('node:fs');
const path = require('node:path');

const RECENT_MS = 24 * 60 * 60 * 1000;

function readYamlish(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* missing or unreadable */ }
  return out;
}

// Clock tick (since boot) at which a process started, or null if it isn't running.
function procStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]); // field 22; the name (field 2) may contain spaces
  } catch { return null; }
}

let bootMs = null;
function procStartMs(pid) {
  const ticks = procStart(pid);
  if (ticks === null) return null;
  if (bootMs === null) bootMs = Number(/^btime (\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'))[1]) * 1000;
  return bootMs + ticks * 10; // Linux reports 100 ticks per second
}

// Copilot keeps inuse.<pid>.lock in a session's folder while it is open. Crashes leave it behind,
// so the process must be alive and older than the lock (a younger one just reused the pid).
// open-sessions-state.json is no good for this: it keeps crashed sessions for weeks.
function copilotOpen(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return false; }
  return names.some((n) => {
    const m = /^inuse\.(\d+)\.lock$/.exec(n);
    const started = m && procStartMs(m[1]);
    if (!started) return false;
    try { return fs.statSync(path.join(dir, n)).mtimeMs >= started - 2000; } catch { return false; }
  });
}

// Open sessions, newest first. With `all`, also closed ones whose log changed in the last 24h.
function listCandidates(copilotHome, now = Date.now(), all = false) {
  const stateDir = path.join(copilotHome, 'session-state');
  let open = {};
  try { open = JSON.parse(fs.readFileSync(path.join(copilotHome, 'open-sessions-state.json'), 'utf8')) || {}; } catch { /* none */ }
  let ids = [];
  try { ids = fs.readdirSync(stateDir); } catch { return []; }
  const out = [];
  for (const id of ids) {
    const file = path.join(stateDir, id, 'events.jsonl');
    const isOpen = copilotOpen(path.join(stateDir, id));
    let st = null;
    try { st = fs.statSync(file); } catch { if (!isOpen) continue; } // open, but no prompt sent yet: no log
    if (!isOpen && (!all || now - st.mtimeMs > RECENT_MS)) continue;
    const ws = readYamlish(path.join(stateDir, id, 'workspace.yaml'));
    out.push({ source: 'copilot', id, file, cwd: ws.cwd || null, name: ws.name || null, mtime: st ? st.mtimeMs : Date.parse(ws.created_at) || 0, fresh: !st,
      createdAt: Date.parse(ws.created_at) || 0, open: isOpen, working: !!(isOpen && open[id] && open[id].working) });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// ---- Claude Code -------------------------------------------------------------------
// ~/.claude/sessions/<pid>.json lists running sessions (cwd, name, status);
// transcripts live in ~/.claude/projects/<folder>/<id>.jsonl (+ <id>/subagents/agent-*.jsonl).
const metaCache = new Map(); // file -> { cwd, createdAt, name, nameAt }

function readSlice(file, start, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(len);
    const n = fs.readSync(fd, b, 0, len, start);
    return b.toString('utf8', 0, n);
  } finally { fs.closeSync(fd); }
}

function transcriptMeta(file, st) {
  let m = metaCache.get(file);
  if (!m) {
    m = { cwd: null, createdAt: 0, name: null, nameAt: -1 };
    try {
      for (const l of readSlice(file, 0, 256 * 1024).split('\n')) {
        let e; try { e = JSON.parse(l); } catch { continue; }
        if (!m.createdAt && e.timestamp) m.createdAt = Date.parse(e.timestamp) || 0;
        if (e.cwd && !e.isSidechain) { m.cwd = e.cwd; break; }
      }
    } catch { /* unreadable */ }
    metaCache.set(file, m);
  }
  if (m.nameAt !== st.mtimeMs) { // newest ai-title near the end of the file
    m.nameAt = st.mtimeMs;
    try {
      const tail = readSlice(file, Math.max(0, st.size - 128 * 1024), Math.min(st.size, 128 * 1024));
      const all = [...tail.matchAll(/"type":"ai-title","aiTitle":"((?:[^"\\]|\\.)*)"/g)];
      if (all.length) m.name = JSON.parse('"' + all[all.length - 1][1] + '"');
    } catch { /* keep old */ }
  }
  return m;
}

function listClaude(claudeHome, now = Date.now(), all = false) {
  const reg = new Map();
  let regFiles = [];
  try { regFiles = fs.readdirSync(path.join(claudeHome, 'sessions')).filter((f) => /^\d+\.json$/.test(f)); } catch { /* none */ }
  for (const f of regFiles) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(claudeHome, 'sessions', f), 'utf8'));
      const started = r && r.sessionId && r.pid ? procStart(r.pid) : null;
      if (started === null) continue;
      if (r.procStart && Number(r.procStart) !== started) continue; // pid reused by another program
      reg.set(r.sessionId, r);
    } catch { /* partial write */ }
  }
  const out = [];
  let projects = [];
  try { projects = fs.readdirSync(path.join(claudeHome, 'projects')); } catch { /* none yet */ }
  for (const p of projects) {
    const dir = path.join(claudeHome, 'projects', p);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const id = f.slice(0, -6);
      if (!all && !reg.has(id)) continue;
      const file = path.join(dir, f);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      const subDir = path.join(dir, id, 'subagents');
      let mtime = st.mtimeMs;
      try { for (const s of fs.readdirSync(subDir)) mtime = Math.max(mtime, fs.statSync(path.join(subDir, s)).mtimeMs); } catch { /* no subagents */ }
      const r = reg.get(id);
      reg.delete(id);
      if (!r && now - mtime > RECENT_MS) continue;
      const meta = transcriptMeta(file, st);
      out.push({ source: 'claude', id, file, subDir, cwd: (r && r.cwd) || meta.cwd, name: (r && r.name) || meta.name, mtime,
        createdAt: (r && Number(r.startedAt)) || meta.createdAt, open: !!r, working: !!r && r.status === 'busy' });
    }
  }
  for (const [id, r] of reg) { // open, but no prompt sent yet: the transcript will appear here
    if (!r.cwd) continue;
    const dir = path.join(claudeHome, 'projects', r.cwd.replace(/[^A-Za-z0-9]/g, '-'));
    const createdAt = Number(r.startedAt) || 0;
    out.push({ source: 'claude', id, file: path.join(dir, id + '.jsonl'), subDir: path.join(dir, id, 'subagents'), cwd: r.cwd,
      name: r.name || null, mtime: createdAt, createdAt, open: true, working: false, fresh: true });
  }
  return out;
}

// Open sessions from both tools (plus recently closed ones with `all`), newest activity first.
function listAll({ copilotHome, claudeHome, all = false }, now = Date.now()) {
  return [...listCandidates(copilotHome, now, all), ...listClaude(claudeHome, now, all)].sort((a, b) => b.mtime - a.mtime);
}

const within = (child, parent) => !!child && !!parent && (child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/'));

// Q5 rule: exact folder match > nested folder match > most recent open session.
function choose(cands, cwd) {
  const exact = cands.filter((c) => c.cwd === cwd);
  if (exact.length) return { cand: exact[0], matched: true };
  const nested = cands.filter((c) => within(cwd, c.cwd) || within(c.cwd, cwd))
    .sort((a, b) => b.cwd.length - a.cwd.length || b.mtime - a.mtime);
  if (nested.length) return { cand: nested[0], matched: true };
  const open = cands.filter((c) => c.open);
  if (open.length) return { cand: open[0], matched: false };
  return { cand: null, matched: false };
}

// Incremental reader: returns complete new lines since the last call.
function createTail(file) {
  let offset = 0; let partial = Buffer.alloc(0); // bytes after the last newline (may end mid-character)
  return {
    read() {
      let st;
      try { st = fs.statSync(file); } catch { return []; }
      if (st.size < offset) { offset = 0; partial = Buffer.alloc(0); } // truncated / replaced
      if (st.size === offset) return [];
      const fd = fs.openSync(file, 'r');
      const chunks = [partial];
      try {
        while (offset < st.size) {
          const b = Buffer.alloc(Math.min(1 << 20, st.size - offset));
          const n = fs.readSync(fd, b, 0, b.length, offset);
          if (n <= 0) break;
          chunks.push(b.subarray(0, n));
          offset += n;
        }
      } finally { fs.closeSync(fd); }
      const all = Buffer.concat(chunks);
      const nl = all.lastIndexOf(0x0a);
      if (nl < 0) { partial = all; return []; }
      partial = all.subarray(nl + 1);
      return all.toString('utf8', 0, nl).split('\n').filter((l) => l.trim());
    },
  };
}

// Reads a session's main log plus (Claude) its subagent logs; yields parsed records in time order.
function createSessionTail(cand) {
  const tails = new Map([[cand.file, { tail: createTail(cand.file), agent: null }]]);
  return {
    read() {
      if (cand.subDir) {
        try {
          for (const f of fs.readdirSync(cand.subDir)) {
            const m = /^agent-(.+)\.jsonl$/.exec(f);
            const full = path.join(cand.subDir, f);
            if (m && !tails.has(full)) tails.set(full, { tail: createTail(full), agent: m[1] });
          }
        } catch { /* none yet */ }
      }
      const items = []; let seq = 0;
      for (const { tail, agent } of tails.values()) {
        let ts = 0;
        for (const line of tail.read()) {
          let e = null;
          try { e = JSON.parse(line); } catch { /* reported by the caller */ }
          if (e && typeof e.timestamp === 'string') ts = Date.parse(e.timestamp) || ts;
          items.push({ e, line, agent, ts, seq: seq++ });
        }
      }
      if (tails.size > 1) items.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
      return items;
    },
  };
}

module.exports = { listCandidates, listClaude, listAll, choose, createTail, createSessionTail, readYamlish };
