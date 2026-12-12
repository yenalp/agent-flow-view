'use strict';
// The ONLY module that knows Claude Code's transcript vocabulary
// (~/.claude/projects/<folder>/<session>.jsonl and <session>/subagents/agent-<id>.jsonl).
// It emits the same generic events as adapter-copilot.js (see the list there).
//
// What the transcript gives us, and how it maps:
//   user (prompt text, not meta / tool_result)      -> user
//   api-request (request sent to the model API)      -> model.start
//   assistant (reply block, requestRef = request)    -> model.done (first block) / model.usage
//   assistant content tool_use                       -> tool.start (+ cmd.start / web / agent)
//   user content tool_result (+ permissionDecision)  -> tool.end, file.changed, web confirm/deny
//   system turn_duration                             -> turn idle
//   sidechain records (subagent files)               -> agent.start / agent.end
// Claude Code does not log when a permission prompt is on screen, so tool calls only count as
// web calls once their result arrives (approved and run), never while they might be waiting.

const { webFromCommand } = require('./adapter-copilot');

const IGNORED = new Set([
  'attachment', 'last-prompt', 'mode', 'permission-mode', 'session-owner', 'atis-latch',
  'api-request-blob', 'api-request-shape', 'file-history-snapshot', 'file-history-delta',
  'data-flow-records', 'tools-used', 'cost-state', 'queue-operation', 'summary', 'progress',
  'custom-title', 'tag', 'agent-name',
]);

const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const short = (s, n = 120) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : null);

function toolTarget(name, a) {
  if (!a || typeof a !== 'object') return null;
  switch (name) {
    case 'Bash': return short(a.command);
    case 'Read': case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit': return a.file_path || a.notebook_path || null;
    case 'Grep': return short(a.pattern);
    case 'Glob': return short(a.pattern);
    case 'WebFetch': return a.url || null;
    case 'WebSearch': return short(a.query);
    case 'Agent': case 'Task': return short(a.description);
    case 'Skill': return a.skill || null;
    default: return short(a.description || a.query || a.path || a.url || null);
  }
}

// Remote MCP connectors (claude.ai connectors) run on servers; local MCP servers may not.
function mcpHost(name) {
  const m = /^mcp__claude_ai_([^_]+(?:_[^_]+)*?)__/.exec(name);
  return m ? m[1].replace(/_/g, ' ') : null;
}

function promptText(c) {
  let s = typeof c === 'string' ? c
    : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<command-name>([\s\S]*?)<\/command-name>/g, '$1 ')
    .replace(/<[a-z-]+>[\s\S]*?<\/[a-z-]+>/g, '').trim();
  return s ? s.slice(0, 400) : null;
}

