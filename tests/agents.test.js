import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agents, DONE_ALERT_MS } from '../link/lib/agents.js';

const SID = '11111111-2222-3333-4444-555555555555';
const SECRET = 'TOP-SECRET-PROMPT-TEXT';

function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), 'deckos-agents-'));
  const dir = join(home, 'projects', 'C--me-WorkSpace-perch');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, 'sessions'));
  const log = join(dir, `${SID}.jsonl`);
  writeFileSync(log, '');
  const write = (...records) => appendFileSync(log, records.map((r) => JSON.stringify(r) + '\n').join(''));
  const live = () => writeFileSync(join(home, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: SID, cwd: 'C:\\me\\WorkSpace\\perch' }));
  return { home, log, write, live, done: () => rmSync(home, { recursive: true, force: true }) };
}

const at = (ms) => new Date(ms).toISOString();
const base = { sessionId: SID, cwd: 'C:\\me\\WorkSpace\\perch' };
const user = (ms) => ({ ...base, type: 'user', timestamp: at(ms), message: { role: 'user', content: SECRET } });
const reply = (ms, id, tool) => ({
  ...base,
  type: 'assistant',
  timestamp: at(ms),
  message: {
    id,
    content: tool ? [{ type: 'tool_use', name: tool, input: { command: SECRET } }] : [{ type: 'text', text: SECRET }],
    usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 }
  }
});
const turnEnd = (ms, durationMs) => ({ ...base, type: 'system', subtype: 'turn_duration', durationMs, timestamp: at(ms) });

function setup() {
  const h = fakeHome();
  let clock = Date.parse('2026-11-27T12:00:00');
  const agents = new Agents({ home: h.home, now: () => clock, isAlive: (pid) => pid === 4242 });
  return { ...h, agents, tick: (ms) => (clock += ms), now: () => clock };
}

test('reads status, title and token usage, counting each reply once', () => {
  const s = setup();
  try {
    s.live();
    const t = s.now();
    s.write({ ...base, type: 'ai-title', aiTitle: 'Fix the shelf drag' }, user(t - 5000), reply(t - 4000, 'msg_1', 'Edit'), reply(t - 4000, 'msg_1', 'Edit'), reply(t - 3000, 'msg_2', 'Bash'));
    s.agents.scan({ force: true });
    const snap = s.agents.snapshot();
    assert.equal(snap.sessions.length, 1);
    const [sess] = snap.sessions;
    assert.equal(sess.project, 'perch');
    assert.equal(sess.title, 'Fix the shelf drag');
    assert.equal(sess.status, 'working');
    assert.equal(sess.lastTool, 'Bash');
    assert.equal(snap.usage.today.replies, 2);
    assert.equal(snap.usage.today.output, 200);
    assert.equal(snap.usage.today.total, 2 * (10 + 100 + 1000 + 50));
    assert.equal(snap.usage.days.length, 7);
  } finally {
    s.done();
  }
});

test('never exposes prompts, replies or commands', () => {
  const s = setup();
  try {
    s.live();
    s.write(user(s.now()), reply(s.now(), 'msg_1', 'Bash'), turnEnd(s.now(), 1000));
    s.agents.scan({ force: true });
    assert.ok(!JSON.stringify(s.agents.snapshot()).includes(SECRET));
  } finally {
    s.done();
  }
});

test('long turns ping "done"; history and quick replies do not', () => {
  const s = setup();
  try {
    s.live();
    // Already in the log before Link started: no alert.
    s.write(user(s.now()), turnEnd(s.now(), DONE_ALERT_MS * 3));
    s.agents.scan({ force: true });
    assert.equal(s.agents.snapshot().events.length, 0);

    s.tick(5000);
    s.write(user(s.now()), turnEnd(s.now(), 3000));
    s.agents.scan({ force: true });
    assert.equal(s.agents.snapshot().events.length, 0);

    s.tick(5000);
    s.write(user(s.now()), reply(s.now(), 'msg_9'), turnEnd(s.now(), DONE_ALERT_MS + 1));
    s.agents.scan({ force: true });
    const snap = s.agents.snapshot();
    assert.equal(snap.sessions[0].status, 'done');
    assert.equal(snap.events.length, 1);
    assert.equal(snap.events[0].kind, 'done');
    assert.equal(snap.events[0].project, 'perch');
    assert.equal(s.agents.snapshot({ after: snap.seq }).events.length, 0);
  } finally {
    s.done();
  }
});

test('a half-written line is kept until the rest arrives', () => {
  const s = setup();
  try {
    s.live();
    const line = JSON.stringify(reply(s.now(), 'msg_1', 'Read'));
    appendFileSync(s.log, line.slice(0, 40));
    s.agents.scan({ force: true });
    assert.equal(s.agents.snapshot().usage.today.replies, 0);
    appendFileSync(s.log, line.slice(40) + '\n');
    s.agents.scan({ force: true });
    assert.equal(s.agents.snapshot().usage.today.replies, 1);
  } finally {
    s.done();
  }
});

test('permission prompts from the hook show as "needs you"', () => {
  const s = setup();
  try {
    s.live();
    s.write(user(s.now()), reply(s.now(), 'msg_1', 'Bash'));
    s.agents.scan({ force: true });
    assert.equal(s.agents.hook({ hook_event_name: 'Notification', session_id: SID, message: 'Claude needs your permission to use Bash' }), true);
    // The idle nudge after a finished turn is not an alert.
    assert.equal(s.agents.hook({ hook_event_name: 'Notification', session_id: SID, message: 'Claude is waiting for your input' }), false);
    assert.equal(s.agents.hook({ hook_event_name: 'Stop', session_id: SID }), false);
    const snap = s.agents.snapshot();
    assert.equal(snap.sessions[0].status, 'waiting');
    assert.deepEqual(snap.events.map((e) => e.kind), ['waiting']);
    // The agent carries on once it's answered.
    s.tick(2000);
    s.write(reply(s.now(), 'msg_2', 'Edit'));
    s.agents.scan({ force: true });
    assert.equal(s.agents.snapshot().sessions[0].status, 'working');
  } finally {
    s.done();
  }
});

test('closed sessions show as closed, then drop off', () => {
  const s = setup();
  try {
    s.write(user(s.now()), turnEnd(s.now(), 1000));
    s.agents.scan({ force: true });
    assert.equal(s.agents.snapshot().sessions[0].status, 'closed');
    s.tick(4 * 60 * 60 * 1000);
    assert.equal(s.agents.snapshot().sessions.length, 0);
  } finally {
    s.done();
  }
});

test('no ~/.claude folder is fine', () => {
  const agents = new Agents({ home: join(tmpdir(), 'deckos-no-such-dir-' + process.pid) });
  agents.scan({ force: true });
  const snap = agents.snapshot();
  assert.equal(snap.available, false);
  assert.deepEqual(snap.sessions, []);
});
