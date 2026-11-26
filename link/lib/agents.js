// Coding-agent sessions on this laptop (Claude Code), for the deck's Agents tab.
//
// Reads Claude Code's own session logs in ~/.claude/projects/*/*.jsonl and
// its live-session list in ~/.claude/sessions/*.json. Only metadata ever
// leaves this module: project folder name, the short session title, status,
// tool names, timestamps and token counts. Never prompts, replies, code,
// commands or file contents.
//
// The log format is Claude Code's internal one and can change between
// versions, so every field is read defensively and unknown lines are skipped.

import { readdirSync, statSync, openSync, readSync, closeSync, readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
// A reply has to take at least this long before "done" pings the deck, so a
// quick back-and-forth chat doesn't ding on every message.
export const DONE_ALERT_MS = 20 * 1000;
const RECENT_MS = 3 * 60 * 60 * 1000; // closed sessions stay listed this long
const MAX_SESSIONS = 8;
const MAX_EVENTS = 30;
const MIN_SCAN_GAP_MS = 1500;
const CHUNK = 1024 * 1024;

// Local calendar day, e.g. "2026-11-27".
export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// "C:\me\WorkSpace\perch" -> "perch"
function projectName(cwd) {
  if (!cwd) return '';
  return basename(String(cwd).replace(/[\\/]+$/, '')) || String(cwd);
}

const clip = (s, n) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export class Agents {
  constructor({ home = join(homedir(), '.claude'), now = () => Date.now(), isAlive = pidAlive } = {}) {
    this.home = home;
    this.now = now;
    this.isAlive = isAlive;
    this.files = new Map(); // path -> per-file state
    this.events = [];
    this.seq = 0;
    this.lastScan = 0;
    this.primed = false; // the first scan reads history without alerting
  }

  get available() {
    return existsSync(join(this.home, 'projects'));
  }

  // ------------------------------------------------------------ reading

  scan({ force = false } = {}) {
    const now = this.now();
    if (!force && now - this.lastScan < MIN_SCAN_GAP_MS) return;
    this.lastScan = now;
    const since = Math.min(startOfDay(now) - 6 * DAY, now - RECENT_MS);
    const root = join(this.home, 'projects');
    let dirs = [];
    try {
      dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch (_) {
      this.primed = true;
      return;
    }
    for (const dir of dirs) {
      let names = [];
      try {
        names = readdirSync(join(root, dir.name));
      } catch (_) {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const path = join(root, dir.name, name);
        let st;
        try {
          st = statSync(path);
        } catch (_) {
          continue;
        }
        if (st.mtimeMs < since && !this.files.has(path)) continue;
        this.readFile(path, st);
      }
    }
    this.primed = true;
  }

  readFile(path, st) {
    let f = this.files.get(path);
    if (!f) {
      f = {
        sessionId: basename(path, '.jsonl'),
        cwd: '',
        title: '',
        offset: 0,
        rest: '',
        status: 'idle',
        lastTool: '',
        lastAt: 0,
        waiting: null,
        msgIds: new Set(),
        days: {}
      };
      this.files.set(path, f);
    }
    if (st.size < f.offset) {
      // The log was rewritten; start over.
      f.offset = 0;
      f.rest = '';
      f.msgIds.clear();
      f.days = {};
    }
    if (st.size === f.offset) return;
    let fd;
    try {
      fd = openSync(path, 'r');
      const buf = Buffer.alloc(CHUNK);
      while (f.offset < st.size) {
        const n = readSync(fd, buf, 0, Math.min(CHUNK, st.size - f.offset), f.offset);
        if (n <= 0) break;
        f.offset += n;
        const text = f.rest + buf.toString('utf8', 0, n);
        const lines = text.split('\n');
        // The last piece may be half a line still being written.
        f.rest = lines.pop();
        for (const line of lines) this.readLine(f, line);
      }
    } catch (_) {
      // Locked or vanished mid-read: try again on the next scan.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  readLine(f, line) {
    if (!line || line.length < 2) return;
    let r;
    try {
      r = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (!r || typeof r !== 'object') return;
    if (r.cwd) f.cwd = r.cwd;
    if (r.sessionId) f.sessionId = r.sessionId;
    const at = Date.parse(r.timestamp) || 0;

    if (r.type === 'ai-title' && r.aiTitle) f.title = clip(r.aiTitle, 80);
    if (r.type === 'custom-title' && r.customTitle) f.title = clip(r.customTitle, 80);

    if (r.type === 'user' && !r.isMeta && !r.isSidechain) {
      f.status = 'working';
      f.waiting = null;
      if (at) f.lastAt = at;
    }

    if (r.type === 'assistant' && r.message) {
      const m = r.message;
      if (!r.isSidechain) {
        f.status = 'working';
        f.waiting = null;
        if (at) f.lastAt = at;
        const tool = Array.isArray(m.content) ? m.content.filter((c) => c && c.type === 'tool_use').pop() : null;
        if (tool && tool.name) f.lastTool = clip(tool.name, 40);
      }
      // The same reply is logged once per content block; count it once.
      const id = m.id || r.requestId;
      const u = m.usage;
      if (id && u && !f.msgIds.has(id)) {
        f.msgIds.add(id);
        const day = (f.days[dayKey(at || this.now())] ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, replies: 0 });
        day.input += Number(u.input_tokens) || 0;
        day.output += Number(u.output_tokens) || 0;
        day.cacheRead += Number(u.cache_read_input_tokens) || 0;
        day.cacheWrite += Number(u.cache_creation_input_tokens) || 0;
        day.replies += 1;
      }
    }

    // Claude Code writes this when a turn ends: the agent is done and idle.
    if (r.type === 'system' && r.subtype === 'turn_duration' && !r.isSidechain) {
      f.status = 'done';
      f.waiting = null;
      if (at) f.lastAt = at;
      const ms = Number(r.durationMs) || 0;
      if (this.primed && ms >= DONE_ALERT_MS) {
        this.push({ kind: 'done', sessionId: f.sessionId, project: projectName(f.cwd), title: f.title, durationMs: ms });
      }
    }
  }

  // --------------------------------------------------------------- hooks

  // Called by the optional Claude Code Notification hook (see README). This is
  // the only way to know the agent is blocked on a permission prompt.
  hook(body) {
    if (!body || typeof body !== 'object') return false;
    const event = body.hook_event_name;
    if (event !== 'Notification') return false;
    const message = clip(body.message, 120);
    // The "waiting for your input" nudge comes after a turn is already done.
    if (/waiting for your input/i.test(message)) return false;
    const sessionId = clip(body.session_id, 64);
    const f = [...this.files.values()].find((x) => x.sessionId === sessionId);
    if (f) {
      f.status = 'waiting';
      f.waiting = this.now();
      if (body.cwd) f.cwd = body.cwd;
    }
    this.push({
      kind: 'waiting',
      sessionId,
      project: projectName((f && f.cwd) || body.cwd),
      title: (f && f.title) || '',
      message: message || 'Needs you'
    });
    return true;
  }

  push(ev) {
    this.seq += 1;
    this.events.push({ seq: this.seq, at: this.now(), ...ev });
    if (this.events.length > MAX_EVENTS) this.events.shift();
  }

  // ------------------------------------------------------------ snapshot

  liveSessions() {
    const live = new Map();
    let names = [];
    try {
      names = readdirSync(join(this.home, 'sessions'));
    } catch (_) {
      return live;
    }
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const s = JSON.parse(readFileSync(join(this.home, 'sessions', name), 'utf8'));
        if (s && s.sessionId && Number.isInteger(s.pid) && this.isAlive(s.pid)) live.set(s.sessionId, s);
      } catch (_) {
        // half-written or unreadable: skip
      }
    }
    return live;
  }

  snapshot({ after = 0 } = {}) {
    const now = this.now();
    const live = this.liveSessions();
    const sessions = [];
    const byId = new Map();
    for (const f of this.files.values()) {
      // A resumed session can span files; keep the most recent one.
      const prev = byId.get(f.sessionId);
      if (!prev || f.lastAt > prev.lastAt) byId.set(f.sessionId, f);
    }
    for (const f of byId.values()) {
      const isLive = live.has(f.sessionId);
      if (!isLive && now - f.lastAt > RECENT_MS) continue;
      if (!f.lastAt && !isLive) continue;
      let status = f.status;
      if (!isLive) status = 'closed';
      // No log line for 10 minutes while "working" means it was interrupted.
      else if (status === 'working' && now - f.lastAt > 10 * 60 * 1000) status = 'idle';
      sessions.push({
        id: f.sessionId,
        project: projectName(f.cwd || (isLive && live.get(f.sessionId).cwd)),
        title: f.title,
        status,
        live: isLive,
        lastTool: status === 'working' ? f.lastTool : '',
        lastAt: f.lastAt,
        waitingSince: status === 'waiting' ? f.waiting : null
      });
    }
    const rank = { waiting: 0, working: 1, done: 2, idle: 3, closed: 4 };
    sessions.sort((a, b) => rank[a.status] - rank[b.status] || b.lastAt - a.lastAt);

    // Token totals per day for the last 7 days.
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const key = dayKey(startOfDay(now) - i * DAY + 12 * 60 * 60 * 1000);
      const t = { date: key, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, replies: 0 };
      for (const f of this.files.values()) {
        const d = f.days[key];
        if (!d) continue;
        t.input += d.input;
        t.output += d.output;
        t.cacheRead += d.cacheRead;
        t.cacheWrite += d.cacheWrite;
        t.replies += d.replies;
      }
      t.total = t.input + t.output + t.cacheRead + t.cacheWrite;
      days.push(t);
    }

    return {
      available: this.available,
      now,
      seq: this.seq,
      sessions: sessions.slice(0, MAX_SESSIONS),
      usage: { today: days[days.length - 1], days },
      events: this.events.filter((e) => e.seq > after)
    };
  }
}
