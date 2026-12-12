'use strict';
// The request feed: one row per model request and per tool call, oldest first. Fed the same
// generic events as state.js. Pure: no I/O, no clock.
const { redact } = require('./redact');

const MAX = 80;
const clip = (s, n) => { s = redact(String(s || '')); return s.length > n ? s.slice(0, n) + '…' : s; };
// ['Bash', 'Read', 'Bash'] -> 'Bash ×2, Read'; MCP tools lose their mcp__server__ prefix
function toolList(names) {
  const n = new Map();
  for (const name of names) { const s = String(name).replace(/^mcp__.+?__/, ''); n.set(s, (n.get(s) || 0) + 1); }
  const all = [...n].map(([s, c]) => (c > 1 ? `${s} ×${c}` : s));
  return all.length > 3 ? `${all.slice(0, 3).join(', ')} +${all.length - 3}` : all.join(', ');
}

// who(agentId) -> { name, color }; isDenied(callId) -> bool
function createFeed({ who, isDenied }) {
  const list = [];
  const byCall = new Map();  // toolCallId -> row
  const open = new Map();    // agent|'main' -> model row in flight
  const last = new Map();    // agent|'main' -> newest finished model row (to count the tools it asked for)
  const results = new Map(); // agent|'main' -> names of tools whose results haven't gone back to the model
  const byRef = new Map();   // request ref -> model row (to add token counts)
  let seq = 0; let prompted = false;

  function push(row) {
    Object.assign(row, { id: ++seq, endedAt: null, status: 'running', by: who(row.agent) });
    list.push(row);
    while (list.length > MAX) {
      const r = list.shift();
      if (r.callId) byCall.delete(r.callId);
      if (r.ref) byRef.delete(r.ref);
    }
    return row;
  }
  function finish(row, at, status) {
    if (row && row.status === 'running') { row.status = status; row.endedAt = Math.max(at, row.at); }
  }
  function startModel(agent, at, guessed) {
    const key = agent || 'main';
    const n = results.get(key) || [];
    const reason = n.length ? `${toolList(n)} result${n.length === 1 ? '' : 's'}` : agent ? 'task' : prompted ? 'your prompt' : 'next step';
    results.delete(key);
    if (!agent) prompted = false;
    const row = push({ kind: 'model', agent: agent || null, at, reason, guessed: !!guessed, asked: [], sent: n });
    open.set(key, row);
    return row;
  }
  function endModel(key, at, status) {
    const row = open.get(key);
    open.delete(key);
    if (!row) return;
    const i = list.indexOf(row);
    if (row.guessed && status === 'stopped' && i >= 0) list.splice(i, 1); // assumed sent, never confirmed
    else finish(row, at, status);
  }

  function observe(ev, at) {
    const key = ev.agent || 'main';
    switch (ev.t) {
      case 'user': prompted = true; results.delete('main'); break;
      case 'model.start': {
        const row = open.get(key);
        if (!row) startModel(ev.agent, at, ev.inferred);
        else if (row.guessed && !ev.inferred) { row.at = at; row.guessed = false; } // the real send time
        break;
      }
      case 'model.done': {
        const row = open.get(key) || startModel(ev.agent, at, false);
        open.delete(key);
        finish(row, at, 'ok');
        row.model = ev.model || null;
        if (typeof ev.outputTokens === 'number') row.outTok = ev.outputTokens;
        if (ev.ref) { row.ref = ev.ref; byRef.set(ev.ref, row); }
        last.set(key, row);
        break;
      }
      case 'model.usage': {
        const row = ev.ref && byRef.get(ev.ref);
        if (!row || !(ev.inputTokens || ev.outputTokens || ev.cacheReadTokens)) break;
        row.inTok = (ev.inputTokens || 0) + (ev.cacheReadTokens || 0);
        row.cacheTok = ev.cacheReadTokens || 0; row.outTok = ev.outputTokens || 0;
        break;
      }
      case 'tool.start': {
        // Another tool from the same reply: a quick first tool finished early, nothing was sent back yet.
        const early = open.get(key);
        if (early && early.guessed) { endModel(key, at, 'stopped'); results.set(key, early.sent); }
        const row = push({ kind: 'tool', agent: ev.agent || null, at, callId: ev.callId, name: ev.name,
          target: clip(ev.target, 160), detail: '', hosts: [] });
        byCall.set(ev.callId, row);
        if (last.has(key)) last.get(key).asked.push(ev.name);
        break;
      }
      case 'cmd.start': { const r = byCall.get(ev.callId); if (r) r.detail = clip(ev.command, 600); break; }
      case 'web': {
        const r = byCall.get(ev.callId);
        if (!r) break;
        if (!r.hosts.includes(ev.host)) r.hosts.push(ev.host);
        if (!r.detail && ev.url) r.detail = clip(ev.url, 600);
        break;
      }
      case 'tool.end': {
        const r = byCall.get(ev.callId);
        if (!r) break;
        const failed = ev.ok === false || (typeof ev.exitCode === 'number' && ev.exitCode !== 0);
        finish(r, at, isDenied(ev.callId) ? 'denied' : failed ? 'fail' : 'ok');
        if (typeof ev.exitCode === 'number') r.exitCode = ev.exitCode;
        if (failed && ev.error) r.error = clip(ev.error, 300);
        const k = r.agent || 'main';
        results.set(k, [...(results.get(k) || []), r.name]);
        break;
      }
      case 'turn': if (ev.state === 'idle') endModel('main', at, 'stopped'); break;
      case 'agent.end': endModel(ev.id, at, 'stopped'); break;
      case 'abort': case 'session.end':
        for (const k of [...open.keys()]) endModel(k, at, 'stopped');
        for (const r of list) finish(r, at, 'stopped');
        results.clear();
        break;
      default: break;
    }
  }

  // Newest first, ready to draw. waiting: toolCallIds that need your approval or answer.
  function rows(provider, waiting) {
    return list.map((r) => {
      const base = { id: r.id, kind: r.kind, agent: r.agent, who: r.by.name, color: r.by.color, at: r.at, endedAt: r.endedAt,
        status: r.status === 'running' && r.callId && waiting.has(r.callId) ? 'waiting' : r.status };
      if (r.kind === 'tool') {
        return { ...base, name: r.name, text: r.target, detail: r.detail || r.target, hosts: r.hosts,
          exitCode: r.exitCode ?? null, error: r.error || null };
      }
      const out = r.status === 'ok' ? (r.asked.length ? toolList(r.asked) : 'reply') : null;
      return { ...base, name: provider, text: r.reason + (out ? ` → ${out}` : ''), guessed: r.guessed, model: r.model || null,
        inTok: r.inTok ?? null, cacheTok: r.cacheTok ?? null, outTok: r.outTok ?? null };
    }).reverse();
  }

  return { observe, rows };
}

module.exports = { createFeed };
