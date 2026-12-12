'use strict';
// The ONLY module that knows GitHub Copilot CLI's events.jsonl vocabulary.
// It translates raw Copilot events into copilot-flow's small generic event set:
//
//   session.start {cwd, model, version, id}   session.cwd {cwd}   session.model {model}
//   session.end   user   turn {state}   abort
//   agent.start {id, name, title, desc}   agent.end {id, ok, durationMs, tools}
//   tool.start {callId, agent, name}      tool.end {callId, ok, exitCode}
//   cmd.start {callId, agent, command, desc}
//   file.changed {path, op, agent}
//   wait.start {key, agent, kind, text}   wait.end {key}
//
// Every generic event carries `t` (type) and `at` (epoch ms).
// When Copilot changes its format, fix it here; nothing else should need to change.

// Copilot events we understand but deliberately don't draw.
const IGNORED = new Set([
  'assistant.message', 'assistant.intent', 'human_response.recorded',
  'instruction.update', 'instruction.update_delivery',
  'session.auto_mode_resolved', 'session.binary_asset', 'session.info',
  'session.tool_baseline', 'session.usage_checkpoint', 'session.usage_record',
  'session.warning', 'session.error', 'session.idle', 'session.compaction_start', 'session.compaction_complete',
  'subagent.configured', 'subagent.selected',
  'system.message', 'system.notification',
  'hook.start', 'hook.end',
  'tool.execution_partial_result', 'tool.execution_progress', 'tool.user_requested',
]);
const IGNORED_PREFIXES = ['model.', 'skill.'];

