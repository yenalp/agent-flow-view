'use strict';
// Generic events -> current picture of the session. Pure: no I/O, no clock reads
// (callers pass `now` to prune()), so it can be fed live, caught up, or replayed.
const path = require('node:path');
const os = require('node:os');
const { createFeed } = require('./feed');

const AGENT_COLORS = ['#3ddc84', '#a29bfe', '#4fd6e8', '#ff6b9d', '#feca57', '#54a0ff', '#e056fd', '#7bed9f'];
const MAIN_COLOR = '#ff9f43';
const HISTORY_MS = 15 * 60 * 1000; // activity chart memory
const DONE_LINGER_MS = 5000;   // completed agent cards fade after this
const CMD_LINGER_MS = 8000;
const CALL_LINGER_MS = 4000;  // finished tool capsules fade after this    // finished commands stay visible under their folder

// Best guess at where a shell command really ran: Copilot only logs the session cwd,
// so honour a leading `cd <dir> &&` / `cd <dir>;`. Guesses are flagged for display.
function guessDir(command, base) {
  const m = /^\s*(?:pushd|cd)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;|\n)/.exec(command || '');
  if (!m) return { dir: base, guessed: false };
  let p = m[1] || m[2] || m[3];
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  if (p.includes('$')) return { dir: base, guessed: false };
  return { dir: path.resolve(base || '/', p), guessed: true };
}

