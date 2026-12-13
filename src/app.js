'use strict';
const os = require('node:os');
const path = require('node:path');
const copilotAdapter = require('./adapter-copilot');
const claudeAdapter = require('./adapter-claude');
const { createState } = require('./state');
const { render, renderGrid } = require('./render');
const { listAll, choose, createSessionTail } = require('./sessions');
const { snapshot, summary } = require('./snapshot');
const fs = require('node:fs');

// Host of the repo's origin remote, read from .git/config (so `git push` shows e.g. github.com).
const gitHostCache = new Map();
function resolveGitHost(root) {
  if (!root) return null;
  if (gitHostCache.has(root)) return gitHostCache.get(root);
  let host = null;
  try {
    const cfg = fs.readFileSync(path.join(root, '.git', 'config'), 'utf8');
    const m = /\[remote "origin"\][^\[]*?url\s*=\s*(\S+)/.exec(cfg);
    if (m) host = (/^[a-z+]+:\/\/(?:[^@\/]*@)?([^:\/]+)/i.exec(m[1]) || /^[^@\s]+@([^:]+):/.exec(m[1]) || [])[1] || null;
  } catch { /* not a repo / unreadable */ }
  gitHostCache.set(root, host);
  return host;
}

const HELP = `agent-flow — live flow view of a GitHub Copilot CLI or Claude Code session

usage: agent-flow [options]
  --cwd <dir>        folder to match sessions against (default: current folder)
  --session <id>     follow this session id (pinned), even if it is closed
  --all              also offer sessions closed in the last 24h (default: open ones only)
  --once             print a single frame and exit (no full-screen mode)
  --grid             start in the grid of all open sessions (default when 2+ are open)
  --size <WxH>       frame size for --once (default: terminal size or 80x40)
  --stream           emit JSON state snapshots on stdout (for agent-flow-app), with a summary
                     of every open session; reads 'switch', 'select <id>', 'auto' and 'clear' lines on stdin
  --dump-unknown     list Copilot event types the adapter doesn't recognise, with a sample each
  -h, --help

keys: o = grid of all sessions / detail, 1-9 = open a session from the grid,
      s = switch session (cycles), c = clear folders, q / ctrl+c = quit
env:  COPILOT_HOME (default ~/.copilot), CLAUDE_CONFIG_DIR (default ~/.claude)`;

function parseArgs(argv) {
  const o = { cwd: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cwd') o.cwd = path.resolve(argv[++i]);
    else if (a === '--session') o.session = argv[++i];
    else if (a === '--all') o.all = true;
    else if (a === '--once') o.once = true;
    else if (a === '--grid') o.grid = true;
    else if (a === '--size') { const [w, h] = String(argv[++i]).split('x').map(Number); o.width = w; o.height = h; }
    else if (a === '--dump-unknown') o.dumpUnknown = true;
    else if (a === '--stream') o.stream = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else { o.bad = a; }
  }
  return o;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help || opts.bad) { console[opts.bad ? 'error' : 'log']((opts.bad ? `unknown option: ${opts.bad}\n\n` : '') + HELP); process.exit(opts.bad ? 2 : 0); }
  const homes = { copilotHome: process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'),
    claudeHome: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') };
  // asking for a particular session, or diagnosing the log format, also works on closed sessions
  const all = !!(opts.all || opts.session || opts.dumpUnknown);
  const listCandidates = () => listAll({ ...homes, all });

  // Every open session is followed (for the grid); `cur` is the one shown in detail.
  const tracked = new Map(); // id -> { cand, matched, adapter, state, tail }
  let cur = null;
  let pinned = opts.session || null;

  function track(cand) {
    let t = tracked.get(cand.id);
    if (t && t.cand.file === cand.file) { t.cand = cand; return t; }
    const adapter = (cand.source === 'claude' ? claudeAdapter : copilotAdapter).createAdapter();
    const state = createState({ id: null, cwd: cand.cwd, name: cand.name, resolveGitHost, tool: cand.source,
      confirmWebOnResult: !!adapter.confirmWebOnResult });
    state.s.session.id = cand.id;
    t = { cand, matched: false, adapter, state, tail: createSessionTail(cand) };
    tracked.set(cand.id, t);
    pumpOne(t); // catch-up: fold the whole history into current state, no animation
    return t;
  }
  function attach(cand, matched) {
    cur = track(cand);
    cur.matched = matched;
  }
  // Follow exactly these sessions (plus the one on screen).
  function sync(cands) {
    for (const c of cands) track(c);
    const keep = new Set(cands.map((c) => c.id));
    for (const id of tracked.keys()) if (!keep.has(id) && !(cur && cur.cand.id === id)) tracked.delete(id);
  }
  function pumpOne(t) {
    const items = t.tail.read();
    for (const { e, line, agent, ts } of items) {
      if (!e) { t.adapter.noteParseError(line.slice(0, 400)); continue; }
      for (const ev of t.adapter.adapt(e, line, { agent, at: ts })) t.state.apply(ev);
    }
    return items.length > 0;
  }
  function pump() {
    let changed = false;
    for (const t of tracked.values()) changed = pumpOne(t) || changed;
    return changed;
  }
  const anyActive = (now) => [...tracked.values()].some((t) => t.state.isActive(now));
  // Grid cards, oldest session first so cards don't move around under the mouse.
  // With `flow`, each card also carries what the app needs to draw that session's flow diagram.
  function overview(now, flow = false) {
    return [...tracked.values()].sort((a, b) => a.cand.createdAt - b.cand.createdAt || (a.cand.id < b.cand.id ? -1 : 1))
      .map((t) => {
        t.state.prune(now);
        const card = summary(t.state, now, { name: t.state.s.session.name || t.cand.name, fresh: !!t.cand.fresh,
          selected: !!cur && cur === t });
        if (flow) {
          card.flow = snapshot(t.state, now, { cwd: t.cand.cwd });
          delete card.flow.requests; delete card.flow.hist; delete card.flow.tools; // detail-only panels
        }
        return card;
      });
  }
  function pick(force) {
    const cands = listCandidates();
    if (cur && !all && !cands.some((x) => x.id === cur.cand.id)) { cur = null; pinned = null; } // it was closed
    // a brand-new session's log path is only a guess until the file exists
    const found = cur && cands.find((x) => x.id === cur.cand.id);
    if (found && found.file !== cur.cand.file) attach(found, cur.matched);
    if (pinned) {
      const c = cands.find((x) => x.id === pinned) || (cur && cur.cand.id === pinned ? cur.cand : null);
      if (c && (!cur || cur.cand.id !== c.id)) attach(c, c.cwd === opts.cwd);
      return cands;
    }
    const { cand, matched } = choose(cands, opts.cwd);
    if (!cand) return cands;
    if (!cur || force) { attach(cand, matched); return cands; }
    if (cand.id === cur.cand.id) return cands;
    // Switch when: a matching session appears while we're on a fallback, or a newer
    // session starts in the same folder, or ours has gone quiet for a minute.
    const curFresh = cands.find((x) => x.id === cur.cand.id);
    const quiet = !curFresh || Date.now() - curFresh.mtime > 60_000;
    if ((matched && !cur.matched) || (matched && (cand.createdAt > cur.cand.createdAt || quiet))) attach(cand, matched);
    return cands;
  }

  function warnText() {
    if (!cur) return null;
    const n = cur.adapter.unknown.size;
    if (!n) return null;
    return `${cur.cand.source} ${cur.adapter.version || '?'}: ${n} unrecognised event type${n === 1 ? '' : 's'} — run agent-flow --dump-unknown`;
  }

  let view = opts.grid ? 'grid' : 'detail';
  function frame(width, height, tick) {
    const now = Date.now();
    if (view === 'grid') return renderGrid(overview(now), { width, height, now, tick, footer: { warn: warnText() } });
    const state = cur ? cur.state : createState({});
    state.prune(now);
    return render(state, { width, height, now, tick, footer: { cwd: opts.cwd, matched: cur ? cur.matched : undefined, warn: warnText() } });
  }

  if (opts.dumpUnknown) {
    pick(true);
    if (!cur) { console.error(`No Copilot or Claude session found for ${opts.cwd}`); process.exit(1); }
    console.log(`session ${cur.cand.id}  ${cur.cand.source} ${cur.adapter.version || '?'}  ${cur.cand.file}`);
    if (!cur.adapter.unknown.size) { console.log('All event types recognised.'); return; }
    for (const [type, u] of cur.adapter.unknown) {
      console.log(`\n■ ${type}  ×${u.count}\n  ${String(u.sample).slice(0, 600)}`);
    }
    console.log('\nNote: samples are raw log lines and may contain your prompts or file contents.');
    return;
  }

  if (opts.once) {
    sync(pick(true));
    const w = opts.width || process.stdout.columns || 80; const h = opts.height || process.stdout.rows || 40;
    process.stdout.write(frame(w, h, 0).join('\n') + '\n');
    return;
  }

  function cycleSession() {
    const cands = listCandidates();
    if (!cands.length) return;
    const i = cur ? cands.findIndex((c) => c.id === cur.cand.id) : -1;
    const next = cands[(i + 1) % cands.length];
    if (cur && next.id === cur.cand.id) return; // the only one open
    pinned = next.id;
    attach(next, next.cwd === opts.cwd);
  }

  function selectSession(id) {
    const cand = listCandidates().find((c) => c.id === id);
    if (!cand) return; // closed since the list was drawn
    pinned = id;
    if (!cur || cur.cand.id !== id) attach(cand, cand.cwd === opts.cwd);
  }

  if (opts.stream) {
    // One JSON snapshot per line whenever something changes (heartbeat every 2s).
    process.stdout.on('error', () => process.exit(0)); // app went away
    process.stdin.setEncoding('utf8');
    let inbuf = '';
    process.stdin.on('data', (d) => {
      inbuf += d; let i;
      while ((i = inbuf.indexOf('\n')) >= 0) {
        const cmd = inbuf.slice(0, i).trim(); inbuf = inbuf.slice(i + 1);
        if (cmd === 'switch') { cycleSession(); lastSent = ''; }
        if (cmd.startsWith('select ')) { selectSession(cmd.slice(7)); lastSent = ''; }
        if (cmd === 'auto') { pinned = null; lastPickS = Date.now(); sessions = pick(true); sync(sessions); lastSent = ''; }
        if (cmd === 'clear' && cur) { cur.state.clearDirs(Date.now()); lastSent = ''; }
      }
    });
    process.stdin.on('end', () => process.exit(0));
    let lastSent = ''; let lastAt = 0; let lastPickS = 0;
    // oldest first, so rows don't jump around under the mouse as sessions get busy
    const sessionList = () => [...sessions].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map((c) => ({ id: c.id, tool: c.source, name: c.name, cwd: c.cwd, working: c.working, fresh: !!c.fresh }));
    let sessions = pick(true);
    sync(sessions);
    (function loop() {
      const now = Date.now();
      if (now - lastPickS > 2000) { lastPickS = now; sessions = pick(false); sync(sessions); }
      pump();
      if (cur) cur.state.prune(now);
      const extra = { cwd: opts.cwd, sessions: sessionList(), pinned: !!pinned, overview: overview(now, true) };
      const snap = cur ? snapshot(cur.state, now, { matched: cur.matched, warn: warnText(), ...extra })
        : { now, session: null, ...extra, agents: [], cmds: [], dirs: [], hist: [], tools: [], stats: null };
      const key = JSON.stringify({ ...snap, now: 0 });
      if (key !== lastSent || now - lastAt > 2000) {
        process.stdout.write(JSON.stringify(snap) + '\n');
        lastSent = key; lastAt = now;
      }
      setTimeout(loop, anyActive(now) ? 100 : 400);
    })();
    return;
  }

  // ---- full-screen live mode ---------------------------------------------------
  const out = process.stdout;
  if (!out.isTTY) { console.error('agent-flow: stdout is not a terminal (try --once)'); process.exit(1); }
  out.write('\x1b[?1049h\x1b[?25l\x1b[?7l'); // alt screen, hide cursor, no wrap
  let done = false;
  const restore = () => { if (done) return; done = true; out.write('\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l'); };
  process.on('exit', restore);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restore(); process.exit(0); });
  process.on('uncaughtException', (err) => { restore(); console.error(err); process.exit(1); });

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', (b) => {
      const k = b.toString();
      if (k === 'q' || k === '\x03') { restore(); process.exit(0); }
      if (k === 's') { cycleSession(); view = 'detail'; draw(true); }
      if (k === 'o') { view = view === 'grid' ? 'detail' : 'grid'; draw(true); }
      if (view === 'grid' && /^[1-9]$/.test(k)) {
        const card = overview(Date.now())[Number(k) - 1];
        if (card) { selectSession(card.id); view = 'detail'; draw(true); }
      }
      if (k === 'c' && cur) { cur.state.clearDirs(Date.now()); draw(true); }
    });
  }

  let tick = 0; let last = []; let lastPick = 0;
  function draw(force) {
    const w = out.columns || 80; const h = out.rows || 24;
    const lines = frame(w, h, tick);
    let buf = '\x1b[?2026h'; // synchronized update: no tearing
    for (let y = 0; y < lines.length; y++) {
      if (force || lines[y] !== last[y]) buf += `\x1b[${y + 1};1H` + lines[y];
    }
    buf += '\x1b[?2026l';
    out.write(buf);
    last = lines;
  }
  out.on('resize', () => { last = []; out.write('\x1b[2J'); draw(true); });

  sync(pick(true));
  if (tracked.size > 1 && !opts.session) view = 'grid';
  draw(true);
  (function loop() {
    const now = Date.now();
    if (now - lastPick > 2000) { lastPick = now; sync(pick(false)); }
    pump();
    tick++;
    draw(false);
    const active = view === 'grid' ? anyActive(now) : cur && cur.state.isActive(now);
    setTimeout(loop, active ? 125 : 500); // 8 fps while moving; 2 fps idle (keeps clocks + detection fresh)
  })();
}

module.exports = { main, parseArgs };
