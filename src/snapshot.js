'use strict';
// State -> plain JSON for the GTK app (agent-flow --stream). One snapshot per line.
const path = require('node:path');
const { MAIN_COLOR, waitingOnAgents } = require('./state');

const WINDOW_MS = 5 * 60 * 1000;

function sessionMode(s, now) {
  const S = s.session;
  const waits = [...s.waits.values()];
  if (waits.length) {
    const w = waits.find((x) => !x.agent) || waits[0];
    return { mode: 'wait', text: `${w.agent ? 'Agent needs you' : 'Waiting for you'} · ${w.text}` };
  }
  if (S.ended) return { mode: 'ended', text: 'Session ended' };
  if (s.lastAt && now - s.lastAt > 10 * 60 * 1000) return { mode: 'quiet', text: 'Quiet' };
  if (s.mainTools.size) return { mode: 'run', text: `Running ${S.lastTool || 'tool'}` };
  if (S.turn === 'thinking' || now - S.turnAt < 1500) return { mode: 'run', text: 'Thinking' };
  const agents = waitingOnAgents(s);
  if (agents) return { mode: 'agents', text: agents };
  return { mode: 'idle', text: 'Idle · your turn' };
}

function snapshot(st, now, extra = {}) {
  const { s } = st; const S = s.session;
  const pending = st.pendingCalls();
  const rel = (p) => {
    if (!S.cwd) return p;
    const r = path.relative(S.cwd, p);
    return r.startsWith('..') || path.isAbsolute(r) ? p : (r || '.');
  };
  const waitOf = (id) => { for (const w of s.waits.values()) if (w.agent === id) return w.text; return null; };
  return {
    now,
    mainColor: MAIN_COLOR,
    session: S.id ? {
      tool: S.tool, toolName: S.tool === 'claude' ? 'Claude Code' : 'Copilot',
      id: S.id, cwd: S.cwd, repoRoot: S.repoRoot || S.cwd, name: S.name, model: S.model, version: S.version,
      startedAt: S.startedAt, turnAt: S.turnAt, lastTool: S.lastTool,
      lastPrompt: S.lastPrompt || null, lastPromptAt: S.lastPromptAt || null,
      ...sessionMode(s, now),
      mainWaiting: [...s.waits.values()].some((w) => !w.agent),
    } : null,
    agents: [...s.agents.values()].sort((a, b) => a.startedAt - b.startedAt).map((a) => ({
      id: a.id, name: a.name, title: a.title || null, desc: a.desc || '', status: a.status, note: a.note || null,
      startedAt: a.startedAt, endedAt: a.endedAt, durationMs: a.durationMs ?? null, tools: a.tools,
      lastTool: a.lastTool, color: a.color, waiting: waitOf(a.id),
    })),
    cmds: [...s.cmds.values()].sort((a, b) => a.startedAt - b.startedAt).map((c) => ({
      id: c.id, agent: c.agent || null, command: c.command, desc: c.desc || '', dir: c.dir, guessed: c.guessed,
      status: c.status, startedAt: c.startedAt, endedAt: c.endedAt, exitCode: c.exitCode, pending: pending.has(c.id),
    })),
    dirs: st.visibleDirs().sort((a, b) => b.lastAt - a.lastAt).map((d) => ({
      path: d.path, rel: rel(d.path), heat: d.heat, lastAt: d.lastAt, agent: d.agent || null, outside: st.isOutside(d.path),
    })),
    web: st.visibleWeb().sort((a, b) => b.lastAt - a.lastAt).map((w) => ({
      host: w.host, calls: w.calls, lastAt: w.lastAt, agent: w.agent || null, urls: w.urls, via: w.via,
      guessed: w.guessed, running: w.running.size > 0, pending: w.running.size > 0 && [...w.running].every((id) => pending.has(id)),
    })),
    cloud: (s.cloud.calls || s.cloud.inflight.size || s.cloud.helpers.size) ? {
      provider: s.cloud.provider || 'GitHub Copilot', endpoint: s.cloud.endpoint, model: s.cloud.model || S.model,
      calls: s.cloud.calls, lastAt: s.cloud.lastAt, lastDurationMs: s.cloud.lastDurationMs, lastTtftMs: s.cloud.lastTtftMs,
      inTok: s.cloud.inTok, outTok: s.cloud.outTok, cacheTok: s.cloud.cacheTok, lastOut: s.cloud.lastOut,
      inflight: [...s.cloud.inflight].map(([k, since]) => ({ agent: k === 'main' ? null : k, since })),
      helpers: [...s.cloud.helpers.values()].map((h) => ({ ...h })),
    } : null,
    calls: [...s.calls.values()].sort((a, b) => a.startedAt - b.startedAt).map((k) => ({
      id: k.id, agent: k.agent || null, name: k.name, target: k.target, status: k.status, pending: pending.has(k.id), startedAt: k.startedAt, endedAt: k.endedAt,
    })),
    requests: st.requests(),
    hist: s.hist.filter((e) => now - e.at < WINDOW_MS).map((e) => [e.at, e.color]),
    tools: [...s.toolCounts].sort((a, b) => b[1] - a[1]),
    stats: { ...s.stats, files: s.stats.files.size, dirsTotal: s.dirs.size, outTokens: Math.max(s.stats.outTokens, s.cloud.outTok) },
    ...extra,
  };
}

const SPARK_N = 30; // 10 s buckets over the last 5 minutes

// One grid card's worth of a session: what it's doing now, without the full detail.
function summary(st, now, extra = {}) {
  const { s } = st; const S = s.session;
  const waitOf = (id) => [...s.waits.values()].some((w) => w.agent === id);
  const busy = [...s.agents.values()].filter((a) => a.status === 'running' || waitOf(a.id))
    .sort((a, b) => a.startedAt - b.startedAt);
  const cmd = [...s.cmds.values()].filter((c) => c.status === 'running').sort((a, b) => b.startedAt - a.startedAt)[0];
  const spark = new Array(SPARK_N).fill(0);
  for (const e of s.hist) {
    const age = now - e.at;
    if (age >= 0 && age < SPARK_N * 10_000) spark[SPARK_N - 1 - Math.floor(age / 10_000)]++;
  }
  return {
    id: S.id, tool: S.tool, toolName: S.tool === 'claude' ? 'Claude Code' : 'Copilot', name: S.name, cwd: S.cwd,
    model: S.model, startedAt: S.startedAt, lastAt: s.lastAt || null, lastPrompt: S.lastPrompt || null,
    ...sessionMode(s, now),
    mainColor: MAIN_COLOR,
    agents: busy.slice(0, 4).map((a) => ({ name: a.title || a.name, color: a.color, waiting: waitOf(a.id) })),
    agentsBusy: busy.length,
    cmd: cmd ? { command: String(cmd.command).split('\n')[0], startedAt: cmd.startedAt, agent: cmd.agent || null } : null,
    cloudBusy: s.cloud.inflight.size > 0,
    spark,
    tools: s.stats.tools,
    active: st.isActive(now),
    ...extra,
  };
}

module.exports = { snapshot, sessionMode, summary };
