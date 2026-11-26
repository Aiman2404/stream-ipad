// Agents tab (DeckOS Link only): coding-agent sessions running on the laptop,
// today's token usage, and a chime + banner when an agent finishes a long
// task or is stuck waiting for permission.
//
// Polls the laptop the whole time the deck is signed in to Link (every 3 s,
// every 15 s while the deck is in the background), so alerts arrive on any tab.

import { $, escapeHtml, store } from '../util.js';
import { linkApi } from '../link.js';

const FAST_MS = 3000;
const SLOW_MS = 15000;

const STATUS = {
  waiting: { label: 'needs you', tone: 'warn' },
  working: { label: 'working', tone: 'live' },
  done: { label: 'done', tone: 'ok' },
  idle: { label: 'idle', tone: '' },
  closed: { label: 'closed', tone: '' }
};

function ago(ms, now) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return `${h}h ago`;
}

function compact(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function minutes(ms) {
  const m = Math.round(ms / 60000);
  return m < 1 ? `${Math.round(ms / 1000)}s` : `${m} min`;
}

// A soft two-note chime made on the fly, so there's no audio file to load.
// iOS only lets a page play sound after a touch, so the first tap anywhere
// unlocks it.
class Chime {
  constructor() {
    this.ctx = null;
    const unlock = () => {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!this.ctx) this.ctx = new Ctx();
      if (this.ctx.state === 'suspended') this.ctx.resume();
      // A silent blip finishes the unlock on older iOS.
      const o = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      g.gain.value = 0;
      o.connect(g).connect(this.ctx.destination);
      o.start();
      o.stop(this.ctx.currentTime + 0.01);
      window.removeEventListener('pointerdown', unlock, true);
    };
    window.addEventListener('pointerdown', unlock, true);
  }

  play(kind) {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    // done: rising fifth. needs you: the same two notes falling, played twice.
    const notes = kind === 'waiting' ? [880, 659, 880, 659] : [659, 988];
    const t0 = ctx.currentTime + 0.02;
    notes.forEach((freq, i) => {
      const t = t0 + i * 0.16;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + 0.55);
    });
  }
}

export class AgentsView {
  constructor({ onOpen } = {}) {
    this.onOpen = onOpen || (() => {});
    this.visible = false;
    this.data = null;
    this.seq = null; // null until the first answer, so old events never ping
    this.timer = null;
    this.running = false;
    this.sound = store.get('deckos.agentSound', true);
    this.chime = new Chime();
    this.bannerTimer = null;
    document.addEventListener('visibilitychange', () => this.schedule(0));
  }

  // Called once the deck is signed in to Link.
  start() {
    if (this.running) return;
    this.running = true;
    this.render();
    this.poll();
  }

  setVisible(visible) {
    this.visible = visible;
    if (visible) {
      this.setBadge(false);
      this.render();
      this.schedule(0);
    }
  }

  schedule(ms) {
    if (!this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.poll(), ms == null ? (document.hidden ? SLOW_MS : FAST_MS) : ms);
  }

  async poll() {
    try {
      const data = await linkApi(`/api/agents?after=${this.seq == null ? 0 : this.seq}`);
      // A restarted Link counts events from zero again: treat it as a fresh start.
      const first = this.seq == null || data.seq < this.seq;
      this.seq = data.seq;
      this.data = data;
      if (!first) data.events.forEach((ev) => this.alert(ev));
      if (this.visible) this.render();
    } catch (err) {
      // Laptop asleep or Link restarting: keep trying quietly.
      if (err.status === 401) this.running = false;
    }
    this.schedule();
  }

  alert(ev) {
    const where = ev.title || ev.project || 'Agent';
    const text =
      ev.kind === 'waiting'
        ? { head: 'Needs you', body: `${where} · ${ev.message || 'waiting for permission'}` }
        : { head: 'Done', body: `${where}${ev.durationMs ? ` · took ${minutes(ev.durationMs)}` : ''}` };
    const el = $('#agentAlert');
    if (el) {
      el.dataset.kind = ev.kind;
      $('#agentAlertHead').textContent = text.head;
      $('#agentAlertBody').textContent = text.body;
      el.hidden = false;
      // Restart the slide-in even if a banner is already showing.
      el.classList.remove('is-visible');
      void el.offsetWidth;
      el.classList.add('is-visible');
      clearTimeout(this.bannerTimer);
      this.bannerTimer = setTimeout(() => this.hideBanner(), ev.kind === 'waiting' ? 20000 : 9000);
    }
    if (this.sound) this.chime.play(ev.kind);
    if (!this.visible) this.setBadge(true);
  }