function createAdapter() {
  const unknown = new Map();
  let version = null;
  let parseErrors = 0;
  let started = false; let cwd = null; let launchCwd = null; let gitRoot = null; let provider = null;
  const reqStart = new Map();      // api-request id -> { at, agent }
  const reqSeen = new Set();       // requestRefs that already produced model.done
  const msgSeen = new Set();       // message ids whose usage was counted
  const pendingAgents = new Map(); // Agent tool_use id -> { name, title, prompt, at }
  const agentOfCall = new Map();   // Agent tool_use id -> agentId
  const liveAgents = new Set();
  const toolNames = new Map();     // tool_use id -> { name, input, agent }
  const openTools = new Map();     // agent|'main' -> Set of tool_use ids from its last reply

  function note(label, raw) {
    const u = unknown.get(label);
    if (u) u.count++; else unknown.set(label, { count: 1, sample: raw });
  }

  // ctx.agent: agent id when the line came from a subagent file
  function adapt(e, rawLine, ctx = {}) {
    if (!e || typeof e.type !== 'string') { note('(no type field)', rawLine); return []; }
    const at = Date.parse(e.timestamp) || ctx.at || Date.now();
    const agent = (e.isSidechain && (e.agentId || ctx.agent)) || ctx.agent || null;
    const out = [];
    if (e.version) version = e.version;

    // session facts ride on every main-thread record
    if (!agent && e.cwd) {
      const gs = e.serverClassifierContext && e.serverClassifierContext.context && e.serverClassifierContext.context.git_state;
      // git_state describes the shell's live folder, which can differ from e.cwd after a `cd`
      const root = gs && gs.root && (!gs.cwd || gs.cwd === (launchCwd || e.cwd)) ? gs.root : null;
      if (!started) {
        started = true; cwd = launchCwd = e.cwd; gitRoot = root;
        out.push({ t: 'session.start', at, id: e.sessionId, cwd: e.cwd, gitRoot: root, version: e.version, tool: 'claude' });
      } else {
        // repo root only counts when seen from the folder the session was started in
        if (root && !gitRoot && e.cwd === launchCwd) { gitRoot = root; out.push({ t: 'session.cwd', at, cwd: e.cwd, live: true, gitRoot }); }
        if (e.cwd !== cwd) { cwd = e.cwd; out.push({ t: 'session.cwd', at, cwd, live: true }); }
      }
    }

    // a subagent's first line: match its prompt to the Agent call that launched it
    if (agent && !liveAgents.has(agent)) {
      liveAgents.add(agent);
      const first = e.message && promptText(e.message.content);
      let callId = null; let p = null;
      for (const [id, pa] of pendingAgents) {
        if (first && pa.prompt && (pa.prompt.startsWith(first.slice(0, 200)) || first.startsWith(pa.prompt.slice(0, 200)))) { callId = id; p = pa; break; }
      }
      if (!p) for (const [id, pa] of pendingAgents) { callId = id; p = pa; break; } // oldest unmatched
      if (callId) { pendingAgents.delete(callId); agentOfCall.set(callId, agent); }
      out.push({ t: 'agent.start', at, id: agent, callId, name: (p && p.name) || 'agent', title: p && p.title, desc: p && p.title });
    }

    switch (e.type) {
      case 'api-request-route':
        provider = e.provider || provider;
        return out;
      case 'ai-title':
        return e.aiTitle ? [...out, { t: 'session.name', at, name: e.aiTitle }] : out;
      case 'api-request': {
        const qs = e.querySource || '';
        if (!(qs === 'repl_main_thread' || qs.startsWith('agent:') || agent)) return out; // background helpers: not shown
        reqStart.set(e.id, { at, agent });
        out.push({ t: 'model.start', at, agent });
        return out;
      }
      case 'system':
        if (e.subtype === 'turn_duration' && !agent) out.push({ t: 'turn', at, state: 'idle' });
        return out;

      case 'assistant': {
        const m = e.message || {};
        if (m.model && m.model !== '<synthetic>' && !agent) out.push({ t: 'session.model', at, model: m.model });
        const ref = e.requestRef;
        if (ref && !reqSeen.has(ref)) {
          reqSeen.add(ref);
          const st = reqStart.get(ref);
          out.push({ t: 'model.done', at, agent: st ? st.agent : agent, model: m.model, requestId: e.requestId, apiCallId: m.id, ref });
        }
        if (ref && reqStart.has(ref)) {
          const label = provider === 'anthropic' ? 'Anthropic' : (provider || 'Anthropic');
          const u = (m.id && !msgSeen.has(m.id) && m.usage) || null;
          if (m.id) msgSeen.add(m.id);
          out.push({ t: 'model.usage', at, ref, provider: label, endpoint: '/v1/messages', model: m.model,
            durationMs: at - reqStart.get(ref).at,
            inputTokens: u ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) : 0,
            outputTokens: u ? u.output_tokens || 0 : 0, cacheReadTokens: u ? u.cache_read_input_tokens || 0 : 0 });
          if (u && u.output_tokens) out.push({ t: 'tokens', at, n: u.output_tokens, agent });
        }
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (!b || b.type !== 'tool_use' || !b.id) continue;
          if (!openTools.has(agent || 'main')) openTools.set(agent || 'main', new Set());
          openTools.get(agent || 'main').add(b.id);
          const input = (b.input && typeof b.input === 'object') ? b.input : {};
          toolNames.set(b.id, { name: b.name, input, agent });
          out.push({ t: 'tool.start', at, callId: b.id, agent, name: b.name, target: toolTarget(b.name, input) });
          if (b.name === 'Bash' && typeof input.command === 'string') {
            out.push({ t: 'cmd.start', at, callId: b.id, agent, command: input.command, desc: input.description });
            for (const w of webFromCommand(input.command)) out.push({ t: 'web', at, callId: b.id, agent, via: 'command', ...w });
          } else if (b.name === 'WebFetch' && typeof input.url === 'string') {
            const host = (/^[a-z]+:\/\/([^\/?#]+)/i.exec(input.url) || [])[1] || input.url;
            out.push({ t: 'web', at, callId: b.id, agent, via: 'fetch', host: host.toLowerCase(), url: input.url, guessed: false });
          } else if (b.name === 'WebSearch') {
            out.push({ t: 'web', at, callId: b.id, agent, via: 'search', host: 'web search', url: input.query || null, guessed: false });
          } else if (mcpHost(b.name)) {
            out.push({ t: 'web', at, callId: b.id, agent, via: 'connector', host: mcpHost(b.name), url: b.name.replace(/^mcp__[^_]+(_[^_]+)*?__/, ''), guessed: false });
          } else if (b.name === 'Agent' || b.name === 'Task') {
            pendingAgents.set(b.id, { name: input.subagent_type || 'agent', title: short(input.description, 80), prompt: promptText(input.prompt), at });
          } else if (b.name === 'AskUserQuestion') {
            out.push({ t: 'wait.start', at, key: b.id, agent, kind: 'question', text: 'Question for you' });
          } else if (b.name === 'SubagentHandback' && agent) {
            out.push({ t: 'agent.end', at, id: agent, ok: true });
            liveAgents.add(agent);
          }
        }
        if (agent && m.stop_reason === 'end_turn') out.push({ t: 'agent.end', at, id: agent, ok: true });
        return out;
      }

      case 'user': {
        const m = e.message || {};
        const blocks = Array.isArray(m.content) ? m.content : [];
        const results = blocks.filter((b) => b && b.type === 'tool_result');
        if (!results.length) {
          if (agent || e.isMeta || e.isCompactSummary) return out;
          const text = promptText(m.content);
          if (text && /^\[Request interrupted by user/.test(text)) return [...out, { t: 'abort', at }];
          if (text) out.push({ t: 'user', at, text }, { t: 'model.start', at, agent: null, inferred: true }); // sent right away
          return out;
        }
        for (const r of results) {
          const id = r.tool_use_id;
          const tool = toolNames.get(id) || {};
          const denied = !!e.toolDenialKind || (e.permissionDecision && e.permissionDecision.decision === 'reject')
            || (r.is_error && typeof r.content === 'string' && /^(Permission to use|The user doesn't want to proceed|User rejected)/.test(r.content));
          out.push({ t: 'wait.end', at, key: id, callId: id, result: denied ? 'denied' : 'approved' });
          const txt = typeof r.content === 'string' ? r.content
            : Array.isArray(r.content) ? r.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
          const code = /^Exit code (\d+)/.exec(txt);
          out.push({ t: 'tool.end', at, callId: id, ok: !r.is_error, error: r.is_error ? txt : null, exitCode: code ? Number(code[1]) : (tool.name === 'Bash' && !r.is_error ? 0 : undefined) });
          if (!r.is_error && FILE_TOOLS.has(tool.name)) {
            const p = tool.input.file_path || tool.input.notebook_path;
            if (p) out.push({ t: 'file.changed', at, path: p, op: tool.name === 'Write' ? 'create' : 'edit', agent: tool.agent, callId: id });
          }
          if (tool.name === 'Agent' || tool.name === 'Task') {
            const tr = e.toolUseResult;
            const async = tr && typeof tr === 'object' && tr.isAsync;
            const aid = agentOfCall.get(id) || (tr && tr.agentId);
            pendingAgents.delete(id);
            if (aid && !async) out.push({ t: 'agent.end', at, id: aid, ok: !r.is_error });
            if (!aid && r.is_error) { /* never started */ }
          }
          toolNames.delete(id);
          const open = openTools.get(tool.agent || agent || 'main');
          if (open) {
            open.delete(id);
            // the last result of a reply goes straight back to the model in the next request
            if (!open.size && !denied) out.push({ t: 'model.start', at, agent: tool.agent || agent, inferred: true });
          }
        }
        return out;
      }

      default:
        if (IGNORED.has(e.type)) return out;
        note(e.type, rawLine);
        return out;
    }
  }

  return {
    adapt,
    unknown,
    source: 'claude',
    confirmWebOnResult: true,
    noteParseError(raw) { parseErrors++; note('(unparseable line)', raw); },
    get version() { return version; },
    get parseErrors() { return parseErrors; },
  };
}

module.exports = { createAdapter, toolTarget, mcpHost, promptText };
