'use strict';
// Start time and command line of a running process. Linux reads /proc; macOS (and other
// systems without /proc) asks ps. Used to tell an open session from one whose pid was reused.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function alive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

let bootMs = null;
// { startMs, ticks, cmd } or null. `ticks` is the raw start time Claude Code records on Linux.
function linuxInfo(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]); // field 22; the name (field 2) may contain spaces
    if (bootMs === null) bootMs = Number(/^btime (\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'))[1]) * 1000;
    let cmd = '';
    try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch { /* not ours */ }
    return { startMs: bootMs + ticks * 10, ticks, cmd }; // Linux reports 100 ticks per second
  } catch { return null; }
}

// `ps -o lstart=,args=` prints e.g. "Sat Dec 12 17:20:11 2026 /usr/local/bin/node …" (local time).
function parsePs(out) {
  const t = String(out).trim().split(/\s+/);
  if (t.length < 6) return null;
  const startMs = Date.parse(t.slice(1, 5).join(' '));
  if (!Number.isFinite(startMs)) return null;
  return { startMs, ticks: null, cmd: t.slice(5).join(' ') };
}

function runPs(pid) {
  try {
    return execFileSync('ps', ['-o', 'lstart=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } });
  } catch { return ''; }
}

const PS_TTL_MS = 30_000;
const psCache = new Map(); // pid -> { at, info }
function psInfo(pid, now = Date.now()) {
  if (!alive(pid)) { psCache.delete(String(pid)); return null; }
  const hit = psCache.get(String(pid));
  if (hit && now - hit.at < PS_TTL_MS) return hit.info;
  const info = parsePs(proc.runPs(pid));
  psCache.set(String(pid), { at: now, info });
  return info;
}

// The process names Copilot CLI and Claude Code run under (directly or via node/bun).
const looksLikeAgent = (cmd) => /copilot|claude|node|bun/i.test(cmd || '');

// Mutable so tests can swap the platform implementation.
const proc = {
  info: process.platform === 'linux' ? linuxInfo : psInfo,
  runPs,
  usesTicks: process.platform === 'linux',
};

module.exports = { proc, linuxInfo, psInfo, parsePs, looksLikeAgent, alive, _psCache: psCache };