  hideBanner() {
    const el = $('#agentAlert');
    if (el) el.classList.remove('is-visible');
  }

  bindBanner() {
    const el = $('#agentAlert');
    if (!el || el.dataset.bound) return;
    el.dataset.bound = '1';
    el.addEventListener('click', () => {
      this.hideBanner();
      this.onOpen();
    });
  }

  setBadge(on) {
    const tab = document.querySelector('.tab[data-tab="agents"]');
    if (tab) tab.classList.toggle('has-badge', on);
  }

  render() {
    this.bindBanner();
    const root = $('#agents');
    if (!root) return;
    const d = this.data;
    const bell = `<button class="pill" id="agentSound" aria-pressed="${this.sound}" aria-label="Alert sound">${this.sound ? '🔔 Sound on' : '🔕 Sound off'}</button>`;

    if (!d) {
      root.innerHTML = '<div class="spinner" style="margin:40px auto"></div>';
      return;
    }
    if (!d.available) {
      root.innerHTML = `<div class="lyrics-empty"><strong>No agents on this laptop</strong><span>Sessions show up here when Claude Code runs on the laptop that runs DeckOS Link.</span></div>`;
      return;
    }

    const today = d.usage.today;
    const max = Math.max(1, ...d.usage.days.map((x) => x.output));
    const bars = d.usage.days
      .map((x, i) => {
        const h = Math.max(4, Math.round((x.output / max) * 100));
        const day = new Date(`${x.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'narrow' });
        const isToday = i === d.usage.days.length - 1;
        return `<div class="ag-bar${isToday ? ' is-today' : ''}" title="${escapeHtml(x.date)}: ${compact(x.output)} written"><i style="height:${x.output ? h : 4}%"></i><span>${escapeHtml(day)}</span></div>`;
      })
      .join('');

    const cards = d.sessions.length
      ? d.sessions
          .map((s) => {
            const st = STATUS[s.status] || STATUS.idle;
            const detail =
              s.status === 'working' && s.lastTool
                ? `using ${escapeHtml(s.lastTool)}`
                : s.status === 'waiting'
                  ? 'waiting for permission'
                  : s.lastAt
                    ? ago(s.lastAt, d.now)
                    : '';
            return `
              <div class="ag-card" data-status="${escapeHtml(s.status)}">
                <span class="ag-dot" data-tone="${st.tone}"></span>
                <div class="ag-main">
                  <strong>${escapeHtml(s.title || s.project || 'Session')}</strong>
                  <span>${escapeHtml(s.title ? s.project : '')}</span>
                </div>
                <div class="ag-side">
                  <b data-tone="${st.tone}">${st.label}</b>
                  <span>${detail}</span>
                </div>
              </div>`;
          })
          .join('')
      : `<div class="ag-none">No agent sessions in the last few hours.</div>`;

    root.innerHTML = `
      <div class="ag-usage">
        <div class="ag-stat"><b class="mono">${today.replies}</b><span>replies today</span></div>
        <div class="ag-stat" title="${compact(today.total)} tokens including cache"><b class="mono">${compact(today.output)}</b><span>tokens written</span></div>
        <div class="ag-bars" aria-label="Tokens written, last 7 days">${bars}</div>
      </div>
      <div class="ag-list">${cards}</div>
      <div class="ag-foot">
        <span>Pings when a task takes 20 s or more, or needs your OK.</span>
        ${bell}
      </div>`;

    $('#agentSound').addEventListener('click', () => {
      this.sound = !this.sound;
      store.set('deckos.agentSound', this.sound);
      if (this.sound) this.chime.play('done');
      this.render();
    });
  }
}
