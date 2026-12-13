'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAdapter } = require('../src/adapter-copilot');
const { createState, guessDir } = require('../src/state');
const { render, renderGrid } = require('../src/render');
const { summary } = require('../src/snapshot');
const { choose, listAll } = require('../src/sessions');
const { proc, psInfo, parsePs } = require('../src/proc');
const os = require('node:os');

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'basic.jsonl'), 'utf8').split('\n').filter(Boolean);

// Feed the fixture up to (and including) the line whose id === stopId.
function run(stopId) {
  const adapter = createAdapter();
  const st = createState({});
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { adapter.noteParseError(line); continue; }
    for (const ev of adapter.adapt(e, line)) st.apply(ev);
    if (stopId && e.id === stopId) break;
  }
  return { adapter, st };
}
const strip = (ls) => ls.map((l) => l.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')).join('\n');

test('adapter flags unknown types and bad lines without throwing', () => {
  const { adapter } = run();
  assert.equal(adapter.version, '1.0.124');
  assert.ok(adapter.unknown.has('future.shiny_event'));
  assert.ok(adapter.unknown.has('(unparseable line)'));
  assert.equal(adapter.unknown.size, 2);
});

test('adapter reports missing required fields', () => {
  const a = createAdapter();
  assert.deepEqual(a.adapt({ type: 'tool.execution_start', data: { toolName: 'bash' } }, 'raw'), []);
  assert.ok(a.unknown.has('tool.execution_start (missing data.toolCallId)'));
});

test('subagent lifecycle: running -> waiting -> done', () => {
  let { st } = run('5');
  const a = st.s.agents.get('agent-1');
  assert.equal(a.status, 'running');
  assert.equal(a.name, 'explore');

  ({ st } = run('6'));
  assert.equal(st.s.waits.size, 1);
  assert.equal([...st.s.waits.values()][0].agent, 'agent-1');

  ({ st } = run('7'));
  assert.equal(st.s.waits.size, 0);

  ({ st } = run('12'));
  const done = st.s.agents.get('agent-1');
  assert.equal(done.status, 'done');
  assert.equal(done.tools, 2);
});

test('commands: owner agent, exit codes, guessed cwd', () => {
  const { st } = run('17');
  const ls = st.s.cmds.get('call-ls');
  assert.equal(ls.agent, 'agent-1');
  assert.equal(ls.status, 'ok');
  assert.equal(ls.dir, '/work/project');
  const t = st.s.cmds.get('call-test');
  assert.equal(t.status, 'fail');
  assert.equal(t.exitCode, 1);
  assert.equal(t.dir, '/work/project/packages/api');
  assert.equal(t.guessed, true);
  assert.ok(st.s.dirs.has('/work/project/src/lib'));
});

test('catch-up: prune at wall-clock time drops finished things, keeps folder heat', () => {
  const { st } = run();
  st.prune(T0 + 60 * 60 * 1000);
  assert.equal(st.s.agents.size, 0);
  assert.equal(st.s.cmds.size, 0);
  assert.equal(st.s.waits.size, 0);
  assert.ok(st.s.dirs.size >= 3);
  assert.equal(st.s.session.turn, 'idle');
});

test('ask_user shows as waiting for you on the session', () => {
  const { st } = run('18');
  const out = strip(render(st, { width: 60, height: 30, now: T0 + 14000, tick: 0 }));
  assert.match(out, /Waiting for you · Question for you/);
});

test('render: agent card, folder tree, running spinner and failure', () => {
  let { st } = run('8');
  let out = strip(render(st, { width: 64, height: 40, now: T0 + 5200, tick: 0 }));
  assert.match(out, /explore · Find things/);
  assert.match(out, /Running · 1 tool/);
  assert.match(out, /⠋ \$ ls src/);

  ({ st } = run('17'));
  out = strip(render(st, { width: 64, height: 40, now: T0 + 12500, tick: 0 }));
  assert.match(out, /packages\//);
  assert.match(out, /✗ ~\$ cd packages\/api && npm test exit 1/);
  for (const l of out.split('\n')) assert.equal(Array.from(l).length, 64);
});

test('grid: a card per session with its status, busy agent, running command and activity', () => {
  const { st } = run('8');
  st.s.session.id = 'sess-1';
  const card = summary(st, T0 + 5200, { name: 'Fix login' });
  assert.equal(card.name, 'Fix login');
  assert.deepEqual(card.agents.map((a) => a.name), ['Find things']);
  assert.equal(card.cmd.command, 'ls src');
  assert.ok(card.spark.reduce((a, b) => a + b, 0) > 0);

  const idle = { ...card, id: 'sess-2', name: 'Other', mode: 'idle', text: 'Idle · your turn', agents: [], agentsBusy: 0, cmd: null };
  const out = strip(renderGrid([card, idle], { width: 80, height: 12, now: T0 + 5200, tick: 0 }));
  assert.match(out, /2 open sessions/);
  assert.match(out, /1 · Copilot/);
  assert.match(out, /2 · Copilot/);
  assert.match(out, /■ Find things/);
  assert.match(out, /\$ ls src/);
  for (const l of out.split('\n')) assert.equal(Array.from(l).length, 80);

  // more sessions than fit: say so rather than drawing over the footer
  const many = strip(renderGrid(Array.from({ length: 5 }, (_, i) => ({ ...idle, id: 's' + i })), { width: 40, height: 20, now: T0, tick: 0 }));
  assert.match(many, /\+3 more/);
  assert.match(strip(renderGrid([], { width: 50, height: 12, now: T0, tick: 0 })), /No open Copilot or Claude Code sessions/);
});

test('render survives tiny panes and no session', () => {
  const st = createState({});
  assert.match(strip(render(st, { width: 20, height: 4, now: T0, tick: 0 })), /pane too/);
  assert.match(strip(render(st, { width: 50, height: 20, now: T0, tick: 0, footer: { cwd: '/x' } })), /Waiting for a Copilot or Claude session/);
});

test('guessDir', () => {
  assert.deepEqual(guessDir('npm test', '/a'), { dir: '/a', guessed: false });
  assert.deepEqual(guessDir('cd b && ls', '/a'), { dir: '/a/b', guessed: true });
  assert.deepEqual(guessDir('cd "/x y"; ls', '/a'), { dir: '/x y', guessed: true });
  assert.deepEqual(guessDir('cd $FOO && ls', '/a'), { dir: '/a', guessed: false });
});

test('choose: exact > nested > open fallback', () => {
  const c = (id, cwd, extra = {}) => ({ id, cwd, mtime: 0, createdAt: 0, open: false, ...extra });
  assert.equal(choose([c('1', '/a', { open: true }), c('2', '/b')], '/b').cand.id, '2');
  assert.equal(choose([c('1', '/a'), c('2', '/b/c')], '/b/c/d').cand.id, '2');
  const r = choose([c('1', '/z', { open: true })], '/q');
  assert.equal(r.cand.id, '1'); assert.equal(r.matched, false);
  assert.equal(choose([c('1', '/z')], '/q').cand, null);
});

test('folders: only since last prompt, Clear hides, activity brings back', () => {
  const { st } = run();
  assert.ok(st.visibleDirs().length >= 3);            // all touched after the only prompt
  st.apply({ t: 'user', at: T0 + 30000, text: 'next' }); // new prompt -> list empties
  assert.equal(st.visibleDirs().length, 0);
  st.apply({ t: 'file.changed', at: T0 + 31000, path: '/work/project/src/a.js', op: 'edit', agent: null });
  assert.deepEqual(st.visibleDirs().map((d) => d.path), ['/work/project/src']);
  st.clearDirs(T0 + 32000);
  assert.equal(st.visibleDirs().length, 0);
  assert.equal(st.s.stats.files.size, 2);               // stats keep the whole session
});

test('web calls and outside-repo folders', () => {
  const { st } = run('17');
  st.apply({ t: 'tool.start', at: T0 + 12100, callId: 'wf', agent: null, name: 'web_fetch' });
  st.apply({ t: 'web', at: T0 + 12100, callId: 'wf', agent: null, via: 'fetch', host: 'example.org', url: 'https://example.org/a', guessed: false });
  assert.equal(st.visibleWeb().length, 0);              // not proven to have run yet
  st.apply({ t: 'tokens', at: T0 + 12300, n: 0 });
  assert.equal(st.visibleWeb().length, 0);
  st.prune(T0 + 12200 + 1500);                          // no approval prompt appeared: it ran
  assert.equal(st.visibleWeb()[0].running.size, 1);
  st.apply({ t: 'tool.end', at: T0 + 12500, callId: 'wf', ok: true });
  assert.equal(st.visibleWeb()[0].running.size, 0);
  assert.equal(st.s.stats.web, 1);
  st.apply({ t: 'file.changed', at: T0 + 13000, path: '/tmp/out/x.png', op: 'create', agent: null });
  assert.equal(st.isOutside('/tmp/out'), true);
  assert.equal(st.isOutside('/work/project/deep/er'), false);
  const out = strip(render(st, { width: 80, height: 50, now: T0 + 13100, tick: 0 }));
  assert.match(out, /OUTSIDE REPO/);
  assert.match(out, /example\.org/);
});

test('web detection ignores document text and regex fragments, keeps real calls', () => {
  const { webFromCommand } = require('../src/adapter-copilot');
  const hosts = (c) => webFromCommand(c).map((w) => w.host);
  assert.deepEqual(hosts("cat > doc.html <<'EOF'\nrun aws s3 ls then curl https://api.example.org/x\nEOF\ngrep -n x doc.html"), []);
  assert.deepEqual(hosts("aws lambda list-functions | grep -o -E 'https://[a-z.]*idc'"), ['AWS API']);
  assert.deepEqual(hosts('aws configure list'), []);
  assert.deepEqual(hosts('npm install && pip install -r req.txt && npx -y foo'), []); // may be served from cache
  assert.deepEqual(hosts("python3 - <<'EOF'\nimport urllib.request\nurllib.request.urlopen('https://api.example.org/x')\nEOF"), ['api.example.org']);
  assert.deepEqual(hosts("python3 - <<'EOF'\nprint('see https://example.org')\nEOF"), []);
  assert.deepEqual(hosts('curl -s https://api.example.com/v1'), ['api.example.com']);
  assert.deepEqual(hosts('npx tsc --noEmit'), []);
});

test('web: only calls that really ran — denied dropped, approved kept, git host resolved', () => {
  const st = createState({ resolveGitHost: () => 'github.com' });
  st.apply({ t: 'session.start', at: T0, id: 's', cwd: '/r', gitRoot: '/r' });
  const web = (callId, host, at) => st.apply({ t: 'web', at, callId, agent: null, via: 'command', host, url: null, guessed: true });
  st.apply({ t: 'tool.start', at: T0 + 10, callId: 'd', agent: null, name: 'bash' });
  web('d', 'api.example.org', T0 + 10);
  st.apply({ t: 'wait.start', at: T0 + 20, key: 'p1', agent: null, kind: 'permission', text: 'x', callId: 'd' });
  st.prune(T0 + 9000);                                    // still awaiting approval: not real
  assert.equal(st.visibleWeb().length, 0);
  st.apply({ t: 'wait.end', at: T0 + 9100, key: 'p1', callId: 'd', result: 'denied-interactively-by-user' });
  st.apply({ t: 'tool.end', at: T0 + 9200, callId: 'd', ok: false });
  assert.equal(st.visibleWeb().length, 0);
  st.apply({ t: 'wait.start', at: T0 + 9300, key: 'p2', agent: null, kind: 'permission', text: 'y', callId: 'g' });
  st.apply({ t: 'wait.end', at: T0 + 9400, key: 'p2', callId: 'g', result: 'approved' });
  st.apply({ t: 'tool.start', at: T0 + 9500, callId: 'g', agent: null, name: 'bash' });
  web('g', 'git remote', T0 + 9500);
  assert.deepEqual(st.visibleWeb().map((w) => w.host), ['github.com']);
  assert.equal(st.s.stats.web, 1);
});

test('cloud: model requests tracked from turn_start to assistant.message + usage', () => {
  const a = createAdapter(); const st = createState({});
  const feed = (type, data, extra = {}) => { for (const ev of a.adapt({ type, id: String(Math.random()), timestamp: new Date(T0).toISOString(), data, ...extra }, '')) st.apply(ev); };
  feed('assistant.turn_start', { turnId: '1' });
  assert.equal(st.s.cloud.inflight.size, 1);
  assert.equal(st.isActive(T0 + 100), true);
  feed('assistant.message', { model: 'm1', requestId: 'r', apiCallId: 'msg_1', outputTokens: 42, content: '' });
  feed('session.usage_record', { usage: { provider: { id: 'copilot', label: 'GitHub Copilot' }, model: 'm1', apiEndpoint: '/v1/messages', duration: 900, timeToFirstTokenMs: 300, inputTokens: 10, outputTokens: 42 } });
  feed('model.model_call_started', { model: 'nano' });
  feed('model.model_call_success', { model: 'nano', modelCallDurationMs: 120 });
  const C = st.s.cloud;
  assert.equal(C.inflight.size, 0); assert.equal(C.calls, 1); assert.equal(C.provider, 'GitHub Copilot');
  assert.equal(C.endpoint, '/v1/messages'); assert.equal(C.lastDurationMs, 900); assert.equal(C.model, 'm1');
  assert.equal(C.helpers.get('nano').calls, 1);
  assert.equal(a.unknown.size, 0);
});

test('claude adapter: prompt, model requests, tools, web confirm/deny, subagent lifecycle', () => {
  const { createAdapter: claude } = require('../src/adapter-claude');
  const a = claude(); const st = createState({ tool: 'claude', confirmWebOnResult: a.confirmWebOnResult });
  let n = 0;
  const ts = () => new Date(T0 + (n++) * 1000).toISOString();
  const main = { sessionId: 's1', cwd: '/work/project', version: '2.1.0' };
  const feed = (rec, ctx) => { for (const ev of a.adapt({ timestamp: ts(), ...rec }, '', ctx)) st.apply(ev); };
  const toolUse = (id, name, input, extra = {}) => ({ type: 'assistant', ...main, ...extra, requestRef: 'r-' + id,
    message: { id: 'msg_' + id, model: 'claude-x', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 10 },
      content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id, extra = {}, is_error = false, content = 'ok') => ({ type: 'user', ...main, ...extra,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] } });

  feed({ type: 'api-request-route', provider: 'anthropic' });
  feed({ type: 'user', ...main, message: { role: 'user', content: 'fix the build' } });
  assert.equal(st.s.session.cwd, '/work/project');
  assert.equal(st.s.cloud.inflight.size, 1);                    // request goes out right after the prompt
  feed({ type: 'api-request', id: 'r-t1', querySource: 'repl_main_thread' });
  feed(toolUse('t1', 'Bash', { command: 'curl -s https://api.example.org/x', description: 'probe' }));
  assert.equal(st.s.cloud.calls, 1);
  assert.equal(st.s.cloud.provider, 'Anthropic');
  assert.equal(st.visibleWeb().length, 0);                       // no result yet: maybe waiting for approval
  st.prune(T0 + 60000);
  assert.equal(st.visibleWeb().length, 0);
  feed(result('t1', { permissionDecision: { decision: 'accept' } }));
  assert.deepEqual(st.visibleWeb().map((w) => w.host), ['api.example.org']);
  assert.equal(st.s.cmds.get('t1').status, 'ok');
  assert.equal(st.s.cloud.inflight.size, 1);                    // result went straight back to the model

  feed({ type: 'api-request', id: 'r-t2', querySource: 'repl_main_thread' });
  feed(toolUse('t2', 'WebFetch', { url: 'https://denied.example.com/' }));
  feed(result('t2', { toolDenialKind: 'permission-rule' }, true, 'Permission to use WebFetch denied'));
  assert.equal(st.visibleWeb().length, 1);                       // denied fetch never shows

  feed(toolUse('t3', 'Agent', { description: 'Find usages', subagent_type: 'Explore', prompt: 'Find all usages of foo' }));
  feed({ type: 'user', isSidechain: true, agentId: 'ag1', ...main, message: { role: 'user', content: 'Find all usages of foo' } }, { agent: 'ag1' });
  const ag = st.s.agents.get('ag1');
  assert.equal(ag.name, 'Explore'); assert.equal(ag.status, 'running');
  feed(toolUse('t4', 'Grep', { pattern: 'foo' }, { isSidechain: true, agentId: 'ag1' }), { agent: 'ag1' });
  assert.equal(st.s.toolOwner.get('t4'), 'ag1');
  feed(result('t4', { isSidechain: true, agentId: 'ag1' }), { agent: 'ag1' });
  feed({ type: 'assistant', isSidechain: true, agentId: 'ag1', ...main, message: { id: 'm5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }, { agent: 'ag1' });
  assert.equal(st.s.agents.get('ag1').status, 'done');
  feed(result('t3'));
  feed(toolUse('t5', 'Edit', { file_path: '/work/project/src/a.js', old_string: 'a', new_string: 'b' }));
  feed(result('t5'));
  assert.ok(st.s.dirs.has('/work/project/src'));
  feed({ type: 'system', subtype: 'turn_duration', ...main, durationMs: 9000 });
  assert.equal(st.s.session.turn, 'idle');
  assert.equal(st.s.cloud.inflight.size, 0);
  assert.equal(a.unknown.size, 0);
});

// Run with this platform's process lookup, then (on Linux) again with the ps one macOS uses.
const procImpls = [['native', proc.info], ...(proc.info === psInfo ? [] : [['ps', psInfo]])];
for (const [label, impl] of procImpls) {
  test(`listAll (${label}): only sessions whose process is running; --all adds recently closed ones`, (t) => {
    const saved = proc.info;
    proc.info = impl;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-'));
    t.after(() => { proc.info = saved; fs.rmSync(home, { recursive: true, force: true }); });
    const put = (f, s) => { const p = path.join(home, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); return p; };
    const start = impl(process.pid).ticks ?? undefined; // what Claude Code records on Linux
    const dead = 2 ** 22 + 1; // above the kernel's highest possible pid

    for (const id of ['open', 'closed', 'crashed', 'reused', 'listed']) put(`co/session-state/${id}/events.jsonl`, '');
    put(`co/session-state/open/inuse.${process.pid}.lock`, '');
    put(`co/session-state/crashed/inuse.${dead}.lock`, '');
    fs.utimesSync(put(`co/session-state/reused/inuse.${process.pid}.lock`, ''), 1e9, 1e9); // lock older than the process
    put('co/open-sessions-state.json', JSON.stringify({ listed: { working: false } }));

    fs.mkdirSync(path.join(home, 'co/session-state/fresh')); // just started: no log until the first prompt
    put(`co/session-state/fresh/inuse.${process.pid}.lock`, '');
    put('cl/sessions/2.json', JSON.stringify({ pid: process.pid, sessionId: 'c-fresh', cwd: '/w/x.y', procStart: start }));
    for (const id of ['c-open', 'c-closed', 'c-crashed', 'c-reused']) put(`cl/projects/p/${id}.jsonl`, '');
    put('cl/sessions/' + process.pid + '.json', JSON.stringify({ pid: process.pid, sessionId: 'c-open', procStart: start, startedAt: Date.now() }));
    put('cl/sessions/' + dead + '.json', JSON.stringify({ pid: dead, sessionId: 'c-crashed' }));
    // the process is younger than this session: Linux catches it by ticks, macOS by startedAt
    put('cl/sessions/1.json', JSON.stringify({ pid: process.pid, sessionId: 'c-reused', procStart: '1', startedAt: 1000 }));

    const homes = { copilotHome: path.join(home, 'co'), claudeHome: path.join(home, 'cl') };
    assert.deepEqual(listAll(homes).map((c) => c.id).sort(), ['c-fresh', 'c-open', 'fresh', 'open']);
    assert.equal(listAll({ ...homes, all: true }).length, 11);
    assert.match(listAll(homes).find((c) => c.id === 'c-fresh').file, /projects\/-w-x-y\/c-fresh\.jsonl$/);
  });
}

test('listAll: a live pid running some other program is not an open session', (t) => {
  const saved = proc.info;
  proc.info = () => ({ startMs: 0, ticks: null, cmd: '/usr/bin/vim notes.txt' });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-'));
  t.after(() => { proc.info = saved; fs.rmSync(home, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(home, 'co/session-state/s'), { recursive: true });
  fs.writeFileSync(path.join(home, 'co/session-state/s/inuse.123.lock'), '');
  assert.deepEqual(listAll({ copilotHome: path.join(home, 'co'), claudeHome: path.join(home, 'cl') }), []);
});

test('parsePs: macOS lstart format, padded days, command with spaces', () => {
  const p = parsePs('Sat Dec  2 07:01:05 2026     /opt/homebrew/bin/node /usr/local/bin/claude --resume\n');
  assert.equal(p.startMs, new Date(2026, 11, 2, 7, 1, 5).getTime());
  assert.equal(p.cmd, '/opt/homebrew/bin/node /usr/local/bin/claude --resume');
  assert.equal(p.ticks, null);
  assert.equal(parsePs(''), null);
  assert.equal(parsePs('garbage here x y z w'), null);
});

test('request feed: model requests, tool calls, errors and denials', () => {
  const st = createState({ tool: 'claude' });
  const go = (t, at, x = {}) => st.apply({ t, at: T0 + at, ...x });
  const top = () => st.requests()[0];
  go('user', 0, { text: 'hi' }); go('model.start', 0, { agent: null, inferred: true });
  assert.equal(top().text, 'your prompt'); assert.equal(top().status, 'running'); assert.equal(top().guessed, true);
  go('model.start', 500, { agent: null });
  go('model.done', 3000, { agent: null, model: 'm', ref: 'r1' });
  go('model.usage', 3000, { ref: 'r1', inputTokens: 5, outputTokens: 7, cacheReadTokens: 100 });
  assert.equal(top().endedAt - top().at, 2500); assert.equal(top().inTok, 105); assert.equal(top().guessed, false);

  go('tool.start', 3100, { callId: 'a', name: 'Bash', target: 'curl' });
  go('cmd.start', 3100, { callId: 'a', command: 'curl -H "Authorization: Bearer abcdef123456" https://x.example.com' });
  assert.doesNotMatch(JSON.stringify(st.requests()), /abcdef123456/);
  go('tool.start', 3100, { callId: 'b', name: 'Read', target: '/x' });
  go('wait.start', 3150, { key: 'p', kind: 'permission', text: 'ok?', callId: 'b' });
  assert.equal(top().status, 'waiting');
  go('wait.end', 3200, { key: 'p', callId: 'b', result: 'denied' });
  go('tool.end', 3200, { callId: 'b', ok: false });
  assert.equal(top().status, 'denied');
  go('tool.end', 4000, { callId: 'a', ok: false, exitCode: 2, error: 'boom' });
  const a = st.requests().find((r) => r.name === 'Bash');
  assert.equal(a.status, 'fail'); assert.equal(a.error, 'boom');
  assert.equal(st.requests().find((r) => r.kind === 'model').text, 'your prompt → Bash, Read');

  go('model.start', 4000, { agent: null, inferred: true });
  assert.equal(top().text, 'Read, Bash results');
  go('turn', 5000, { state: 'idle' });                          // never confirmed: not a request after all
  assert.equal(st.requests().length, 3);
  for (let i = 0; i < 200; i++) go('tool.start', 6000 + i, { callId: 'n' + i, name: 'Read', target: '' });
  assert.equal(st.requests().length, 80);
  go('abort', 7000);
  assert.ok(st.requests().every((r) => r.status !== 'running'));
});

test('redact: masks secrets, leaves ordinary commands alone', () => {
  const { redact } = require('../src/redact');
  for (const s of ['export API_KEY=hunter2value', 'login --password hunter2value', 'psql postgres://me:hunter2value@db/x',
    'curl -u me:hunter2value https://x', 'curl "https://x/?a=1&token=hunter2value"', '{"client_secret": "hunter2value"}',
    'curl -H "X-Api-Key: hunter2value"', 'AWS_SECRET_ACCESS_KEY=hunter2value aws s3 ls', 'DB_PASSWORD="hunter2value x" ./run']) {
    assert.doesNotMatch(redact(s), /hunter2value/, s);
  }
  for (const s of ['node --test test/flow.test.js', 'aws secretsmanager get-secret-value --secret-id firearms/uat', 'grep -n "key" src/a.js',
    'curl -H "Authorization: Bearer $TOKEN" https://x', 'export TOKEN=$(pass show x)', 'git push origin main']) assert.equal(redact(s), s);
});

test('request feed: a quick parallel tool does not count as a new request', () => {
  const st = createState({ tool: 'claude' });
  const go = (t, at, x = {}) => st.apply({ t, at: T0 + at, ...x });
  go('user', 0, { text: 'hi' }); go('model.start', 0, { agent: null }); go('model.done', 1000, { agent: null });
  for (const id of ['a', 'b']) {
    go('tool.start', 1100, { callId: id, name: 'Read', target: id }); go('tool.end', 1200, { callId: id, ok: true });
    go('model.start', 1200, { agent: null, inferred: true });
    if (id === 'a') assert.equal(st.s.cloud.inflight.size, 1);
  }
  assert.deepEqual(st.requests().map((r) => r.text), ['Read ×2 results', 'b', 'a', 'your prompt → Read ×2']);
});

test('background agents: cards show their job; main is waiting on them, not idle', () => {
  const { sessionMode } = require('../src/snapshot');
  const adapter = createAdapter(); const st = createState({});
  const go = (type, sec, data, agentId) => {
    const e = { type, data, agentId, timestamp: new Date(T0 + sec * 1000).toISOString() };
    for (const ev of adapter.adapt(e, JSON.stringify(e))) st.apply(ev);
  };
  const textAt = (sec) => sessionMode(st.s, T0 + sec * 1000).text;
  go('session.start', 0, { sessionId: 's', context: { cwd: '/w' } });
  for (const n of ['a', 'b']) go('tool.execution_start', 1, { toolCallId: n, toolName: 'task', arguments: { description: `Review ${n}`, mode: 'background' } });
  // started in the opposite order: matched by call id, not by position
  for (const n of ['b', 'a']) go('subagent.started', 2, { toolCallId: n, agentName: 'local-reader', agentDisplayName: 'local-reader' }, `ag-${n}`);
  for (const n of ['a', 'b']) go('tool.execution_complete', 3, { toolCallId: n, success: true });
  go('assistant.turn_end', 4, {});
  assert.equal(st.s.agents.get('ag-a').title, 'Review a');
  assert.equal(st.s.agents.get('ag-b').title, 'Review b');
  assert.equal(textAt(10), 'Waiting for 2 agents');
  assert.match(strip(render(st, { width: 64, height: 40, now: T0 + 10000, tick: 0 })), /Waiting for 2 agents/);
  go('subagent.completed', 11, { toolCallId: 'a' }, 'ag-a');
  assert.equal(textAt(12), 'Waiting for 1 agent');
  go('subagent.completed', 13, { toolCallId: 'b' }, 'ag-b');
  assert.equal(textAt(15), 'Idle · your turn');
});