function createState(init = {}) {
  const s = {
    session: { id: init.id || null, cwd: init.cwd || null, repoRoot: null, name: init.name || null, model: null, version: null,
      startedAt: null, turn: 'idle', turnAt: 0, ended: false, lastTool: null, tool: init.tool || 'copilot' },
    agents: new Map(),   // agentId -> card
    cmds: new Map(),     // toolCallId -> command
    waits: new Map(),    // key -> { agent, kind, text, since }
    dirs: new Map(),     // absolute dir -> { path, heat, lastAt, agent }
    toolOwner: new Map(),// toolCallId -> agentId | null (main agent)
    mainTools: new Set(),
    colorIdx: 0,
    lastAt: 0,
    hist: [],             // { at, color } per tool call, for the activity chart
    toolCounts: new Map(),// toolName -> calls
    web: new Map(),       // host -> { host, calls, lastAt, agent, urls, via, guessed, running:Set }
    webByCall: new Map(), // toolCallId -> [host]
    calls: new Map(),     // toolCallId -> { id, agent, name, target, status, startedAt, endedAt }
    webTentative: new Map(), // toolCallId -> [web events] not yet proven to have run
    callOk: new Set(),        // tool calls that really ran (approved / no prompt / finished)
    callDenied: new Set(),
    cloud: { provider: null, endpoint: null, model: null, calls: 0, inflight: new Map(), lastAt: 0, lastDurationMs: null,
      lastTtftMs: null, inTok: 0, outTok: 0, cacheTok: 0, lastOut: null, helpers: new Map() },
    clearedAt: 0,         // folders touched before this are hidden (Clear button / c key)
    stats: { web: 0, turns: 0, tools: 0, agents: 0, cmdOk: 0, cmdFail: 0, files: new Set(), outTokens: 0 },
  };

  const feed = createFeed({
    who: (id) => ({ name: id ? (s.agents.get(id)?.name || 'agent') : 'main', color: colorOf(id) }),
    isDenied: (callId) => s.callDenied.has(callId),
  });
  const colorOf = (agentId) => (agentId && s.agents.get(agentId)?.color) || MAIN_COLOR;

  function touchDir(dir, at, agent) {
    if (!dir) return;
    let d = s.dirs.get(dir);
    if (!d) { d = { path: dir, heat: 0, lastAt: 0, agent: null }; s.dirs.set(dir, d); }
    d.heat++;
    if (at >= d.lastAt) { d.lastAt = at; d.agent = agent || null; }
  }

  // A web event becomes real only once its tool call is known to have run.
  function commitWeb(ev, at) {
    if (ev.host === 'git remote' && init.resolveGitHost) {
      const h = init.resolveGitHost(s.session.repoRoot || s.session.cwd);
      if (h) ev = { ...ev, host: h };
    }
    apply({ ...ev, t: '__web_commit__', at });
  }
  function confirmCall(id, at) {
    if (s.callOk.size > 2000) s.callOk.clear();
    s.callOk.add(id);
    const list = s.webTentative.get(id);
    s.webTentative.delete(id);
    for (const e of list || []) commitWeb(e, e.at || at);
  }
  // No approval prompt within 1.5s of starting = the tool was allowed to run straight away.
  function sweepTentative(at) {
    if (init.confirmWebOnResult) return; // source never logs approval prompts: wait for the result
    for (const [id, list] of s.webTentative) {
      if (at - list[0].at < 1500) continue;
      let waiting = false;
      for (const w of s.waits.values()) if (w.callId === id) { waiting = true; break; }
      if (!waiting) confirmCall(id, at);
    }
  }

  function apply(ev) {
    const at = ev.at || 0;
    if (s.webTentative.size && ev.t !== '__web_commit__') sweepTentative(at);
    if (at > s.lastAt) s.lastAt = at;
    const gone = ev.t === 'model.start' && ev.agent && s.agents.has(ev.agent) && s.agents.get(ev.agent).status !== 'running';
    if (!gone) feed.observe(ev, at); // a finished agent sends nothing more
    const S = s.session;
    switch (ev.t) {
      case 'session.start':
        if (ev.id) S.id = ev.id;
        if (ev.cwd) S.cwd = ev.cwd;
        if (ev.gitRoot) S.repoRoot = ev.gitRoot;
        if (ev.model) S.model = ev.model;
        if (ev.version) S.version = ev.version;
        if (!S.startedAt) S.startedAt = at;
        S.ended = false;
        break;
      case 'session.cwd':
        if (ev.live) S.liveCwd = ev.cwd; else S.cwd = ev.cwd; // live: shell cwd drifted (cd persists), session folder unchanged
        if (ev.gitRoot && (!ev.live || !S.repoRoot)) S.repoRoot = ev.gitRoot;
        break;
      case 'session.model': if (ev.model) S.model = ev.model; break;
      case 'session.name': if (ev.name) S.name = ev.name; break;
      case 'session.end':
        S.ended = true; S.turn = 'idle'; S.turnAt = at;
        for (const a of s.agents.values()) if (a.status === 'running') { a.status = 'done'; a.endedAt = at; }
        s.waits.clear(); s.mainTools.clear(); s.cloud.inflight.clear();
        break;
      case 'tokens':
        if (typeof ev.n === 'number') s.stats.outTokens += ev.n;
        break;
      case 'user':
        s.stats.turns++;
        S.lastPrompt = ev.text || S.lastPrompt || null; S.lastPromptAt = at;
        S.turn = 'thinking'; S.turnAt = at; S.ended = false;
        for (const [id, a] of s.agents) if (a.status === 'failed') s.agents.delete(id);
        break;
      case 'turn':
        S.turn = ev.state; S.turnAt = at;
        if (ev.state === 'idle') { s.mainTools.clear(); s.cloud.inflight.delete('main'); }
        break;
      case 'abort':
        S.turn = 'idle'; S.turnAt = at;
        for (const a of s.agents.values()) if (a.status === 'running') { a.status = 'failed'; a.endedAt = at; a.note = 'aborted'; }
        for (const c of s.cmds.values()) if (c.status === 'running') { c.status = 'fail'; c.endedAt = at; }
        for (const k of s.calls.values()) if (k.status === 'running') { k.status = 'fail'; k.endedAt = at; }
        s.waits.clear(); s.mainTools.clear(); s.cloud.inflight.clear();
        for (const h of s.cloud.helpers.values()) h.inflight = 0;
        break;

      case 'agent.start':
        s.stats.agents++;
        s.agents.set(ev.id, {
          id: ev.id, callId: ev.callId, name: ev.name || 'agent', title: ev.title, desc: ev.desc,
          status: 'running', startedAt: at, endedAt: null, tools: 0, lastTool: null,
          color: AGENT_COLORS[s.colorIdx++ % AGENT_COLORS.length],
        });
        break;
      case 'agent.end': {
        const a = s.agents.get(ev.id);
        s.cloud.inflight.delete(ev.id);
        if (!a || a.status !== 'running') break; // already ended (e.g. handback then end_turn)
        a.status = ev.ok ? 'done' : 'failed';
        a.endedAt = at;
        if (typeof ev.tools === 'number') a.tools = ev.tools;
        if (typeof ev.durationMs === 'number') a.durationMs = ev.durationMs;
        break;
      }

      case 'tool.start': {
        const owner = ev.agent && s.agents.has(ev.agent) ? ev.agent : null;
        s.toolOwner.set(ev.callId, owner);
        s.cloud.inflight.delete(owner || 'main'); // its reply is still arriving: nothing new was sent yet
        s.stats.tools++;
        if (ev.name !== 'task') s.calls.set(ev.callId, { id: ev.callId, agent: owner, name: ev.name, target: ev.target || '', status: 'running', startedAt: at, endedAt: null });
        s.toolCounts.set(ev.name, (s.toolCounts.get(ev.name) || 0) + 1);
        s.hist.push({ at, color: colorOf(owner) });
        if (owner) { const a = s.agents.get(owner); a.tools++; a.lastTool = ev.name; }
        else if (ev.name !== 'task') { s.mainTools.add(ev.callId); S.lastTool = ev.name; }
        break;
      }
      case 'web':
        if (s.callDenied.has(ev.callId)) break;
        if (s.callOk.has(ev.callId)) commitWeb(ev, at);
        else { if (!s.webTentative.has(ev.callId)) s.webTentative.set(ev.callId, []); s.webTentative.get(ev.callId).push(ev); }
        break;
      case 'model.start':
        if (ev.agent && s.agents.has(ev.agent) && s.agents.get(ev.agent).status !== 'running') break; // finished agent
        if (ev.inferred || !s.cloud.inflight.has(ev.agent || 'main')) s.cloud.inflight.set(ev.agent || 'main', at);
        else s.cloud.inflight.set(ev.agent || 'main', Math.min(at, s.cloud.inflight.get(ev.agent || 'main')));
        break;
      case 'model.done': {
        const C = s.cloud;
        C.inflight.delete(ev.agent || 'main');
        C.calls++; C.lastAt = at;
        if (ev.model && (!ev.agent || !C.model)) C.model = ev.model;
        if (typeof ev.outputTokens === 'number') C.lastOut = ev.outputTokens;
        break;
      }
      case 'model.usage': {
        const C = s.cloud;
        if (ev.provider) C.provider = ev.provider;
        if (ev.endpoint) C.endpoint = ev.endpoint;
        if (typeof ev.durationMs === 'number') C.lastDurationMs = ev.durationMs;
        if (typeof ev.ttftMs === 'number') C.lastTtftMs = ev.ttftMs;
        C.inTok += ev.inputTokens || 0; C.outTok += ev.outputTokens || 0; C.cacheTok += ev.cacheReadTokens || 0;
        break;
      }
      case 'helper.start': {
        const h = s.cloud.helpers.get(ev.model) || { model: ev.model, calls: 0, inflight: 0, lastAt: 0, lastDurationMs: null };
        h.inflight++; h.lastAt = at; s.cloud.helpers.set(ev.model, h);
        break;
      }
      case 'helper.done': {
        let h = s.cloud.helpers.get(ev.model);
        if (!h) {
          h = [...s.cloud.helpers.values()].find((x) => x.inflight > 0);
          if (!h) { h = { model: ev.model, calls: 0, inflight: 1, lastAt: 0, lastDurationMs: null }; s.cloud.helpers.set(ev.model, h); }
        }
        h.inflight = Math.max(0, h.inflight - 1); h.calls++; h.lastAt = at;
        if (typeof ev.durationMs === 'number') h.lastDurationMs = ev.durationMs;
        break;
      }
      case '__web_commit__': {
        const owner = s.toolOwner.has(ev.callId) ? s.toolOwner.get(ev.callId) : (ev.agent && s.agents.has(ev.agent) ? ev.agent : null);
        let w = s.web.get(ev.host);
        if (!w) { w = { host: ev.host, calls: 0, lastAt: 0, agent: null, urls: [], via: ev.via, guessed: true, running: new Set() }; s.web.set(ev.host, w); }
        w.calls++; s.stats.web++;
        w.lastAt = Math.max(w.lastAt, at); w.agent = owner; w.via = ev.via;
        if (!ev.guessed) w.guessed = false;
        if (ev.url) w.urls = [ev.url, ...w.urls.filter((u) => u !== ev.url)].slice(0, 5);
        w.running.add(ev.callId);
        if (!s.webByCall.has(ev.callId)) s.webByCall.set(ev.callId, []);
        s.webByCall.get(ev.callId).push(ev.host);
        break;
      }
      case 'tool.end': {
        if (s.webTentative.has(ev.callId) && !s.callDenied.has(ev.callId)) confirmCall(ev.callId, at); // it ran
        s.mainTools.delete(ev.callId);
        { const k = s.calls.get(ev.callId); if (k && k.status === 'running') { k.status = ev.ok === false ? 'fail' : 'ok'; k.endedAt = at; } }
        for (const h of s.webByCall.get(ev.callId) || []) s.web.get(h)?.running.delete(ev.callId);
        s.webByCall.delete(ev.callId);
        const c = s.cmds.get(ev.callId);
        if (c && c.status === 'running') {
          const failed = ev.ok === false || (typeof ev.exitCode === 'number' && ev.exitCode !== 0);
          c.status = failed ? 'fail' : 'ok';
          if (failed) s.stats.cmdFail++; else s.stats.cmdOk++;
          c.exitCode = ev.exitCode;
          c.endedAt = at;
        }
        break;
      }
      case 'cmd.start': {
        const { dir, guessed } = guessDir(ev.command, S.liveCwd || S.cwd);
        const agent = s.toolOwner.has(ev.callId) ? s.toolOwner.get(ev.callId) : ev.agent;
        s.cmds.set(ev.callId, { id: ev.callId, agent, command: ev.command, desc: ev.desc, dir, guessed,
          status: 'running', startedAt: at, endedAt: null, exitCode: null });
        touchDir(dir, at, agent);
        break;
      }
      case 'file.changed': {
        const agent = ev.agent || (ev.callId && s.toolOwner.get(ev.callId)) || null;
        const abs = path.isAbsolute(ev.path) ? ev.path : path.resolve(S.cwd || '/', ev.path);
        s.stats.files.add(abs);
        touchDir(path.dirname(abs), at, agent);
        break;
      }

      case 'wait.start':
        s.waits.set(ev.key, { agent: ev.agent && s.agents.has(ev.agent) ? ev.agent : null, kind: ev.kind, text: ev.text, since: at, callId: ev.callId || null });
        break;
      case 'wait.end':
        s.waits.delete(ev.key);
        if (ev.callId && ev.result) {
          if (/^approved/.test(ev.result)) confirmCall(ev.callId, at);
          else { s.callDenied.add(ev.callId); s.webTentative.delete(ev.callId); } // denied / cancelled: never ran
        }
        break;
      default:
        break;
    }
  }

  function prune(now) {
    if (s.webTentative.size) sweepTentative(now);
    for (const [id, a] of s.agents) {
      if (a.status === 'done' && now - a.endedAt > DONE_LINGER_MS) s.agents.delete(id);
    }
    for (const [id, c] of s.cmds) {
      if (c.status !== 'running' && now - c.endedAt > CMD_LINGER_MS) s.cmds.delete(id);
    }
    if (s.toolOwner.size > 5000) s.toolOwner.clear();
    for (const [id, k] of s.calls) if (k.status !== 'running' && now - k.endedAt > CALL_LINGER_MS) s.calls.delete(id);
    if (s.calls.size > 300) for (const id of [...s.calls.keys()].slice(0, s.calls.size - 300)) s.calls.delete(id);
    let i = 0;
    while (i < s.hist.length && now - s.hist[i].at > HISTORY_MS) i++;
    if (i) s.hist.splice(0, i);
  }

  // Folders worth showing: touched since your last prompt (or since Clear), plus any with a running command.
  function visibleDirs() {
    const since = Math.max(s.session.lastPromptAt || 0, s.clearedAt || 0);
    const running = new Set();
    for (const c of s.cmds.values()) if (c.status === 'running') running.add(c.dir);
    return [...s.dirs.values()].filter((d) => d.lastAt >= since || running.has(d.path));
  }
  function visibleWeb() {
    const since = Math.max(s.session.lastPromptAt || 0, s.clearedAt || 0);
    return [...s.web.values()].filter((w) => w.lastAt >= since || w.running.size);
  }
  // Outside the repo = not under the git root (or the session folder when there is no git root).
  function isOutside(p) {
    const root = s.session.repoRoot || s.session.cwd;
    if (!root || !p) return false;
    return !(p === root || p.startsWith(root.endsWith('/') ? root : root + '/'));
  }
  function pendingCalls() { const p = new Set(); for (const w of s.waits.values()) if (w.callId) p.add(w.callId); return p; }
  function clearDirs(now) { s.clearedAt = now; }

  // Anything moving on screen? (drives the frame rate)
  function isActive(now) {
    if (now - s.lastAt > 10 * 60 * 1000) return false; // stale log: nothing is really moving
    if (s.cloud.inflight.size) return true;
    for (const h of s.cloud.helpers.values()) if (h.inflight) return true;
    if (s.waits.size || s.mainTools.size) return true;
    for (const a of s.agents.values()) if (a.status === 'running' || now - (a.endedAt || 0) < DONE_LINGER_MS) return true;
    for (const c of s.cmds.values()) if (c.status === 'running' || now - (c.endedAt || 0) < CMD_LINGER_MS) return true;
    for (const w of s.web.values()) if (w.running.size || now - w.lastAt < 3000) return true;
    if (s.session.turn === 'thinking' && !s.session.ended) return true;
    return false;
  }

  // Rows for the request feed, newest first.
  function requests() {
    const waiting = pendingCalls();
    for (const key of s.waits.keys()) waiting.add(key); // questions are keyed by their tool call
    return feed.rows(s.cloud.provider || (s.session.tool === 'claude' ? 'Anthropic' : 'GitHub Copilot'), waiting);
  }

  return { s, requests, apply, prune, isActive, colorOf, visibleDirs, visibleWeb, isOutside, clearDirs, pendingCalls };
}

// Main turn over but background agents still going: it isn't your turn yet.
function waitingOnAgents(s) {
  const n = [...s.agents.values()].filter((a) => a.status === 'running').length;
  return n ? `Waiting for ${n} agent${n === 1 ? '' : 's'}` : null;
}

module.exports = { createState, waitingOnAgents, guessDir, MAIN_COLOR, AGENT_COLORS, DONE_LINGER_MS, CMD_LINGER_MS };