// ---- web detection ----------------------------------------------------------------
// A URL only counts when the command runs a network tool (so SVG xmlns="http://www.w3.org…"
// inside a heredoc doesn't light up the globe). Hosts guessed from the tool alone are flagged.
const NET_TOOL = /(^|[\s;&|(`])(curl|wget|http|https|xh|gh|git|aws|az|gcloud|kubectl|ssh|scp|rsync|docker|podman|npm|npx|pnpm|yarn|bun|pip3?|uv|cargo|go|brew|terraform|helm|playwright)(?=\s|$)/;
const LOCAL_HOST = /^(localhost|127\.|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal)/i;
const NOISE_HOST = /(^|\.)w3\.org$|^schemas\.|^xmlns|^json-schema\.org$/i;
const B = '(^|[\\s;&|(`])';
// Commands that always talk to a server when they run (no cache path). Package installs
// (npm/npx/pip) are deliberately NOT here: they may be served from a local cache.
const GUESSES = [
  [new RegExp(B + 'gh\\s+(api|pr|issue|repo|run|release|search|workflow|gist|browse)\\b'), 'api.github.com', 'gh CLI'],
  [new RegExp(B + 'git\\s+(push|pull|fetch|clone|ls-remote)\\b'), 'git remote', 'git'],
  [new RegExp(B + 'aws\\s+(?!configure\\b|--version\\b|help\\b)[a-z]'), 'AWS API', 'aws CLI'],
  [new RegExp(B + '(docker|podman)\\s+(pull|push|login)\\b'), 'container registry', 'docker'],
];

// Short human label for what a tool call is working on.
function toolTarget(name, a) {
  const base = (p) => String(p).replace(/\/+$/, '').split('/').pop() || String(p);
  if (!a || typeof a !== 'object') return '';
  if (a.path && /^(view|edit|create|apply_patch|str_replace|read)/.test(name)) return base(a.path);
  if (a.pattern) return String(a.pattern);
  if (name === 'bash') return a.description || String(a.command || '').split('\n')[0];
  if (a.url) return (/^[a-z]+:\/\/([^\/?#]+)/i.exec(a.url) || [])[1] || a.url;
  if (a.query) return String(a.query);
  if (a.skill) return String(a.skill);
  if (a.agent_id) return String(a.agent_id).slice(0, 12);
  if (a.shellId !== undefined) return `shell ${a.shellId}`;
  if (a.path) return base(a.path);
  return '';
}

// Heredoc bodies are data (cat > file <<EOF … EOF) unless they feed an interpreter (python3 - <<EOF).
// Returns the shell text with bodies removed, plus the bodies that are code.
const INTERP = /\b(python3?|node|bash|sh|zsh|ruby|perl|deno|bun|php)\b/;
const NET_API = /\burlopen\(|\brequests\.(get|post|put|patch|delete|head|request|Session)\b|\bhttp\.client\b|\bhttpx\.|\bfetch\(|\baxios\b|\bhttps?\.(get|request)\(|\burllib\.request\b|\bnew WebSocket\(|\bcurl\s|\bwget\s/;
function splitHeredocs(cmd) {
  const code = [];
  const shell = cmd.replace(/([^\n]*?)<<-?[ \t]*(['"]?)(\w+)\2([^\n]*)\n([\s\S]*?)\n[ \t]*\3[ \t]*(?=\n|$)/g,
    (m, head, q, tag, rest, body) => { if (INTERP.test(head)) code.push(body); return `${head}<<${tag}${rest}`; });
  return { shell, code };
}
const URL_RE = /\b(?:https?|wss?):\/\/([^\/\s'"`<>)\]]+)([^\s'"`<>)]*)/g;
function hostOf(raw) {
  const host = raw.replace(/^[^@]*@/, '').replace(/:\d+$/, '').toLowerCase();
  if (!host || LOCAL_HOST.test(host) || NOISE_HOST.test(host)) return null;
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(host) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  return host;
}

function webFromCommand(full) {
  const out = new Map();
  if (!full) return [];
  const { shell: cmd, code } = splitHeredocs(full);
  for (const body of code) { // scripts piped into an interpreter: only real network APIs count
    if (!NET_API.test(body)) continue;
    let found = false;
    for (const m of body.matchAll(URL_RE)) { const h = hostOf(m[1]); if (h && !out.has(h)) { out.set(h, { host: h, url: m[0], guessed: false }); found = true; } }
    if (!found && !out.has('unknown host (script)')) out.set('unknown host (script)', { host: 'unknown host (script)', url: null, guessed: true, via: 'script' });
  }
  if (!NET_TOOL.test(cmd)) return [...out.values()];
  for (const m of cmd.matchAll(URL_RE)) {
    const host = hostOf(m[1]);
    if (!host) continue;
    if (!out.has(host)) out.set(host, { host, url: m[0], guessed: false });
  }
  for (const [re, host, via] of GUESSES) {
    if (re.test(cmd) && ![...out.keys()].some((h) => host === 'api.github.com' ? h.endsWith('github.com') : h === host)) {
      out.set(host, { host, url: null, guessed: true, via });
    }
  }
  return [...out.values()];
}


function createAdapter() {
  const unknown = new Map(); // label -> { count, sample }
  const tasks = new Map(); // task toolCallId -> the job it was given, until its subagent starts
  let version = null;
  let parseErrors = 0;

  function note(label, raw) {
    const u = unknown.get(label);
    if (u) u.count++;
    else unknown.set(label, { count: 1, sample: raw });
  }

  function adapt(e, rawLine) {
    if (!e || typeof e.type !== 'string') { note('(no type field)', rawLine); return []; }
    const d = (e.data && typeof e.data === 'object') ? e.data : {};
    const at = Date.parse(e.timestamp) || Date.now();
    const agent = typeof e.agentId === 'string' ? e.agentId : null;
    const need = (...fields) => {
      for (const f of fields) {
        if (d[f] === undefined || d[f] === null) { note(`${e.type} (missing data.${f})`, rawLine); return false; }
      }
      return true;
    };

    switch (e.type) {
      case 'session.start':
      case 'session.resume': {
        const ctx = d.context || {};
        if (d.copilotVersion) version = d.copilotVersion;
        return [{ t: 'session.start', at, id: d.sessionId, cwd: ctx.cwd, gitRoot: ctx.gitRoot, model: d.selectedModel, version: d.copilotVersion }];
      }
      case 'session.context_changed':
        return d.cwd ? [{ t: 'session.cwd', at, cwd: d.cwd, gitRoot: d.gitRoot }] : [];
      case 'session.model_change':
        return [{ t: 'session.model', at, model: d.newModel }];
      case 'session.shutdown':
        return [{ t: 'session.end', at }];
      case 'session.workspace_file_changed':
        return d.path ? [{ t: 'file.changed', at, path: d.path, op: d.operation || 'edit', agent }] : [];

      case 'assistant.message': { // a model reply arrived: proof that one API call completed
        const out = [{ t: 'model.done', at, agent, model: d.model || null, requestId: d.requestId || null, apiCallId: d.apiCallId || null, outputTokens: d.outputTokens }];
        if (typeof d.outputTokens === 'number') out.push({ t: 'tokens', at, n: d.outputTokens, agent });
        return out;
      }
      case 'session.usage_record': {
        const u = d.usage || {};
        return [{ t: 'model.usage', at, model: u.model || null, provider: (u.provider && (u.provider.label || u.provider.id)) || null,
          endpoint: u.apiEndpoint || null, durationMs: u.duration, ttftMs: u.timeToFirstTokenMs, initiator: u.initiator || null,
          inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens }];
      }
      case 'model.model_call_started':
        return [{ t: 'helper.start', at, model: d.model || 'helper' }];
      case 'model.model_call_success':
      case 'model.model_call_failure':
      case 'model.model_call_error':
        return [{ t: 'helper.done', at, model: d.model || d.modelDisplayName || 'helper', durationMs: d.modelCallDurationMs, ok: e.type === 'model.model_call_success' }];
      case 'user.message':
        return agent ? [] : [{ t: 'user', at, text: typeof d.content === 'string' ? d.content.slice(0, 400) : null }];
      case 'assistant.turn_start': // the CLI has sent a request to the model and is waiting
        return agent ? [{ t: 'model.start', at, agent }] : [{ t: 'turn', at, state: 'thinking' }, { t: 'model.start', at, agent: null }];
      case 'assistant.turn_end':
        return agent ? [] : [{ t: 'turn', at, state: 'idle' }];
      case 'abort':
        return [{ t: 'abort', at, reason: d.reason }];

      case 'subagent.started':
        if (!need('agentName')) return [];
        { // the task's own description says more than the agent type's display name
          const job = tasks.get(d.toolCallId);
          tasks.delete(d.toolCallId);
          return [{
            t: 'agent.start', at, id: agent || d.toolCallId, callId: d.toolCallId,
            name: d.agentName, title: job || d.agentDisplayName, desc: d.agentDescription,
          }];
        }
      case 'subagent.completed':
      case 'subagent.failed':
      case 'subagent.error':
        return [{
          t: 'agent.end', at, id: agent || d.toolCallId, ok: e.type === 'subagent.completed',
          durationMs: d.durationMs, tools: d.totalToolCalls, error: d.error,
        }];

      case 'tool.execution_start': {
        if (!need('toolCallId', 'toolName')) return [];
        const args = (d.arguments && typeof d.arguments === 'object') ? d.arguments : {};
        const out = [{ t: 'tool.start', at, callId: d.toolCallId, agent, name: d.toolName, target: toolTarget(d.toolName, args) }];
        if (d.toolName === 'task') {
          const job = args.description || args.name;
          if (typeof job === 'string' && job) tasks.set(d.toolCallId, job.slice(0, 80));
        }
        if (d.toolName === 'bash' && typeof args.command === 'string') {
          out.push({ t: 'cmd.start', at, callId: d.toolCallId, agent, command: args.command, desc: args.description });
          for (const w of webFromCommand(args.command)) out.push({ t: 'web', at, callId: d.toolCallId, agent, via: 'command', ...w });
        } else if (d.toolName === 'web_fetch' && typeof args.url === 'string') {
          const host = (/^[a-z]+:\/\/([^\/?#]+)/i.exec(args.url) || [])[1] || args.url;
          out.push({ t: 'web', at, callId: d.toolCallId, agent, via: 'fetch', host: host.toLowerCase(), url: args.url, guessed: false });
        } else if (d.toolName === 'web_search') {
          out.push({ t: 'web', at, callId: d.toolCallId, agent, via: 'search', host: 'web search', url: args.query || null, guessed: false });
        } else if (/^github-mcp-server/.test(d.toolName)) {
          out.push({ t: 'web', at, callId: d.toolCallId, agent, via: 'mcp', host: 'GitHub', url: d.toolName.replace(/^github-mcp-server-/, ''), guessed: false });
        } else if (d.toolName === 'fetch_copilot_cli_documentation') {
          out.push({ t: 'web', at, callId: d.toolCallId, agent, via: 'fetch', host: 'Copilot docs', url: args.query || null, guessed: false });
        } else if (d.toolName === 'ask_user') {
          out.push({ t: 'wait.start', at, key: d.toolCallId, agent, kind: 'question', text: 'Question for you' });
        }
        return out;
      }
      case 'tool.execution_complete': {
        if (!need('toolCallId')) return [];
        const sh = d.shellExecution || {};
        const out = [{ t: 'tool.end', at, callId: d.toolCallId, ok: d.success !== false, exitCode: sh.exitCode, error: (d.error && d.error.message) || null }];
        if (Array.isArray(d.fileEdits)) {
          for (const f of d.fileEdits) if (f && f.path) out.push({ t: 'file.changed', at, path: f.path, op: f.kind || 'edit', agent, callId: d.toolCallId });
        }
        out.push({ t: 'wait.end', at, key: d.toolCallId }); // harmless if it wasn't an ask_user
        return out;
      }

      case 'permission.requested': {
        if (!need('requestId')) return [];
        const pr = d.permissionRequest || {};
        const text = pr.intention || (pr.kind ? `${pr.kind} permission` : 'Permission');
        return [{ t: 'wait.start', at, key: d.requestId, agent, kind: 'permission', text, callId: pr.toolCallId }];
      }
      case 'permission.completed':
        return d.requestId ? [{ t: 'wait.end', at, key: d.requestId, callId: d.toolCallId || null, result: (d.result && d.result.kind) || null }] : [];

      default:
        if (IGNORED.has(e.type) || IGNORED_PREFIXES.some((p) => e.type.startsWith(p))) return [];
        note(e.type, rawLine);
        return [];
    }
  }

  return {
    adapt,
    unknown,
    noteParseError(raw) { parseErrors++; note('(unparseable line)', raw); },
    get version() { return version; },
    get parseErrors() { return parseErrors; },
  };
}

module.exports = { createAdapter, IGNORED, webFromCommand, splitHeredocs };
