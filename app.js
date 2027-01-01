'use strict';

/*
 * Productivity Tracker
 *
 * Stopwatches hold a lifetime total (totalMs) that only goes back to zero when
 * the user resets it. Timers count down, and every millisecond a timer runs is
 * added to each stopwatch it is linked to. Links are many-to-many.
 *
 * A timer is a sequence of rounds: work, rest, work, rest, ..., work (no rest
 * after the last round). A plain timer is one round with no rest. Work time is
 * credited to the timer's work stopwatches; rest time only goes to its
 * (optional) rest stopwatches.
 *
 * Timers store wall-clock timestamps rather than counting ticks, so time keeps
 * accruing correctly while the app is closed or the tab is in the background.
 * `settle()` moves any not-yet-credited run time onto the linked stopwatches;
 * it is called on every tick and before any change to a timer.
 */

const STORAGE_KEY = 'linked-clock-v1';
const PRESET_MINUTES = [5, 10, 15, 20, 25, 30, 45, 60];
const POMODORO_MINUTES = [25, 50, 90];
const CAT_MAX_DEPTH = 6; // category › subcategory › … levels
const MIN_SESSION_MS = 60_000; // shorter runs aren't logged as sessions

// "Extra study" is a count-up stopwatch built on the timer machinery: a
// timer so long it never really ends, linked to every stopwatch.
const EXTRA_MS = 99 * 3_600_000;
const isExtra = (t) => t?.builtin === 'extra';

function newExtra(stopwatchIds) {
  return {
    id: 'extra', builtin: 'extra', name: 'Extra study',
    workMs: EXTRA_MS, restMs: 0, reps: 1,
    stopwatchIds, restStopwatchIds: [], ringtone: DEFAULT_RINGTONE,
    status: 'idle', elapsedMs: 0, runStartedAt: null, creditedWorkMs: 0, creditedRestMs: 0,
    createdAt: Date.now(),
  };
}

function newPomodoro() {
  return {
    id: 'pomodoro', builtin: 'pomodoro', name: 'Pomodoro',
    workMs: 25 * 60_000, restMs: 0, reps: 1,
    stopwatchIds: [], restStopwatchIds: [], ringtone: DEFAULT_RINGTONE,
    status: 'idle', elapsedMs: 0, runStartedAt: null, creditedWorkMs: 0, creditedRestMs: 0,
    createdAt: Date.now(),
  };
}

// Custom Pomodoro lengths set in the Custom screen are saved as presets.
const MAX_POMO_PRESETS = 6;
const pomoKey = (p) => `${p.workMs}|${p.restMs}|${p.reps}`;
const isBuiltinPomo = (p) => p.restMs === 0 && p.reps === 1 && POMODORO_MINUTES.some((m) => m * 60_000 === p.workMs);
const shortLen = (ms) => (ms % 60_000 === 0 ? `${ms / 60_000}m` : fmtDuration(ms));
const pomoLabel = (p) => (p.reps === 1 && !p.restMs ? shortLen(p.workMs) : `${shortLen(p.workMs)}/${shortLen(p.restMs)} ×${p.reps}`);
const pomoSetting = (t) => ({ workMs: t.workMs, restMs: t.restMs, reps: t.reps });

/** Remember the Pomodoro's current custom setting as a one-click preset. Returns true if it's new. */
function savePomoPreset(t) {
  if (t.builtin !== 'pomodoro') return false;
  const p = pomoSetting(t);
  const list = t.customPresets || [];
  if (isBuiltinPomo(p) || list.some((x) => pomoKey(x) === pomoKey(p))) return false;
  t.customPresets = [...list, p].slice(-MAX_POMO_PRESETS);
  t.updatedAt = Date.now();
  return true;
}

function removePomoPreset(t, p) {
  t.customPresets = (t.customPresets || []).filter((x) => pomoKey(x) !== pomoKey(p));
  commit();
}

/** Switch the Pomodoro to a preset. Time already run stays counted. */
function setPomodoroPreset(t, p) {
  if (pomoKey(pomoSetting(t)) === pomoKey(p)) return;
  if (t.status === 'running' || t.status === 'paused') {
    if (!confirm(`Switch the Pomodoro to ${pomoLabel(p)}? This restarts the countdown; time already run stays counted.`)) return;
  }
  settle(t);
  cancelBooked(t.id);
  t.workMs = p.workMs;
  t.restMs = p.restMs;
  t.reps = p.reps;
  resetRun(t);
  lastTimerId = t.id;
  commit();
}
const setPomodoroLength = (t, min) => setPomodoroPreset(t, { workMs: min * 60_000, restMs: 0, reps: 1 });
const MAX_SOUND_BYTES = 15 * 1024 * 1024;
const DEFAULT_RINGTONE = 'builtin:beeps';
const APP_VERSION = '2027.01.10';

// ---------------------------------------------------------------------------
// State & persistence

let state = loadState();

function emptyState() {
  // log: per-day locked-in work time, keyed 'YYYY-MM-DD' (local time).
  // commitments: per-day committed study time in ms, same keys.
  // sessions: finished timer runs with an optional focus rating (1-3) and place.
  // distractions: per-day count of "Got distracted" taps.
  // categories: what you study, as folders: [{ id, name, subs: [{ id, name }] }].
  return { stopwatches: [], timers: [], log: {}, commitments: {}, promptedDay: '', sessions: [], distractions: {}, categories: [] };
}

function normalize(raw) {
  const s = emptyState();
  if (!raw || typeof raw !== 'object') return s;
  s.stopwatches = (Array.isArray(raw.stopwatches) ? raw.stopwatches : [])
    .filter((w) => w && typeof w.id === 'string')
    .map((w) => ({
      id: w.id,
      name: String(w.name ?? 'Stopwatch'),
      totalMs: Math.max(0, Number(w.totalMs) || 0),
      createdAt: Number(w.createdAt) || Date.now(),
      updatedAt: Number(w.updatedAt) || 0,
      resetAt: Number(w.resetAt) || 0,
    }));
  const ids = new Set(s.stopwatches.map((w) => w.id));
  const linkList = (v) => (Array.isArray(v) ? v : []).filter((id) => ids.has(id));
  s.timers = (Array.isArray(raw.timers) ? raw.timers : [])
    .filter((t) => t && typeof t.id === 'string')
    .map((t) => ({
      id: t.id,
      name: String(t.name ?? 'Timer'),
      // `durationMs` / `creditedMs` are from before interval timers existed.
      workMs: Math.max(1000, Number(t.workMs ?? t.durationMs) || 0),
      restMs: Math.max(0, Number(t.restMs) || 0),
      reps: Math.min(99, Math.max(1, Math.floor(Number(t.reps) || 1))),
      stopwatchIds: linkList(t.stopwatchIds),
      restStopwatchIds: linkList(t.restStopwatchIds),
      ringtone: typeof t.ringtone === 'string' ? t.ringtone : DEFAULT_RINGTONE,
      status: ['idle', 'running', 'paused', 'done'].includes(t.status) ? t.status : 'idle',
      elapsedMs: Math.max(0, Number(t.elapsedMs) || 0),
      runStartedAt: t.runStartedAt == null ? null : Number(t.runStartedAt),
      creditedWorkMs: Math.max(0, Number(t.creditedWorkMs ?? t.creditedMs) || 0),
      creditedRestMs: Math.max(0, Number(t.creditedRestMs) || 0),
      createdAt: Number(t.createdAt) || Date.now(),
      updatedAt: Number(t.updatedAt) || 0,
      ...(['pomodoro', 'extra'].includes(t.builtin) ? { builtin: t.builtin } : {}),
      ...(t.builtin === 'pomodoro' && Array.isArray(t.customPresets) ? {
        customPresets: t.customPresets
          .map((p) => ({ workMs: Math.max(1000, Number(p?.workMs) || 0), restMs: Math.max(0, Number(p?.restMs) || 0), reps: Math.min(99, Math.max(1, Math.floor(Number(p?.reps) || 1))) }))
          .filter((p, i, a) => a.findIndex((x) => pomoKey(x) === pomoKey(p)) === i)
          .slice(-MAX_POMO_PRESETS),
      } : {}),
    }));
  // The built-in Pomodoro timer always exists, once, at the top.
  const pomos = s.timers.filter((t) => t.builtin === 'pomodoro');
  const extras = s.timers.filter(isExtra);
  s.timers = s.timers.filter((t) => !t.builtin);
  s.timers.unshift(pomos[0] || newPomodoro());
  // Extra study feeds every stopwatch and is open-ended.
  const extra = extras[0] || newExtra([]);
  extra.workMs = EXTRA_MS; extra.restMs = 0; extra.reps = 1;
  extra.stopwatchIds = s.stopwatches.map((w) => w.id);
  extra.restStopwatchIds = [];
  s.timers.push(extra);
  for (const t of s.timers) {
    if (t.status === 'running' && !Number.isFinite(t.runStartedAt)) t.status = 'paused';
  }
  const isDay = (k) => /^\d{4}-\d{2}-\d{2}$/.test(k);
  for (const [k, d] of Object.entries(raw.log && typeof raw.log === 'object' ? raw.log : {})) {
    const workMs = Math.max(0, Number(d?.workMs) || 0);
    const setAt = Number(d?.setAt) || 0; // when a session edit last changed this day by hand
    if (!isDay(k) || (!workMs && !setAt)) continue;
    s.log[k] = { workMs, firstStart: Number(d.firstStart) || null, lastEnd: Number(d.lastEnd) || null, ...(setAt ? { setAt } : {}) };
  }
  for (const [k, v] of Object.entries(raw.commitments && typeof raw.commitments === 'object' ? raw.commitments : {})) {
    const ms = Math.max(0, Number(v) || 0);
    if (isDay(k) && ms) s.commitments[k] = ms;
  }
  s.promptedDay = typeof raw.promptedDay === 'string' ? raw.promptedDay : '';
  s.sessions = (Array.isArray(raw.sessions) ? raw.sessions : [])
    .filter((x) => x && typeof x.id === 'string' && Number(x.end))
    .map((x) => ({
      id: x.id,
      timerName: String(x.timerName ?? 'Timer').slice(0, 60),
      end: Number(x.end),
      workMs: Math.max(0, Number(x.workMs) || 0),
      // Ratings were 1–3 before the 1–10 slider: 1→2, 2→5, 3→9.
      focus: x.focusScale === 10
        ? (Number(x.focus) >= 1 && Number(x.focus) <= 10 ? Math.round(Number(x.focus)) : null)
        : ({ 1: 2, 2: 5, 3: 9 }[Number(x.focus)] ?? null),
      focusScale: 10,
      place: String(x.place ?? '').trim().slice(0, 40),
      subject: String(x.subject ?? '').trim().slice(0, 60),
      // catPath: category ids from the top folder down (older saves had catId/subId).
      ...((() => {
        const path = Array.isArray(x.catPath) ? x.catPath : [x.catId, x.subId];
        const ids = path.filter((id) => typeof id === 'string' && id).slice(0, CAT_MAX_DEPTH);
        return ids.length ? { catPath: ids } : {};
      })()),
      editedAt: Number(x.editedAt) || 0,
    }));
  const catName = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const catTree = (list, depth) => (depth >= CAT_MAX_DEPTH || !Array.isArray(list) ? [] : list)
    .filter((c) => c && typeof c.id === 'string' && catName(c.name))
    .map((c) => ({ id: c.id, name: catName(c.name), updatedAt: Number(c.updatedAt) || 0, subs: catTree(c.subs, depth + 1) }));
  s.categories = catTree(raw.categories, 0);
  for (const [k, v] of Object.entries(raw.distractions && typeof raw.distractions === 'object' ? raw.distractions : {})) {
    const n = Math.max(0, Math.floor(Number(v) || 0));
    if (isDay(k) && n) s.distractions[k] = n;
  }
  // Bookkeeping for syncing between devices.
  s.modifiedAt = Number(raw.modifiedAt) || 0;
  s.historyClearedAt = Number(raw.historyClearedAt) || 0;
  s.deleted = {};
  for (const [id, at] of Object.entries(raw.deleted && typeof raw.deleted === 'object' ? raw.deleted : {})) {
    if (Number(at)) s.deleted[id] = Number(at);
  }
  return s;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normalize(JSON.parse(raw));
  } catch (err) {
    console.warn('Could not load saved data', err);
  }
  return normalize({}); // adds the built-in Pomodoro and Extra study timers
}

let afterSave = () => {}; // set by the sync code
function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('Could not save data', err);
  }
  afterSave();
}

const uid = () =>
  (crypto.randomUUID && crypto.randomUUID()) ||
  Date.now().toString(36) + Math.random().toString(36).slice(2);

const findStopwatch = (id) => state.stopwatches.find((w) => w.id === id);

// ---------------------------------------------------------------------------
// Timer engine

const totalLength = (t) => t.reps * t.workMs + (t.reps - 1) * t.restMs;

function timerElapsed(t, now = Date.now()) {
  let e = t.elapsedMs;
  if (t.status === 'running') e += Math.max(0, now - t.runStartedAt);
  return Math.min(e, totalLength(t));
}

/** How much of the first `e` ms of the sequence was work (the rest was rest). */
function workWithin(t, e) {
  const cycle = t.workMs + t.restMs;
  const full = Math.floor(e / cycle);
  return full * t.workMs + Math.min(e - full * cycle, t.workMs);
}

/** Where in the sequence the timer is after `e` ms. */
function phaseAt(t, e) {
  if (e >= totalLength(t)) return { kind: 'done', round: t.reps, segment: t.reps * 2 - 1, remaining: 0, length: t.workMs };
  const cycle = t.workMs + t.restMs;
  const idx = Math.floor(e / cycle);
  const within = e - idx * cycle;
  return within < t.workMs
    ? { kind: 'work', round: idx + 1, segment: idx * 2, remaining: t.workMs - within, length: t.workMs }
    : { kind: 'rest', round: idx + 1, segment: idx * 2 + 1, remaining: cycle - within, length: t.restMs };
}

function credit(ids, ms) {
  for (const id of ids) {
    const w = findStopwatch(id);
    if (w) w.totalMs += ms;
  }
}

// ---------------------------------------------------------------------------
// Lock-in history: when work time happened, split into calendar days

const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const keyToDate = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const nextMidnight = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); };

/** Record that work happened between wall-clock times a and b. */
function logWork(a, b) {
  while (a < b) {
    const end = Math.min(b, nextMidnight(a));
    const k = dayKey(a);
    const d = (state.log[k] ||= { workMs: 0, firstStart: null, lastEnd: null });
    d.workMs += end - a;
    d.firstStart = d.firstStart == null ? a : Math.min(d.firstStart, a);
    d.lastEnd = d.lastEnd == null ? end : Math.max(d.lastEnd, end);
    a = end;
  }
}

/** Calls fn(a, b) for each work stretch of the sequence between elapsed e0 and e1. */
function forEachWorkRange(t, e0, e1, fn) {
  const cycle = t.workMs + t.restMs;
  for (let c = Math.floor(e0 / cycle); c * cycle < e1; c++) {
    const a = Math.max(e0, c * cycle);
    const b = Math.min(e1, c * cycle + t.workMs);
    if (b > a) fn(a, b);
  }
}

/** Credit uncredited run time to linked stopwatches. Returns true if the timer just finished. */
function settle(t, now = Date.now()) {
  const elapsed = timerElapsed(t, now);
  // Log the work done since the last settle. Within the current run, elapsed
  // time maps linearly onto the wall clock, even if the app was closed.
  const settled = t.creditedWorkMs + t.creditedRestMs;
  if (t.status === 'running' && elapsed > settled) {
    const base = t.runStartedAt - t.elapsedMs;
    forEachWorkRange(t, Math.max(settled, t.elapsedMs), elapsed, (a, b) => logWork(base + a, base + b));
  }
  const work = workWithin(t, elapsed);
  const rest = elapsed - work;
  if (work > t.creditedWorkMs) {
    credit(t.stopwatchIds, work - t.creditedWorkMs);
    t.creditedWorkMs = work;
  }
  if (rest > t.creditedRestMs) {
    credit(t.restStopwatchIds, rest - t.creditedRestMs);
    t.creditedRestMs = rest;
  }
  if (t.status === 'running' && elapsed >= totalLength(t)) {
    t.status = 'done';
    t.elapsedMs = totalLength(t);
    t.runStartedAt = null;
    return true;
  }
  return false;
}

function resetRun(t) {
  t.status = 'idle';
  t.elapsedMs = 0;
  t.creditedWorkMs = 0;
  t.creditedRestMs = 0;
  t.runStartedAt = null;
}

function startTimer(t) {
  settle(t);
  if (t.status === 'done') resetRun(t);
  if (t.status === 'running') return;
  t.status = 'running';
  t.runStartedAt = Date.now();
}

function pauseTimer(t) {
  if (t.status !== 'running') return;
  const now = Date.now();
  if (settle(t, now)) return; // it finished at the same moment
  t.elapsedMs = timerElapsed(t, now);
  t.runStartedAt = null;
  t.status = 'paused';
}

function resetTimer(t) {
  settle(t); // time already run stays on the stopwatches
  if (isExtra(t)) finishExtra(t);
  resetRun(t);
}

/** Finishing an extra study stretch counts as a session, with the check-in. */
function finishExtra(t) {
  const ms = t.creditedWorkMs;
  if (ms < 1000) return;
  // Same ending as a regular timer (ringtone, toast, notification, glow,
  // check-in), once the card has been redrawn after the reset.
  setTimeout(() => announceFinished(t, { workMs: ms }), 0);
}

/**
 * End a timer early, wherever it stands: the time it ran stays counted, it
 * goes back to ready, and you get the usual ending and check-in.
 */
function finishTimer(t) {
  if (isExtra(t)) return resetTimer(t);
  settle(t);
  const workMs = t.creditedWorkMs;
  const restMs = t.creditedRestMs;
  resetRun(t);
  if (workMs + restMs >= 1000) setTimeout(() => announceFinished(t, { workMs, restMs, early: true }), 0);
}

// ---------------------------------------------------------------------------
// Formatting

function fmtClock(ms, { alwaysHours = false } = {}) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 || alwaysHours ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtDuration(ms) {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || !parts.length) parts.push(`${s}s`);
  return parts.join(' ');
}

// Remaining time rounds up so a timer shows 00:01 until it truly hits zero.
const fmtRemaining = (ms) => fmtClock(Math.ceil(ms / 1000) * 1000);

const isInterval = (t) => t.reps > 1 || t.restMs > 0;

function describeTimer(t) {
  if (!isInterval(t)) return `${fmtDuration(t.workMs)} timer`;
  const parts = [`${fmtDuration(t.workMs)} work`];
  if (t.restMs && t.reps > 1) parts.push(`${fmtDuration(t.restMs)} rest`);
  parts.push(`${t.reps} round${t.reps === 1 ? '' : 's'}`);
  return `${parts.join(' · ')} — ${fmtDuration(totalLength(t))} total`;
}

// ---------------------------------------------------------------------------
// DOM helpers

const $ = (sel, root = document) => root.querySelector(sel);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

// ---------------------------------------------------------------------------
// Rendering

const timerList = $('#timer-list');
const stopwatchList = $('#stopwatch-list');

function render() {
  renderTimers();
  renderBuiltins();
  renderStopwatches();
  renderDashboard();
  updateLive();
  renderFocusMode();
}

function renderTimers() {
  const pomo = state.timers.find((t) => t.builtin === 'pomodoro');
  $('#pomodoro-slot').replaceChildren(...(pomo ? [timerCard(pomo)] : []));
  const own = state.timers.filter((t) => !t.builtin);
  timerList.replaceChildren(...own.map(timerCard));
  const extra = state.timers.find(isExtra);
  $('#extra-slot').replaceChildren(...(extra ? [extraCard(extra)] : []));
  $('#timer-empty').hidden = own.length > 0;
}

function extraCard(t) {
  return el('article', { class: `card timer extra ${t.status}`, 'data-timer': t.id },
    el('div', { class: 'card-top' },
      el('h3', { class: 'card-name', text: t.name }),
      el('span', { class: `status-dot ${t.status}`, 'data-status': '' })
    ),
    el('div', { class: 'big-time', 'data-remaining': '' }),
    el('p', { class: 'sub', text: 'Counts up like a stopwatch — for when you want to keep going. Press Finish to end it like a timer. Adds to the lock-in totals and all your stopwatches.' }),
    el('div', { class: 'actions' },
      t.status === 'running'
        ? el('button', { class: 'btn', onclick: () => act(t, pauseTimer), text: 'Stop' })
        : el('button', { class: 'btn go', onclick: () => act(t, startTimer), text: t.status === 'paused' ? 'Resume' : 'Start' }),
      el('button', { class: 'btn', onclick: () => act(t, resetTimer), disabled: t.status === 'idle', text: 'Finish' }),
      el('button', { class: 'btn', onclick: () => openTimerDialog(t), text: 'Ringtone' })
    )
  );
}

function timerCard(t) {
  const work = t.stopwatchIds.map(findStopwatch).filter(Boolean);
  const rest = t.restStopwatchIds.map(findStopwatch).filter(Boolean);
  const primary =
    t.status === 'running'
      ? el('button', { class: 'btn', onclick: () => act(t, pauseTimer), text: 'Pause' })
      : el('button', {
          class: 'btn go',
          onclick: () => act(t, startTimer),
          text: t.status === 'paused' ? 'Resume' : t.status === 'done' ? 'Restart' : 'Start',
        });
  return el(
    'article',
    { class: `card timer ${t.status}${t.builtin ? ' builtin' : ''}`, 'data-timer': t.id },
    el('div', { class: 'card-top' },
      el('h3', { class: 'card-name', text: t.name }),
      el('span', { class: `status-dot ${t.status}`, 'data-status': '' })
    ),
    el('div', { class: 'big-time', 'data-remaining': '' }),
    t.builtin === 'pomodoro'
      ? el('div', { class: 'pomo-presets', role: 'group', 'aria-label': 'Pomodoro length' },
          POMODORO_MINUTES.map((min) => {
            const active = t.workMs === min * 60_000 && t.reps === 1 && !t.restMs;
            return el('button', { class: `btn${active ? ' active' : ''}`, 'aria-pressed': String(active), text: `${min}m`, onclick: () => setPomodoroLength(t, min) });
          }),
          (t.customPresets || []).map((p) => {
            const active = pomoKey(pomoSetting(t)) === pomoKey(p);
            const label = pomoLabel(p);
            return el('span', { class: `pomo-custom${active ? ' active' : ''}` },
              el('button', { class: `btn${active ? ' active' : ''}`, 'aria-pressed': String(active), title: 'Your saved preset', text: label, onclick: () => setPomodoroPreset(t, p) }),
              el('button', { class: 'pomo-x', 'aria-label': `Remove the ${label} preset`, title: 'Remove preset', text: '×', onclick: () => removePomoPreset(t, p) }));
          }))
      : null,
    isInterval(t) ? el('p', { class: 'phase', 'data-phase': '' }) : null,
    el('p', { class: 'sub', text: describeTimer(t) }),
    el('div', { class: 'progress' }, el('span', { 'data-progress': '' })),
    el('div', { class: 'chips' },
      // Every timer's work time feeds the built-in lock-in totals.
      el('span', { class: 'chip', text: '→ Lock-in totals' }),
      work.map((w) => el('span', { class: 'chip', text: `→ ${w.name}` })),
      rest.map((w) => el('span', { class: 'chip rest', text: `rest → ${w.name}` }))
    ),
    el('div', { class: 'actions' },
      primary,
      el('button', {
        class: 'btn',
        onclick: () => act(t, resetTimer),
        disabled: t.status === 'idle',
        text: 'Reset',
      }),
      t.status === 'running' || t.status === 'paused'
        ? el('button', { class: 'btn finish', onclick: () => act(t, finishTimer), title: 'End now and log the time so far', text: 'Finish' })
        : null,
      el('button', { class: 'btn', onclick: () => openTimerDialog(t), text: t.builtin ? 'Custom' : 'Edit' }),
      t.builtin ? null : el('button', { class: 'btn danger', onclick: () => deleteTimer(t), text: 'Delete' })
    )
  );
}

function renderStopwatches() {
  stopwatchList.replaceChildren(
    ...state.stopwatches.map((w) => {
      const chips = [];
      for (const t of state.timers) {
        if (t.stopwatchIds.includes(w.id)) chips.push(el('span', { class: 'chip', text: `← ${t.name}` }));
        if (t.restStopwatchIds.includes(w.id)) chips.push(el('span', { class: 'chip rest', text: `← ${t.name} (rest)` }));
      }
      return el(
        'article',
        { class: 'card stopwatch', 'data-stopwatch': w.id },
        el('div', { class: 'card-top' },
          el('h3', { class: 'card-name', text: w.name }),
          el('span', { class: 'status-dot', 'data-status': '' })
        ),
        el('div', { class: 'big-time', 'data-total': '' }),
        el('p', { class: 'sub', 'data-total-words': '' }),
        el('div', { class: 'chips' },
          chips.length ? chips : el('span', { class: 'chip', text: 'No timers linked yet' })
        ),
        el('div', { class: 'actions' },
          el('button', { class: 'btn', onclick: () => openStopwatchDialog(w), text: 'Edit' }),
          el('button', { class: 'btn', onclick: () => resetStopwatch(w), text: 'Reset' }),
          el('button', { class: 'btn danger', onclick: () => deleteStopwatch(w), text: 'Delete' })
        )
      );
    })
  );
  $('#stopwatch-empty').hidden = state.stopwatches.length > 0;
}

// Built-in lock-in totals. They read straight from the day log, so they count
// all work time once and start over automatically when the period ends.
const BUILTINS = [
  { kind: 'day', name: 'Daily lock in', resets: () => 'Resets at midnight' },
  { kind: 'week', name: 'Weekly lock in', resets: () => 'Resets Sunday at midnight' },
  { kind: 'month', name: 'Monthly lock in', resets: (now) => `Resets at the end of ${new Date(now).toLocaleDateString(undefined, { month: 'long' })}` },
];

function renderBuiltins() {
  $('#builtin-list').replaceChildren(
    ...BUILTINS.map((b) =>
      el('article', { class: 'card stopwatch builtin', 'data-builtin': b.kind },
        el('div', { class: 'card-top' },
          el('h3', { class: 'card-name', text: b.name }),
          el('span', { class: 'status-dot', 'data-status': '' })
        ),
        el('div', { class: 'big-time', 'data-total': '' }),
        el('p', { class: 'sub' }, el('span', { class: 'auto-badge', text: 'auto' }), el('span', { 'data-resets': '' }))
      )
    )
  );
}

/** Is any timer in a work stretch right now? */
const anyWorking = (now) =>
  state.timers.some((t) => t.status === 'running' && phaseAt(t, timerElapsed(t, now)).kind === 'work');

/** Is stopwatch `w` gaining time right now? */
function isCounting(w, now) {
  return state.timers.some((t) => {
    if (t.status !== 'running') return false;
    const kind = phaseAt(t, timerElapsed(t, now)).kind;
    return (kind === 'work' && t.stopwatchIds.includes(w.id)) || (kind === 'rest' && t.restStopwatchIds.includes(w.id));
  });
}

/** Update only the ticking numbers so buttons keep focus between ticks. */
function updateLive(now = Date.now()) {
  for (const t of state.timers) {
    const card = document.querySelector(`[data-timer="${CSS.escape(t.id)}"]`);
    if (!card) continue;
    if (isExtra(t)) {
      $('[data-remaining]', card).textContent = fmtClock(timerElapsed(t, now), { alwaysHours: true });
      const dot = $('[data-status]', card);
      dot.className = `status-dot ${t.status}`;
      dot.textContent = { idle: 'Ready', running: 'Counting', paused: 'Stopped', done: 'Done' }[t.status];
      continue;
    }
    const p = phaseAt(t, timerElapsed(t, now));
    const phaseKind = t.status === 'idle' ? 'work' : p.kind;
    card.classList.toggle('work', phaseKind === 'work');
    card.classList.toggle('rest', phaseKind === 'rest');
    $('[data-remaining]', card).textContent =
      t.status === 'idle' ? fmtClock(t.workMs) : fmtRemaining(p.remaining);
    $('[data-progress]', card).style.width =
      t.status === 'done' ? '100%' : `${((p.length - (t.status === 'idle' ? p.length : p.remaining)) / p.length) * 100}%`;
    const phaseEl = $('[data-phase]', card);
    if (phaseEl) {
      phaseEl.textContent =
        t.status === 'done'
          ? `All ${t.reps} round${t.reps === 1 ? '' : 's'} complete`
          : `${phaseKind === 'rest' ? 'Rest' : 'Work'} · round ${t.status === 'idle' ? 1 : p.round} of ${t.reps}`;
    }
    const dot = $('[data-status]', card);
    const resting = t.status === 'running' && p.kind === 'rest';
    dot.className = `status-dot ${resting ? 'resting' : t.status}`;
    dot.textContent = resting
      ? 'Resting'
      : { idle: 'Ready', running: 'Running', paused: 'Paused', done: 'Done' }[t.status];
  }
  for (const w of state.stopwatches) {
    const card = stopwatchList.querySelector(`[data-stopwatch="${CSS.escape(w.id)}"]`);
    if (!card) continue;
    const running = isCounting(w, now);
    $('[data-total]', card).textContent = fmtClock(w.totalMs, { alwaysHours: true });
    $('[data-total-words]', card).textContent = describeTotal(w.totalMs);
    const dot = $('[data-status]', card);
    dot.className = `status-dot${running ? ' running' : ''}`;
    dot.textContent = running ? 'Counting' : 'Idle';
  }
  const working = anyWorking(now);
  for (const b of BUILTINS) {
    const card = $(`[data-builtin="${b.kind}"]`);
    if (!card) continue;
    $('[data-total]', card).textContent = fmtClock(periodTotal(b.kind, now), { alwaysHours: true });
    $('[data-resets]', card).textContent = b.resets(now);
    const dot = $('[data-status]', card);
    dot.className = `status-dot${working ? ' running' : ''}`;
    dot.textContent = working ? 'Counting' : 'Idle';
  }
  updateToday(now);
  updateFocusMode(now);
}

function describeTotal(ms) {
  const hours = ms / 3_600_000;
  if (hours >= 24) return `${(hours / 24).toFixed(1)} days total`;
  if (hours >= 1) return `${hours.toFixed(1)} hours total`;
  return `${Math.floor(ms / 60000)} minutes total`;
}

// ---------------------------------------------------------------------------
// Periods & stats

const weekKey = (k) => { const d = keyToDate(k); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return dayKey(d.getTime()); };
const monthKey = (k) => k.slice(0, 7);
const dayWork = (k) => state.log[k]?.workMs || 0;

function periodTotal(kind, now = Date.now()) {
  const today = dayKey(now);
  if (kind === 'day') return dayWork(today);
  const match = kind === 'week' ? ((k) => weekKey(k) === weekKey(today)) : ((k) => monthKey(k) === monthKey(today));
  let sum = 0;
  for (const [k, d] of Object.entries(state.log)) if (match(k)) sum += d.workMs;
  return sum;
}

/** Group the day log into weeks or months: [{ key, total, days }] sorted oldest first. */
function groupLog(keyFn) {
  const groups = new Map();
  for (const [k, d] of Object.entries(state.log)) {
    const g = keyFn(k);
    const cur = groups.get(g) || { key: g, total: 0, days: 0 };
    cur.total += d.workMs;
    cur.days += d.workMs > 0 ? 1 : 0;
    groups.set(g, cur);
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Mean / median / max / min over items with value > 0. */
function stats(items) {
  const xs = items.filter((i) => i.value > 0);
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a.value - b.value);
  const mid = sorted.length / 2;
  const median = sorted.length % 2 ? sorted[Math.floor(mid)].value : (sorted[mid - 1].value + sorted[mid].value) / 2;
  return {
    n: xs.length,
    total: xs.reduce((s, i) => s + i.value, 0),
    mean: xs.reduce((s, i) => s + i.value, 0) / xs.length,
    median,
    max: sorted[sorted.length - 1],
    min: sorted[0],
  };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fmtHM = (ms) => {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${pad2(m % 60)}m`;
};
const fmtTimeOfDay = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtMinuteOfDay = (min) => fmtTimeOfDay(new Date(2000, 0, 1, 0, Math.round(min)).getTime());
const fmtDay = (k, opts = { weekday: 'short', month: 'short', day: 'numeric' }) => keyToDate(k).toLocaleDateString(undefined, opts);
const fmtDayLong = (k) => fmtDay(k, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const fmtWeek = (k) => {
  const end = keyToDate(k); end.setDate(end.getDate() + 6);
  return `${fmtDay(k, { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
};
const fmtMonth = (k) => keyToDate(`${k}-01`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
const minuteOfDay = (ms) => { const d = new Date(ms); return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60; };

function addDays(k, n) { const d = keyToDate(k); d.setDate(d.getDate() + n); return dayKey(d.getTime()); }

// A session that runs past midnight is split, so the day before "ends" and the
// day after "starts" at exactly midnight. Those aren't real start/finish times.
const startCarriedOver = (k) => state.log[k]?.firstStart === keyToDate(k).getTime() && state.log[addDays(k, -1)]?.lastEnd === state.log[k].firstStart;
const endCarriedOver = (k) => state.log[k]?.lastEnd === keyToDate(addDays(k, 1)).getTime() && state.log[addDays(k, 1)]?.firstStart === state.log[k].lastEnd;

// For averages and earliest/latest, times before 4 AM count as late the night before.
const NIGHT_MINUTES = 240;
const rhythmMinutes = (m) => (m < NIGHT_MINUTES ? m + 1440 : m);

/** Commitment outcome for a day: 'met', 'missed', 'pending' (today, not yet met) or null (none set). */
function commitmentResult(k, today) {
  const c = state.commitments[k];
  if (!c) return null;
  if (dayWork(k) >= c) return 'met';
  return k === today ? 'pending' : 'missed';
}

/** Days in a row (ending today, or yesterday if today isn't done yet) where test(day) holds. */
function currentStreak(today, test, todayCounts) {
  let k = todayCounts(today) ? today : addDays(today, -1);
  let n = 0;
  while (test(k)) { n++; k = addDays(k, -1); }
  return n;
}

function longestStreak(keys, test) {
  if (!keys.length) return 0;
  const sorted = [...keys].sort();
  let best = 0, run = 0, prev = null;
  for (const k of sorted) {
    if (!test(k)) { run = 0; prev = k; continue; }
    run = prev && addDays(prev, 1) === k && run ? run + 1 : 1;
    best = Math.max(best, run);
    prev = k;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Dashboard rendering

const tile = (label, value, note) =>
  el('div', { class: 'tile' },
    el('div', { class: 'tile-label', text: label }),
    el('div', { class: 'tile-value', text: value }),
    note ? el('div', { class: 'tile-note', text: note }) : null
  );

function statTiles(s, unit, fmtLabel) {
  if (!s) return [el('p', { class: 'empty-note', text: 'No locked-in time yet — run a timer and it shows up here.' })];
  return [
    tile(`Average per ${unit}`, fmtHM(s.mean), `across ${s.n} ${unit}${s.n === 1 ? '' : 's'} studied`),
    tile('Median', fmtHM(s.median)),
    tile('Best', fmtHM(s.max.value), fmtLabel(s.max.key)),
    tile('Lowest', fmtHM(s.min.value), fmtLabel(s.min.key)),
    tile('Total', fmtHM(s.total)),
  ];
}

function table(head, rows) {
  if (!rows.length) return [];
  return [
    el('thead', {}, el('tr', {}, head.map((h) => el('th', { text: h })))),
    el('tbody', {}, rows.map((r) => el('tr', {}, r.map((c) => (c?.span ? el('td', { colspan: c.span }, c.node) : c instanceof Node ? el('td', {}, c) : el('td', { text: c })))))),
  ];
}

/**
 * Single-series bar chart with an optional marker per bar (the commitment).
 * items: [{ label, value, marker?, current?, tip }]
 */
function barChart(items, { markerLabel } = {}) {
  if (!items.some((i) => i.value > 0 || i.marker)) return [];
  const top = Math.max(...items.map((i) => Math.max(i.value, i.marker || 0)));
  const stepH = [0.5, 1, 2, 3, 4, 6, 8, 12, 24, 48, 96, 168, 336].find((h) => top / 3_600_000 / h <= 4) || 672;
  const max = Math.max(stepH * 3_600_000, Math.ceil(top / (stepH * 3_600_000)) * stepH * 3_600_000);
  const ticks = [];
  for (let v = stepH * 3_600_000; v <= max + 1; v += stepH * 3_600_000) ticks.push(v);
  const pct = (v) => `${(v / max) * 100}%`;
  // About six labels, counted back from the newest bar so the last one is always shown.
  const labelEvery = Math.ceil(items.length / 6);
  const plot = el('div', { class: 'chart-plot' },
    ticks.map((v) => el('div', { class: 'chart-grid', style: `bottom:${pct(v)}` })),
    items.map((i) =>
      el('div', {
        class: `chart-col${i.current ? ' current' : ''}`,
        tabindex: '0',
        'data-tip': i.tip,
        'aria-label': i.tip.replace(/\n/g, ', ') + (i.period ? ' — open details' : ''),
        ...(i.period ? { 'data-period': `${i.period.kind}:${i.period.key}`, role: 'button' } : {}),
      },
        el('div', { class: 'chart-bar', style: `height:${pct(i.value)}` }),
        i.marker ? el('div', { class: 'chart-mark', style: `bottom:${pct(i.marker)}` }) : null
      )
    )
  );
  const hasCurrent = items.some((i) => i.current && i.value > 0);
  return [
    el('div', { class: 'chart' },
      el('div', { class: 'chart-y' }, ticks.map((v) => el('span', { style: `bottom:${pct(v)};transform:translateY(50%)`, text: fmtHM(v).replace(' 00m', '') }))),
      plot,
      el('div', { class: 'chart-x' }, items.map((i, idx) => el('span', { text: (items.length - 1 - idx) % labelEvery === 0 ? i.label : '' })))
    ),
    el('div', { class: 'chart-legend' },
      el('span', {}, el('i', { class: 'sw-bar' }), 'Locked in'),
      hasCurrent ? el('span', {}, el('i', { class: 'sw-cur' }), 'In progress') : null,
      markerLabel && items.some((i) => i.marker) ? el('span', {}, el('i', { class: 'sw-mark' }), markerLabel) : null
    ),
  ];
}

// One shared tooltip for every chart (hover, keyboard focus, or tap).
const chartTip = $('#chart-tip');
function showTip(col) {
  // Inside a dialog the tip must live in the dialog to sit above it.
  const host = col.closest('dialog') || document.body;
  if (chartTip.parentElement !== host) host.append(chartTip);
  const [first, ...rest] = col.dataset.tip.split('\n');
  chartTip.replaceChildren(el('strong', { text: first }), ...rest.map((line) => el('div', { text: line })));
  chartTip.hidden = false;
  const r = col.getBoundingClientRect();
  const w = chartTip.offsetWidth, h = chartTip.offsetHeight;
  chartTip.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2))}px`;
  chartTip.style.top = `${Math.max(8, r.top - h - 8)}px`;
}
const hideTip = () => { chartTip.hidden = true; };
document.addEventListener('pointerover', (e) => { const c = e.target.closest?.('[data-tip]'); if (c) showTip(c); });
document.addEventListener('pointerout', (e) => { if (e.target.closest?.('[data-tip]')) hideTip(); });
document.addEventListener('focusin', (e) => { if (e.target.dataset?.tip) showTip(e.target); });
document.addEventListener('focusout', (e) => { if (e.target.dataset?.tip) hideTip(); });
window.addEventListener('scroll', hideTip, { passive: true });

function renderDashboard(now = Date.now()) {
  lastDashboard = now;
  hideTip();
  const today = dayKey(now);
  // Keep each table's scroll position across re-renders.
  const scroll = {};
  for (const w of document.querySelectorAll('[data-scroll]')) scroll[w.dataset.scroll] = w.scrollTop;

  // --- Days
  const dayKeys = Object.keys(state.log).filter((k) => dayWork(k) > 0).sort();
  $('#day-stats').replaceChildren(
    ...statTiles(stats(dayKeys.map((k) => ({ key: k, value: dayWork(k) }))), 'day', fmtDayLong),
    ...(dayKeys.length
      ? [tile('Days studied', `${dayKeys.length}`, `of ${Math.round((keyToDate(today) - keyToDate(dayKeys[0])) / 86_400_000) + 1} days since ${fmtDay(dayKeys[0])}`)]
      : [])
  );
  const last30 = Array.from({ length: 30 }, (_, i) => addDays(today, i - 29));
  $('#day-chart').replaceChildren(...barChart(last30.map((k) => {
    const c = state.commitments[k];
    const lines = [fmtDayLong(k), `Locked in: ${fmtHM(dayWork(k))}`];
    if (c) lines.push(`Commitment: ${fmtHM(c)} — ${{ met: 'met', missed: 'missed', pending: 'in progress' }[commitmentResult(k, today)]}`);
    return { label: fmtDay(k, { month: 'numeric', day: 'numeric' }), value: dayWork(k), marker: c, current: k === today, tip: lines.join('\n') + '\nClick for details', period: { kind: 'day', key: k } };
  }), { markerLabel: 'Commitment' }));
  const tableDays = [...new Set([...dayKeys, ...Object.keys(state.commitments)])].sort().reverse();
  $('#day-table').replaceChildren(...table(
    ['Date', 'Locked in', 'Started', 'Ended', 'Commitment', 'Met?'],
    tableDays.map((k) => {
      const d = state.log[k];
      const working = k === today && anyWorking(now);
      return [
        fmtDayLong(k),
        fmtHM(dayWork(k)),
        d?.firstStart ? fmtTimeOfDay(d.firstStart) + (startCarriedOver(k) ? ' (cont.)' : '') : '—',
        working ? 'still going' : d?.lastEnd ? fmtTimeOfDay(d.lastEnd) + (endCarriedOver(k) ? ' (cont.)' : '') : '—',
        state.commitments[k] ? fmtHM(state.commitments[k]) : '—',
        resultCell(commitmentResult(k, today)),
      ];
    })
  ));

  // --- Weeks
  const weeks = groupLog(weekKey);
  const curWeek = weekKey(today);
  $('#week-stats').replaceChildren(...statTiles(stats(weeks.map((w) => ({ key: w.key, value: w.total }))), 'week', (k) => `Week of ${fmtWeek(k)}`));
  const last12w = Array.from({ length: 12 }, (_, i) => addDays(curWeek, (i - 11) * 7));
  $('#week-chart').replaceChildren(...barChart(last12w.map((k) => {
    const w = weeks.find((x) => x.key === k);
    return { label: fmtDay(k, { month: 'numeric', day: 'numeric' }), value: w?.total || 0, current: k === curWeek, tip: `Week of ${fmtWeek(k)}\nLocked in: ${fmtHM(w?.total || 0)}\nDays studied: ${w?.days || 0}\nClick for details`, period: { kind: 'week', key: k } };
  })));
  $('#week-table').replaceChildren(...table(
    ['Week', 'Locked in', 'Days studied', 'Avg per study day'],
    [...weeks].reverse().filter((w) => w.total > 0).map((w) => [fmtWeek(w.key) + (w.key === curWeek ? ' (this week)' : ''), fmtHM(w.total), `${w.days}`, fmtHM(w.total / Math.max(1, w.days))])
  ));

  // --- Months
  const months = groupLog(monthKey);
  const curMonth = monthKey(today);
  $('#month-stats').replaceChildren(...statTiles(stats(months.map((m) => ({ key: m.key, value: m.total }))), 'month', fmtMonth));
  const last12m = Array.from({ length: 12 }, (_, i) => { const d = keyToDate(today); return dayKey(new Date(d.getFullYear(), d.getMonth() - 11 + i, 1).getTime()).slice(0, 7); });
  $('#month-chart').replaceChildren(...barChart(last12m.map((k) => {
    const m = months.find((x) => x.key === k);
    return { label: keyToDate(`${k}-01`).toLocaleDateString(undefined, { month: 'short' }), value: m?.total || 0, current: k === curMonth, tip: `${fmtMonth(k)}\nLocked in: ${fmtHM(m?.total || 0)}\nDays studied: ${m?.days || 0}\nClick for details`, period: { kind: 'month', key: k } };
  })));
  $('#month-table').replaceChildren(...table(
    ['Month', 'Locked in', 'Days studied', 'Avg per study day'],
    [...months].reverse().filter((m) => m.total > 0).map((m) => [fmtMonth(m.key) + (m.key === curMonth ? ' (this month)' : ''), fmtHM(m.total), `${m.days}`, fmtHM(m.total / Math.max(1, m.days))])
  ));

  // --- Commitments
  const committed = Object.keys(state.commitments).sort();
  const decided = committed.filter((k) => commitmentResult(k, today) !== 'pending');
  const met = committed.filter((k) => commitmentResult(k, today) === 'met');
  const isMet = (k) => commitmentResult(k, today) === 'met';
  $('#commit-stats').replaceChildren(
    ...(committed.length
      ? [
          tile('Days met', `${met.length} of ${decided.length}`, decided.length ? `${Math.round((met.length / decided.length) * 100)}% of committed days` : 'today still in progress'),
          tile('Current streak', plural(currentStreak(today, isMet, isMet), 'day'), 'meeting your commitment'),
          tile('Longest streak', plural(longestStreak(committed, isMet), 'day')),
          tile('Average commitment', fmtHM(committed.reduce((s, k) => s + state.commitments[k], 0) / committed.length)),
        ]
      : [el('p', { class: 'empty-note', text: 'No commitments yet. Set one for today in the Today section above.' })])
  );
  $('#commit-table').replaceChildren(...table(
    ['Date', 'Committed', 'Locked in', 'Result'],
    [...committed].reverse().map((k) => [fmtDayLong(k), fmtHM(state.commitments[k]), fmtHM(dayWork(k)), resultCell(commitmentResult(k, today))])
  ));

  // --- Streaks & rhythm
  const studied = (k) => dayWork(k) > 0;
  const startKeys = dayKeys.filter((k) => state.log[k].firstStart && !startCarriedOver(k));
  const endKeys = dayKeys.filter((k) => state.log[k].lastEnd && !endCarriedOver(k) && !(k === today && anyWorking(now)));
  const startMin = (k) => rhythmMinutes(minuteOfDay(state.log[k].firstStart));
  // Minutes since that day's midnight, so ending at midnight is 24:00, not 0:00.
  const endMin = (k) => rhythmMinutes((state.log[k].lastEnd - keyToDate(k).getTime()) / 60000);
  const pick = (keys, f, better) => keys.reduce((a, b) => (a == null || better(f(b), f(a)) ? b : a), null);
  const earliestStart = pick(startKeys, startMin, (x, y) => x < y);
  const latestEnd = pick(endKeys, endMin, (x, y) => x > y);
  const avg = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const cur = currentStreak(today, studied, studied);
  $('#habit-stats').replaceChildren(
    ...(dayKeys.length
      ? [
          tile('Current streak', plural(cur, 'day'), 'with any locked-in time'),
          tile('Longest streak', plural(longestStreak(dayKeys, studied), 'day')),
          startKeys.length ? tile('Average start', fmtMinuteOfDay(avg(startKeys.map(startMin)))) : null,
          endKeys.length ? tile('Average finish', fmtMinuteOfDay(avg(endKeys.map(endMin)))) : null,
          earliestStart ? tile('Earliest start', fmtTimeOfDay(state.log[earliestStart].firstStart), fmtDayLong(earliestStart)) : null,
          latestEnd ? tile('Latest finish', fmtTimeOfDay(state.log[latestEnd].lastEnd), fmtDayLong(latestEnd)) : null,
        ]
      : [el('p', { class: 'empty-note', text: 'Streaks and start/finish times appear once you have locked-in time.' })])
  );

  renderHeatmap(today);
  renderFocusStats();
  renderPeriod(); // keep an open breakdown up to date

  for (const w of document.querySelectorAll('[data-scroll]')) w.scrollTop = scroll[w.dataset.scroll] || 0;
  updateToday(now);
}

// --- Calendar heatmap: last 26 weeks, one square per day, Monday at the top.
const HM_LEVELS = [0, 1, 2, 3]; // hours: >0 → l1, ≥1 → l2, ≥2 → l3, ≥3 → l4
function heatLevel(ms) {
  if (ms <= 0) return 0;
  const h = ms / 3_600_000;
  return h >= 3 ? 4 : h >= 2 ? 3 : h >= 1 ? 2 : 1;
}

function renderHeatmap(today) {
  // As many weeks as fit (up to a year); 26 when the tab is hidden and has no width.
  const width = $('#heatmap').clientWidth;
  const weeks = width ? Math.max(12, Math.min(53, Math.floor((width - 34) / 17))) : 26;
  const first = addDays(weekKey(today), -(weeks - 1) * 7);
  const cells = [];
  const months = [];
  let lastMonth = '';
  let lastLabelAt = -9;
  for (let w = 0; w < weeks; w++) {
    const monday = addDays(first, w * 7);
    const m = monthKey(monday);
    // Label a month at its first week, if there's room since the previous label.
    const label = m !== lastMonth && w - lastLabelAt >= 3;
    months.push(el('span', { text: label ? keyToDate(monday).toLocaleDateString(undefined, { month: 'short' }) : '' }));
    if (label) lastLabelAt = w;
    lastMonth = m;
    for (let d = 0; d < 7; d++) {
      const k = addDays(monday, d);
      if (k > today) { cells.push(el('div', { class: 'hm-cell future' })); continue; }
      const work = dayWork(k);
      const result = commitmentResult(k, today);
      const lines = [fmtDayLong(k), work ? `Locked in: ${fmtHM(work)}` : 'No study time'];
      if (state.commitments[k]) lines.push(`Commitment: ${fmtHM(state.commitments[k])} — ${{ met: 'met', missed: 'missed', pending: 'in progress' }[result]}`);
      cells.push(el('div', {
        class: `hm-cell l${heatLevel(work)}${result === 'met' ? ' met' : ''}${k === today ? ' today' : ''}`,
        tabindex: '0',
        'data-tip': lines.join('\n') + '\nClick for details',
        'data-period': `day:${k}`,
        role: 'button',
        'aria-label': lines.join(', '),
      }));
    }
  }
  const dayNames = ['Mon', '', 'Wed', '', 'Fri', '', 'Sun'];
  const wrap = $('#heatmap');
  wrap.replaceChildren(
    el('div', { class: 'heatmap' },
      el('div', { class: 'hm-months' }, months),
      el('div', { class: 'hm-body' },
        el('div', { class: 'hm-days' }, dayNames.map((n) => el('span', { text: n }))),
        el('div', { class: 'hm-grid' }, cells)
      )
    ),
    el('div', { class: 'hm-legend' },
      el('span', { class: 'scale' }, 'Less',
        ...[0, 1, 2, 3, 4].map((l) => el('i', { class: `hm-cell l${l}`, title: ['None', 'Under 1h', '1–2h', '2–3h', '3h+'][l] })),
        'More'),
      el('span', { class: 'scale' }, el('i', { class: 'hm-cell l2 met' }), 'Met commitment'),
      el('span', { text: 'Squares: none · under 1h · 1–2h · 2–3h · 3h+' })
    )
  );
}

// --- Focus ratings and places
// 1–10 focus scale: a word, an emoji and a color (red → amber → green → violet).
const FOCUS_LEVELS = [
  [1, '😵', 'Totally distracted'], [2, '😫', 'Distracted'], [3, '😩', 'Struggling'],
  [4, '😕', 'Distractible'], [5, '😐', 'Okay'], [6, '🙂', 'Decent'],
  [7, '😊', 'Focused'], [8, '😤', 'Dialed in'], [9, '🔥', 'Locked in'], [10, '🚀', 'Fully locked in'],
];
const focusLevel = (v) => FOCUS_LEVELS[Math.min(10, Math.max(1, Math.round(v))) - 1];
function focusColor(v) {
  // Hue sweeps red (0) to green (135) across 1–9; 10 glows violet.
  if (v >= 9.5) return 'hsl(275 85% 65%)';
  return `hsl(${Math.round(((Math.max(1, v) - 1) / 8.5) * 135)} 80% 52%)`;
}
const focusPill = (v) => el('span', { class: 'focus-pill', style: `--fc:${focusColor(v)}`, text: `${focusLevel(v)[1]} ${v}/10` });
const avgFocus = (list) => {
  const rated = list.filter((x) => x.focus);
  return rated.length ? rated.reduce((a, x) => a + x.focus, 0) / rated.length : null;
};
const fmtFocus = (v) => (v == null ? '—' : `${v.toFixed(1)} / 10 ${focusLevel(v)[1]}`);

/** The category nodes along a path of ids, or null if any is gone. */
function resolvePath(path) {
  const nodes = [];
  let list = state.categories;
  for (const id of path || []) {
    const n = list.find((v) => v.id === id);
    if (!n) return null;
    nodes.push(n);
    list = n.subs;
  }
  return nodes;
}

/** Just the last part of what was studied ("GroupBy", not "Data science › … › GroupBy"), full path on hover. */
function subjectEnd(x) {
  const full = subjectLabel(x);
  if (!full) return '—';
  return el('span', { title: full, text: full.split(' › ').pop() });
}

/** "Category › Sub › …" for a session, using today's names (falls back to the name saved with it). */
function subjectLabel(x) {
  const nodes = x.catPath && resolvePath(x.catPath);
  return nodes && nodes.length ? nodes.map((n) => n.name).join(' › ') : (x.subject || '');
}

function placeStats(field = 'place', list = state.sessions) {
  const map = new Map();
  const get = field === 'subject' ? subjectLabel : (x) => x[field];
  for (const x of list) {
    const v = get(x);
    if (!v) continue;
    const key = v.toLowerCase();
    const cur = map.get(key) || { name: v, list: [] };
    cur.list.push(x);
    map.set(key, cur);
  }
  return [...map.values()].map((p) => ({
    name: p.name,
    sessions: p.list.length,
    work: p.list.reduce((a, x) => a + x.workMs, 0),
    focus: avgFocus(p.list),
  }));
}

/** Subjects as a folder tree: each category's total, with its subcategories (at any depth) under it. */
function subjectTreeRows(list = state.sessions) {
  const stat = (xs) => ({ sessions: xs.length, work: xs.reduce((a, x) => a + x.workMs, 0), focus: avgFocus(xs) });
  const root = { kids: new Map(), list: [], direct: [] };
  for (const x of list) {
    const nodes = x.catPath && resolvePath(x.catPath);
    const chain = nodes && nodes.length ? nodes.map((n) => ({ key: `id:${n.id}`, name: n.name, folder: true })) : (x.subject ? [{ key: `t:${x.subject.toLowerCase()}`, name: x.subject, folder: false }] : []);
    if (!chain.length) continue;
    let g = root;
    for (const c of chain) {
      if (!g.kids.has(c.key)) g.kids.set(c.key, { key: c.key, name: c.name, folder: c.folder, kids: new Map(), list: [], direct: [] });
      g = g.kids.get(c.key);
      g.list.push(x);
    }
    g.direct.push(x);
  }
  const rows = [];
  // Inside an open folder, each item shows its share of that folder's time.
  const split = (work, parent) => {
    const pct = parent.work ? Math.round((work / parent.work) * 100) : 0;
    return el('span', { class: 'tree-split', title: `${fmtHM(work)} of ${parent.name}'s ${fmtHM(parent.work)}` },
      el('span', { class: 'split-bar', 'aria-hidden': 'true' }, el('i', { style: `width:${pct}%` })),
      el('span', { class: 'split-text', text: `${fmtHM(work)} · ${pct}% of ${parent.name}` }));
  };
  const walk = (g, depth, parentKey, parent) => {
    const kids = [...g.kids.values()].map((k) => ({ ...k, ...stat(k.list) })).sort((a, b) => b.work - a.work);
    for (const k of kids) {
      const key = `${parentKey}/${k.key}`;
      const label = `${k.folder && !depth ? '📁 ' : ''}${k.name}`;
      const cls = depth ? 'tree-sub' : 'tree-cat';
      // Folders with something inside open and close; they start closed.
      const open = openFolders.has(key);
      const name = k.kids.size
        ? el('button', {
            type: 'button', class: `tree-toggle ${cls}`, style: `--d:${depth}`, 'aria-expanded': String(open),
            title: open ? 'Hide what\'s inside' : 'Show what\'s inside',
            onclick: () => { if (open) openFolders.delete(key); else openFolders.add(key); saveOpenFolders(); renderDashboard(); },
          }, el('span', { class: 'tree-caret', 'aria-hidden': 'true', text: '▸' }), label)
        : el('span', { class: `${cls} tree-leaf`, style: `--d:${depth}`, text: label });
      // Totals sit on the top-level category only; opening it lists what was studied inside.
      rows.push(depth ? [name, { span: 3, node: split(k.work, parent) }] : [name, `${k.sessions}`, fmtHM(k.work), fmtFocus(k.focus)]);
      if (!k.kids.size || !open) continue;
      walk(k, depth + 1, key, k);
      // Time logged to the folder itself, so the shares add up to its total.
      if (k.direct.length) {
        const work = k.direct.reduce((a, x) => a + x.workMs, 0);
        rows.push([el('span', { class: 'tree-sub tree-leaf muted', style: `--d:${depth + 1}`, text: `${k.name} (general)` }), { span: 3, node: split(work, k) }]);
      }
    }
  };
  walk(root, 0, '', null);
  return rows;
}

// Which folders are open in the subjects table (this device only).
const OPEN_FOLDERS_KEY = STORAGE_KEY + ':open-folders';
let openFolders = new Set();
try { openFolders = new Set(JSON.parse(localStorage.getItem(OPEN_FOLDERS_KEY) || '[]')); } catch {}
const saveOpenFolders = () => { try { localStorage.setItem(OPEN_FOLDERS_KEY, JSON.stringify([...openFolders])); } catch {} };

/** "Edit" for a logged session; "Add details" when its check-in was skipped. */
function sessionEditBtn(x) {
  const missing = !subjectLabel(x) && !x.focus && !x.place;
  return el('button', {
    class: `btn session-edit${missing ? ' missing' : ''}`, text: missing ? 'Add details' : 'Edit',
    'aria-label': `${missing ? 'Add details to' : 'Edit'} the session finished ${fmtDay(dayKey(x.end))} at ${fmtTimeOfDay(x.end)}`,
    onclick: () => openSessionEditor(state.sessions.find((v) => v.id === x.id)),
  });
}

$('#add-session').addEventListener('click', () => openSessionEditor());

function renderFocusStats() {
  const sessions = state.sessions;
  const places = placeStats().sort((a, b) => b.work - a.work);
  const subjects = placeStats('subject').sort((a, b) => b.work - a.work);
  const rated = sessions.filter((x) => x.focus);
  const weekStart = weekKey(dayKey(Date.now()));
  const weekDistractions = Object.entries(state.distractions).filter(([k]) => k >= weekStart).reduce((a, [, n]) => a + n, 0);
  const bestPlace = places.filter((p) => p.focus != null && p.sessions >= 2).sort((a, b) => b.focus - a.focus)[0];
  $('#focus-stats').replaceChildren(
    ...(sessions.length
      ? [
          tile('Average focus', fmtFocus(avgFocus(sessions)), `${rated.length} of ${sessions.length} sessions rated`),
          tile('Locked-in sessions', `${sessions.filter((x) => x.focus >= 9).length}`, 'rated 9 or 10'),
          subjects[0] ? tile('Top subject', subjects[0].name, `${fmtHM(subjects[0].work)} over ${plural(subjects[0].sessions, 'session')}`) : null,
          places[0] ? tile('Most-used place', places[0].name, `${fmtHM(places[0].work)} over ${plural(places[0].sessions, 'session')}`) : null,
          bestPlace ? tile('Best place to focus', bestPlace.name, `average ${bestPlace.focus.toFixed(1)} / 10`) : null,
          tile('Distractions this week', `${weekDistractions}`, 'tapped in focus mode'),
        ].filter(Boolean)
      : [el('p', { class: 'empty-note', text: 'When a timer finishes you\'ll be asked what you studied, how focused you were and where you studied. Your answers show up here.' })])
  );
  $('#subject-table').replaceChildren(...table(['What you studied', 'Sessions', 'Work time', 'Avg focus'], subjectTreeRows()));
  $('#place-table').replaceChildren(...table(
    ['Place', 'Sessions', 'Work time', 'Avg focus'],
    places.map((p) => [p.name, `${p.sessions}`, fmtHM(p.work), fmtFocus(p.focus)])
  ));
  $('#session-table').replaceChildren(...table(
    ['Finished', 'Timer', 'Subject', 'Work', 'Focus', 'Place', ''],
    [...sessions].sort((a, b) => b.end - a.end).slice(0, 200).map((x) => [
      `${fmtDay(dayKey(x.end))}, ${fmtTimeOfDay(x.end)}`,
      x.timerName,
      subjectEnd(x),
      fmtHM(x.workMs),
      x.focus ? focusPill(x.focus) : '—',
      x.place || '—',
      sessionEditBtn(x),
    ])
  ));
}

// ---------------------------------------------------------------------------
// Period drill-down: click a day, week or month bar for its full breakdown.

const periodDialog = $('#period-dialog');
let openPeriod_ = null;

function periodDays(kind, key) {
  if (kind === 'day') return [key];
  if (kind === 'week') return Array.from({ length: 7 }, (_, i) => addDays(key, i));
  const days = [];
  for (let k = `${key}-01`; monthKey(k) === key; k = addDays(k, 1)) days.push(k);
  return days;
}

function shiftPeriod(kind, key, n) {
  if (kind === 'day') return addDays(key, n);
  if (kind === 'week') return addDays(key, 7 * n);
  const [y, m] = key.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function openPeriod(kind, key) {
  openPeriod_ = { kind, key };
  hideTip();
  renderPeriod();
  if (!periodDialog.open) periodDialog.showModal();
  periodDialog.querySelector('.period-head')?.scrollIntoView({ block: 'nearest' });
}

function renderPeriod() {
  if (!openPeriod_) return;
  const { kind, key } = openPeriod_;
  const today = dayKey(Date.now());
  const days = periodDays(kind, key);
  const sofar = days.filter((k) => k <= today);
  const daySet = new Set(days);
  const work = days.reduce((a, k) => a + dayWork(k), 0);
  const studied = sofar.filter((k) => dayWork(k) > 0);
  const sessions = state.sessions.filter((x) => daySet.has(dayKey(x.end))).sort((a, b) => b.end - a.end);
  const subjects = placeStats('subject', sessions).sort((a, b) => b.work - a.work);
  const places = placeStats('place', sessions).sort((a, b) => b.work - a.work);
  const distractions = days.reduce((a, k) => a + (state.distractions[k] || 0), 0);
  const committed = sofar.filter((k) => state.commitments[k]);
  const met = committed.filter((k) => commitmentResult(k, today) === 'met');

  $('#period-title').textContent = kind === 'day' ? fmtDayLong(key) : kind === 'week' ? `Week of ${fmtWeek(key)}` : fmtMonth(key);
  $('#period-sub').textContent = kind === 'day'
    ? (key === today ? 'Today' : key > today ? 'Upcoming' : '')
    : `${plural(studied.length, 'day')} studied of ${sofar.length}${sofar.length < days.length ? ' so far' : ''}`;
  $('#period-next').disabled = shiftPeriod(kind, key, 1) > (kind === 'month' ? monthKey(today) : kind === 'week' ? weekKey(today) : today);

  const tiles = [tile('Locked in', fmtHM(work), kind === 'day' ? null : `${fmtHM(studied.length ? work / studied.length : 0)} per study day`)];
  if (kind === 'day') {
    const d = state.log[key];
    tiles.push(tile('Started', d?.firstStart ? fmtTimeOfDay(d.firstStart) : '—', d?.firstStart && startCarriedOver(key) ? 'carried over from the night before' : null));
    tiles.push(tile('Ended', d?.lastEnd ? fmtTimeOfDay(d.lastEnd) : '—', d?.lastEnd && endCarriedOver(key) ? 'carried on past midnight' : null));
    const c = state.commitments[key];
    tiles.push(tile('Commitment', c ? fmtHM(c) : 'Not set', c ? { met: '✓ Met', missed: '✗ Missed', pending: 'In progress' }[commitmentResult(key, today)] : null));
  } else {
    const best = studied.reduce((b, k) => (dayWork(k) > dayWork(b || k) || !b ? k : b), null);
    if (best) tiles.push(tile('Best day', fmtHM(dayWork(best)), fmtDay(best)));
    tiles.push(tile('Commitments met', committed.length ? `${met.length} of ${committed.length}` : '—', committed.length ? `${Math.round((met.length / committed.length) * 100)}% of days with a commitment` : 'no commitments set'));
  }
  tiles.push(tile('Sessions', `${sessions.length}`, sessions.length ? `${fmtHM(sessions.reduce((a, x) => a + x.workMs, 0))} in finished sessions` : null));
  tiles.push(tile('Average focus', fmtFocus(avgFocus(sessions)), sessions.length ? `${sessions.filter((x) => x.focus).length} rated` : null));
  if (subjects[0]) tiles.push(tile('Top subject', subjects[0].name, fmtHM(subjects[0].work)));
  if (places[0]) tiles.push(tile('Top study place', places[0].name, fmtHM(places[0].work)));
  tiles.push(tile('Distractions', `${distractions}`, 'tapped in focus mode'));

  const blocks = [el('div', { class: 'tiles' }, tiles)];
  if (kind !== 'day') {
    blocks.push(el('div', {},
      el('h4', { text: 'Each day' }),
      ...barChart(days.map((k) => {
        const c = state.commitments[k];
        const lines = [fmtDayLong(k), `Locked in: ${fmtHM(dayWork(k))}`];
        if (c) lines.push(`Commitment: ${fmtHM(c)} — ${{ met: 'met', missed: 'missed', pending: 'in progress' }[commitmentResult(k, today)]}`);
        return {
          label: kind === 'week' ? fmtDay(k, { weekday: 'short' }) : fmtDay(k, { day: 'numeric' }),
          value: dayWork(k), marker: c, current: k === today,
          tip: lines.join('\n') + (k <= today ? '\nClick for details' : ''),
          period: k <= today ? { kind: 'day', key: k } : null,
        };
      }), { markerLabel: 'Commitment' })
    ));
    if (committed.length) {
      blocks.push(el('div', {},
        el('h4', { text: 'Commitments' }),
        el('div', { class: 'table-wrap' }, el('table', {}, ...table(['Day', 'Committed', 'Locked in', 'Result'],
          committed.slice().reverse().map((k) => [fmtDay(k), fmtHM(state.commitments[k]), fmtHM(dayWork(k)), resultCell(commitmentResult(k, today))]))))
      ));
    }
  }
  const statTable = (title, head, rows) => rows.length
    ? el('div', {}, el('h4', { text: title }), el('div', { class: 'table-wrap' }, el('table', {}, ...table(head, rows))))
    : null;
  blocks.push(statTable('What you studied', ['Category', 'Sessions', 'Work time', 'Avg focus'], subjectTreeRows(sessions)));
  blocks.push(statTable('Study places', ['Place', 'Sessions', 'Work time', 'Avg focus'], places.map((p) => [p.name, `${p.sessions}`, fmtHM(p.work), fmtFocus(p.focus)])));
  blocks.push(statTable('Sessions', ['Finished', 'Timer', 'Subject', 'Work', 'Focus', 'Place', ''], sessions.map((x) => [
    kind === 'day' ? fmtTimeOfDay(x.end) : `${fmtDay(dayKey(x.end))}, ${fmtTimeOfDay(x.end)}`,
    x.timerName, subjectEnd(x), fmtHM(x.workMs), x.focus ? focusPill(x.focus) : '—', x.place || '—', sessionEditBtn(x),
  ])));
  if (!work && !sessions.length) blocks.push(el('p', { class: 'empty-note', text: 'No study time logged in this period.' }));
  $('#period-body').replaceChildren(...blocks.filter(Boolean));
}

$('#period-prev').addEventListener('click', () => openPeriod(openPeriod_.kind, shiftPeriod(openPeriod_.kind, openPeriod_.key, -1)));
$('#period-next').addEventListener('click', () => openPeriod(openPeriod_.kind, shiftPeriod(openPeriod_.kind, openPeriod_.key, 1)));
$('#period-close').addEventListener('click', () => periodDialog.close());
periodDialog.addEventListener('close', () => { openPeriod_ = null; hideTip(); document.body.append(chartTip); });
periodDialog.addEventListener('click', (e) => { if (e.target === periodDialog) periodDialog.close(); }); // backdrop

function periodFromEvent(e) {
  const col = e.target.closest?.('[data-period]');
  if (!col) return null;
  const [kind, key] = col.dataset.period.split(':');
  return { kind, key };
}
document.addEventListener('click', (e) => { const p = periodFromEvent(e); if (p) openPeriod(p.kind, p.key); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const p = periodFromEvent(e);
  if (p) { e.preventDefault(); e.stopPropagation(); openPeriod(p.kind, p.key); }
}, true);

function resultCell(r) {
  if (!r) return '—';
  return el('span', { class: `met-${r === 'met' ? 'yes' : r === 'missed' ? 'no' : 'pending'}`, text: { met: '✓ Met', missed: '✗ Missed', pending: '… In progress' }[r] });
}

/** The "Today" block updates every tick. */
function updateToday(now = Date.now()) {
  const today = dayKey(now);
  const d = state.log[today];
  const work = dayWork(today);
  const working = anyWorking(now);
  const c = state.commitments[today];
  const tilesEl = $('#today-tiles');
  const values = [
    ['Locked in today', fmtClock(work, { alwaysHours: true })],
    ['Started', d?.firstStart ? fmtTimeOfDay(d.firstStart) : '—'],
    ['Ended', working ? 'Still going' : d?.lastEnd ? fmtTimeOfDay(d.lastEnd) : '—'],
    ['Commitment', c ? fmtHM(c) : 'Not set'],
    ['Distractions', `${state.distractions[today] || 0}`],
  ];
  if (tilesEl.children.length !== values.length) tilesEl.replaceChildren(...values.map(([l, v]) => tile(l, v)));
  values.forEach(([, v], i) => { tilesEl.children[i].querySelector('.tile-value').textContent = v; });

  const bar = $('#commit-bar');
  const key = `${today}|${c || 0}|${work >= (c || Infinity)}`;
  if (bar.dataset.key !== key) {
    bar.dataset.key = key;
    bar.replaceChildren(
      c ? el('div', { class: 'progress' }, el('span', { 'data-commit-progress': '' })) : null,
      el('div', { class: 'commit-row' },
        el('span', { 'data-commit-text': '' }),
        el('button', { class: 'btn', text: c ? 'Change commitment' : 'Set today\'s commitment', onclick: () => openCommitDialog() })
      )
    );
  }
  bar.classList.toggle('met', !!c && work >= c);
  const prog = $('[data-commit-progress]', bar);
  if (prog) prog.style.width = `${Math.min(100, (work / c) * 100)}%`;
  updateRing(work, c);
  $('[data-commit-text]', bar).textContent = !c
    ? 'No commitment for today yet.'
    : work >= c
      ? `Commitment met! ${fmtHM(work)} of ${fmtHM(c)}.`
      : `${fmtHM(c - work)} to go (${Math.floor((work / c) * 100)}% of ${fmtHM(c)}).`;
}

/** Ring around the big clock: fills toward today's commitment. */
let ringKey = '';
function updateRing(work, c) {
  const wrap = $('.ring-wrap');
  const pctDone = c ? Math.min(100, (work / c) * 100) : 0;
  $('#ring-fill').style.strokeDasharray = `${pctDone} 100`;
  wrap.classList.toggle('met', !!c && work >= c);
  wrap.classList.toggle('none', !c);
  const left = c - work;
  const state_ = !c ? 'none' : work >= c ? 'met' : left <= 30 * 60000 ? 'close' : 'open';
  const note = $('#ring-note');
  const text = state_ === 'met' ? `Commitment met! 🎉 ${fmtHM(work)} today`
    : state_ === 'close' ? `Only ${fmtHM(Math.max(60000, left))} to go — almost there!`
    : state_ === 'open' ? `${fmtHM(left)} to go · ${Math.floor(pctDone)}% of ${fmtHM(c)}`
    : '';
  const key = state_ + text;
  if (key === ringKey) return;
  ringKey = key;
  note.className = `ring-note ${state_}`;
  if (state_ === 'none') {
    note.replaceChildren(el('button', { type: 'button', text: "Set today's commitment", onclick: () => openCommitDialog() }));
  } else {
    note.textContent = text;
  }
}

$('#clear-history').addEventListener('click', () => {
  if (!confirm('Clear all dashboard history (daily, weekly and monthly lock-in time, commitments, subjects, focus ratings and places)? Your timers and stopwatches are not affected. This can\'t be undone.')) return;
  state.timers.forEach((t) => settle(t));
  state.log = {};
  state.commitments = {};
  state.sessions = [];
  state.distractions = {};
  state.historyClearedAt = Date.now();
  commit();
});

// ---------------------------------------------------------------------------
// Daily commitment

const commitDialog = $('#commit-dialog');
const commitForm = $('#commit-form');
let commitDay = '';

function openCommitDialog() {
  commitDay = dayKey(Date.now());
  const c = state.commitments[commitDay] || 2 * 3_600_000;
  commitForm.elements.ch.value = Math.floor(c / 3_600_000);
  commitForm.elements.cm.value = Math.round((c % 3_600_000) / 60000);
  $('#commit-date').textContent = keyToDate(commitDay).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  $('#commit-clear').hidden = !state.commitments[commitDay];
  if (!commitDialog.open) commitDialog.showModal();
}

$('#commit-presets').append(
  ...[1, 2, 3, 4, 5, 6, 8].map((h) =>
    el('button', { type: 'button', class: 'btn', text: `${h}h`, onclick: () => { commitForm.elements.ch.value = h; commitForm.elements.cm.value = 0; } })
  )
);

commitForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const h = Math.min(23, Math.max(0, Math.floor(Number(commitForm.elements.ch.value) || 0)));
  const m = Math.min(59, Math.max(0, Math.floor(Number(commitForm.elements.cm.value) || 0)));
  const ms = (h * 60 + m) * 60000;
  if (ms <= 0) {
    commitForm.elements.cm.setCustomValidity('Enter at least 1 minute');
    commitForm.elements.cm.reportValidity();
    commitForm.elements.cm.setCustomValidity('');
    return;
  }
  state.commitments[commitDay] = ms;
  commitDialog.close();
  commit();
});

$('#commit-clear').addEventListener('click', () => {
  delete state.commitments[commitDay];
  commitDialog.close();
  commit();
});

/** Ask for today's commitment the first time the app is opened each day. */
function maybePromptCommitment(now = Date.now()) {
  const today = dayKey(now);
  if (state.promptedDay === today) return;
  state.promptedDay = today;
  saveState();
  if (!state.commitments[today] && !document.querySelector('dialog[open]')) openCommitDialog();
}

// ---------------------------------------------------------------------------
// Clock

let lastClockSecond = -1;
function updateClock(now = Date.now()) {
  const sec = Math.floor(now / 1000);
  if (sec === lastClockSecond) return;
  lastClockSecond = sec;
  const d = new Date(now);
  // Hours:minutes big, seconds and AM/PM smaller.
  const parts = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }).formatToParts(d);
  let main = '', secs = '', ampm = '';
  let seenMinute = false;
  for (const p of parts) {
    if (p.type === 'dayPeriod') ampm += p.value;
    else if (p.type === 'second') secs = p.value;
    else if (p.type === 'minute') { main += p.value; seenMinute = true; }
    else if (!seenMinute) main += p.value;
  }
  $('#clock-time').replaceChildren(
    main.trim(),
    el('span', { class: 'sec', text: `:${secs}` }),
    ampm ? el('span', { class: 'ampm', text: ampm.trim() }) : ''
  );
  $('#clock-time').dateTime = d.toISOString();
  $('#clock-date').textContent = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

// ---------------------------------------------------------------------------
// Actions

function act(t, fn) {
  lastTimerId = t.id;
  fn(t);
  if (t.status === 'running') {
    lastSegment.set(t.id, phaseAt(t, timerElapsed(t)).segment);
    preloadRingtone(t.ringtone);
    ensureAudio().then(() => { bookAlarms(t); updateKeepAlive(); });
  } else {
    bookAlarms(t); // cancels anything booked
  }
  commit();
}

// What counts as an edit to a timer or stopwatch, for "newest edit wins" syncing.
const timerSig = (t) => JSON.stringify([t.name, t.workMs, t.restMs, t.reps, t.stopwatchIds, t.restStopwatchIds, t.ringtone, t.status, t.elapsedMs, t.runStartedAt, t.customPresets]);
const swSig = (w) => JSON.stringify([w.name, w.resetAt]);
const lastSig = new Map();
function stampEdits() {
  const now = Date.now();
  for (const t of state.timers) {
    const sig = timerSig(t);
    if (lastSig.has(t.id) && lastSig.get(t.id) !== sig) t.updatedAt = now;
    lastSig.set(t.id, sig);
  }
  for (const w of state.stopwatches) {
    const sig = swSig(w);
    if (lastSig.has('sw:' + w.id) && lastSig.get('sw:' + w.id) !== sig) w.updatedAt = now;
    lastSig.set('sw:' + w.id, sig);
  }
}

function commit() {
  state.modifiedAt = Date.now();
  // Keep Extra study linked to every stopwatch, however they were created.
  const extra = state.timers.find(isExtra);
  if (extra && extra.stopwatchIds.length !== state.stopwatches.length) {
    settle(extra);
    extra.stopwatchIds = state.stopwatches.map((w) => w.id);
  }
  stampEdits();
  saveState();
  render();
  updateKeepAlive();
}

function deleteTimer(t) {
  if (!confirm(`Delete timer "${t.name}"? Time it already added to stopwatches is kept.`)) return;
  settle(t);
  cancelBooked(t.id);
  state.timers = state.timers.filter((x) => x !== t);
  state.deleted[t.id] = Date.now();
  commit();
}

function resetStopwatch(w) {
  if (!confirm(`Reset "${w.name}" to 0:00:00? This can't be undone.`)) return;
  // Bank any running time first so it isn't credited after the reset.
  state.timers.forEach((t) => settle(t));
  w.totalMs = 0;
  w.resetAt = Date.now();
  commit();
}

function deleteStopwatch(w) {
  if (!confirm(`Delete stopwatch "${w.name}" and its total of ${fmtClock(w.totalMs, { alwaysHours: true })}?`)) return;
  for (const t of state.timers) {
    settle(t);
    t.stopwatchIds = t.stopwatchIds.filter((id) => id !== w.id);
    t.restStopwatchIds = t.restStopwatchIds.filter((id) => id !== w.id);
  }
  state.stopwatches = state.stopwatches.filter((x) => x !== w);
  state.deleted[w.id] = Date.now();
  commit();
}

function createStopwatch(name) {
  const w = { id: uid(), name: name.trim() || 'Stopwatch', totalMs: 0, createdAt: Date.now() };
  state.stopwatches.push(w);
  // Extra study adds to every stopwatch, new ones included (from now on).
  const extra = state.timers.find(isExtra);
  if (extra) { settle(extra); extra.stopwatchIds.push(w.id); }
  return w;
}

// ---------------------------------------------------------------------------
// Timer dialog

const timerDialog = $('#timer-dialog');
const timerForm = $('#timer-form');
let editingTimer = null;
let pendingNewStopwatches = []; // created via "Add" in the dialog, saved only on Save

const LINK_BOXES = ['work-links', 'rest-links'];

function renderLinkBox(boxId, checkedIds) {
  const all = [...state.stopwatches, ...pendingNewStopwatches];
  $(`#${boxId}`).replaceChildren(
    ...(all.length
      ? all.map((w) =>
          el('label', {},
            el('input', { type: 'checkbox', value: w.id, checked: checkedIds.has(w.id) }),
            el('span', { text: w.name }),
            el('span', { class: 'total', text: fmtClock(w.totalMs, { alwaysHours: true }) })
          )
        )
      : [el('p', { class: 'none', text: 'No stopwatches yet — add one below.' })])
  );
}

function checkedValues(box) {
  return new Set([...box.querySelectorAll('input[type=checkbox]:checked')].map((i) => i.value));
}

function readHms(prefix) {
  const clamp = (v, max) => Math.min(max, Math.max(0, Math.floor(Number(v) || 0)));
  const f = timerForm.elements;
  return (clamp(f[prefix + 'h'].value, 99) * 3600 + clamp(f[prefix + 'm'].value, 59) * 60 + clamp(f[prefix + 's'].value, 59)) * 1000;
}

function writeHms(prefix, ms) {
  const total = Math.round(ms / 1000);
  const f = timerForm.elements;
  f[prefix + 'h'].value = Math.floor(total / 3600);
  f[prefix + 'm'].value = Math.floor((total % 3600) / 60);
  f[prefix + 's'].value = total % 60;
}

const readReps = () => Math.min(99, Math.max(1, Math.floor(Number(timerForm.elements.reps.value) || 1)));

function updateTimerSummary() {
  const draft = { workMs: Math.max(1000, readHms('w')), restMs: readHms('r'), reps: readReps() };
  $('#timer-summary').textContent = describeTimer(draft);
  // Rest links only matter when there is rest between rounds.
  $('#rest-links-field').hidden = !(draft.restMs > 0 && draft.reps > 1);
}

function openTimerDialog(t = null) {
  editingTimer = t;
  pendingNewStopwatches = [];
  $('#timer-dialog-title').textContent = isExtra(t) ? 'Extra study ringtone' : t?.builtin ? 'Custom Pomodoro' : t ? 'Edit timer' : 'New timer';
  timerForm.classList.toggle('extra-mode', isExtra(t));
  timerForm.elements.label.value = t ? t.name : '';
  timerForm.elements.label.disabled = !!t?.builtin; // the built-in keeps its name
  writeHms('w', t ? t.workMs : 20 * 60_000);
  writeHms('r', t ? t.restMs : 0);
  timerForm.elements.reps.value = t ? t.reps : 1;
  $('#duration-hint').hidden = !t || t.status === 'idle';
  for (const input of document.querySelectorAll('[data-quick-add]')) input.value = '';
  // A new timer links its work time to the only stopwatch, if there is just one.
  const initialWork = t ? new Set(t.stopwatchIds) : new Set(state.stopwatches.length === 1 ? [state.stopwatches[0].id] : []);
  renderLinkBox('work-links', initialWork);
  renderLinkBox('rest-links', new Set(t ? t.restStopwatchIds : []));
  renderRingtoneSelect(t ? t.ringtone : DEFAULT_RINGTONE);
  updateTimerSummary();
  timerDialog.showModal();
  if (!t) timerForm.elements.label.focus();
}

timerForm.addEventListener('input', (e) => {
  if (e.target.type === 'number') updateTimerSummary();
});

$('#presets').append(
  ...PRESET_MINUTES.map((min) =>
    el('button', {
      type: 'button',
      class: 'btn',
      text: min >= 60 ? `${min / 60}h` : `${min}m`,
      onclick: () => {
        writeHms('w', min * 60_000);
        updateTimerSummary();
      },
    })
  )
);

for (const btn of document.querySelectorAll('[data-quick-add-btn]')) {
  const boxId = btn.dataset.quickAddBtn;
  const input = $(`[data-quick-add="${boxId}"]`);
  btn.addEventListener('click', () => {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    const checked = Object.fromEntries(LINK_BOXES.map((id) => [id, checkedValues($(`#${id}`))]));
    const w = { id: uid(), name, totalMs: 0, createdAt: Date.now() };
    pendingNewStopwatches.push(w);
    checked[boxId].add(w.id);
    LINK_BOXES.forEach((id) => renderLinkBox(id, checked[id]));
    input.value = '';
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); btn.click(); }
  });
}

timerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (isExtra(editingTimer)) {
    editingTimer.ringtone = timerForm.elements.ringtone.value || DEFAULT_RINGTONE;
    timerDialog.close();
    commit();
    return;
  }
  const workMs = readHms('w');
  if (workMs < 1000) {
    const s = timerForm.elements.ws;
    s.setCustomValidity('Work time must be at least 1 second');
    s.reportValidity();
    s.setCustomValidity('');
    return;
  }
  const reps = readReps();
  const restMs = reps > 1 ? readHms('r') : 0;
  const name = editingTimer?.builtin ? editingTimer.name : timerForm.elements.label.value.trim() || 'Timer';
  const workLinks = checkedValues($('#work-links'));
  const restLinks = restMs > 0 ? checkedValues($('#rest-links')) : new Set();

  // Only keep stopwatches made in the dialog if something links to them.
  for (const w of pendingNewStopwatches) {
    if (workLinks.has(w.id) || restLinks.has(w.id)) state.stopwatches.push(w);
  }
  pendingNewStopwatches = [];
  const valid = (set) => [...set].filter((id) => findStopwatch(id));
  const ringtone = timerForm.elements.ringtone.value || DEFAULT_RINGTONE;

  if (editingTimer) {
    const t = editingTimer;
    settle(t); // credit time so far under the old links
    t.name = name;
    t.stopwatchIds = valid(workLinks);
    t.restStopwatchIds = valid(restLinks);
    t.ringtone = ringtone;
    if (workMs !== t.workMs || restMs !== t.restMs || reps !== t.reps) {
      t.workMs = workMs;
      t.restMs = restMs;
      t.reps = reps;
      resetRun(t);
    }
    // A custom Pomodoro length becomes a one-click preset right away.
    if (savePomoPreset(t)) toast(`${pomoLabel(pomoSetting(t))} saved as a Pomodoro preset`, { ms: 3000 });
    bookAlarms(t); // length or ringtone may have changed
  } else {
    state.timers.push({
      id: uid(), name, workMs, restMs, reps,
      stopwatchIds: valid(workLinks), restStopwatchIds: valid(restLinks), ringtone,
      status: 'idle', elapsedMs: 0, runStartedAt: null, creditedWorkMs: 0, creditedRestMs: 0,
      createdAt: Date.now(),
    });
  }
  stopPreview();
  timerDialog.close();
  commit();
});

// ---------------------------------------------------------------------------
// Stopwatch dialog

const stopwatchDialog = $('#stopwatch-dialog');
const stopwatchForm = $('#stopwatch-form');
let editingStopwatch = null;

function openStopwatchDialog(w = null) {
  editingStopwatch = w;
  $('#stopwatch-dialog-title').textContent = w ? 'Edit stopwatch' : 'New stopwatch';
  stopwatchForm.elements.label.value = w ? w.name : '';
  const box = $('#stopwatch-links');
  const hasRest = (t) => t.restMs > 0 && t.reps > 1;
  box.replaceChildren(
    ...(state.timers.length
      ? state.timers.filter((t) => !isExtra(t)).map((t) =>
          el('div', { class: 'row' },
            el('span', { text: t.name }),
            el('div', { class: 'pair' },
              el('label', {},
                el('input', { type: 'checkbox', 'data-kind': 'work', value: t.id, checked: !!w && t.stopwatchIds.includes(w.id) }),
                'Work'
              ),
              hasRest(t)
                ? el('label', {},
                    el('input', { type: 'checkbox', 'data-kind': 'rest', value: t.id, checked: !!w && t.restStopwatchIds.includes(w.id) }),
                    'Rest'
                  )
                : null
            )
          )
        )
      : [el('p', { class: 'none', text: 'No timers yet. You can link this stopwatch when you create a timer.' })])
  );
  stopwatchDialog.showModal();
  stopwatchForm.elements.label.focus();
}

stopwatchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = stopwatchForm.elements.label.value.trim() || 'Stopwatch';
  const w = editingStopwatch || createStopwatch(name);
  w.name = name;
  const box = $('#stopwatch-links');
  const wanted = (kind) =>
    new Set([...box.querySelectorAll(`input[data-kind="${kind}"]:checked`)].map((i) => i.value));
  const shown = (kind) => new Set([...box.querySelectorAll(`input[data-kind="${kind}"]`)].map((i) => i.value));
  const fields = { work: 'stopwatchIds', rest: 'restStopwatchIds' };
  for (const kind of ['work', 'rest']) {
    const want = wanted(kind);
    const visible = shown(kind);
    for (const t of state.timers) {
      if (!visible.has(t.id)) continue;
      const key = fields[kind];
      const has = t[key].includes(w.id);
      if (has === want.has(t.id)) continue;
      settle(t); // credit time up to now under the old links
      t[key] = has ? t[key].filter((id) => id !== w.id) : [...t[key], w.id];
    }
  }
  stopwatchDialog.close();
  commit();
});

$('#add-timer').addEventListener('click', () => openTimerDialog());
$('#add-stopwatch').addEventListener('click', () => openStopwatchDialog());

// ---------------------------------------------------------------------------
// Tabs (mobile)

function selectTab(name) {
  for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
  try { localStorage.setItem(STORAGE_KEY + ':tab', name); } catch {}
}
for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => selectTab(tab.dataset.tab));
try { selectTab(localStorage.getItem(STORAGE_KEY + ':tab') || 'timers'); } catch { selectTab('timers'); }

// ---------------------------------------------------------------------------
// Sound library: uploaded ringtones live in IndexedDB (too big for localStorage)

const soundDb = (() => {
  let dbPromise = null;
  const open = () =>
    (dbPromise ||= new Promise((resolve, reject) => {
      const req = indexedDB.open('linked-clock', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('sounds', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sounds', mode);
      const req = fn(tx.objectStore('sounds'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    });
  };
  return {
    all: () => run('readonly', (s) => s.getAll()),
    put: (sound) => run('readwrite', (s) => s.put(sound)),
    remove: (id) => run('readwrite', (s) => s.delete(id)),
  };
})();

const BUILTIN_RINGTONES = [
  { id: 'builtin:beeps', name: 'Beeps' },
  { id: 'builtin:chime', name: 'Chime' },
  { id: 'builtin:digital', name: 'Digital alarm' },
  { id: 'builtin:bell', name: 'Bell' },
  { id: 'builtin:none', name: 'Silent (vibrate only)' },
];

let customSounds = []; // [{ id, name, blob }]

async function refreshSounds() {
  try {
    customSounds = (await soundDb.all()).sort((a, b) => a.createdAt - b.createdAt);
  } catch (err) {
    console.warn('Sound library unavailable', err);
    customSounds = [];
  }
}

function ringtoneName(id) {
  return (
    BUILTIN_RINGTONES.find((r) => r.id === id)?.name ||
    customSounds.find((s) => `custom:${s.id}` === id)?.name ||
    'Beeps'
  );
}

function renderRingtoneSelect(selected) {
  const select = $('#ringtone-select');
  const known = [...BUILTIN_RINGTONES.map((r) => r.id), ...customSounds.map((s) => `custom:${s.id}`)];
  const value = known.includes(selected) ? selected : DEFAULT_RINGTONE;
  select.replaceChildren(
    el('optgroup', { label: 'Built-in' }, BUILTIN_RINGTONES.map((r) => el('option', { value: r.id, text: r.name }))),
    customSounds.length
      ? el('optgroup', { label: 'Your sounds' }, customSounds.map((s) => el('option', { value: `custom:${s.id}`, text: s.name })))
      : null
  );
  select.value = value;
}

async function addSoundFile(file) {
  if (!file) return null;
  if (!file.type.startsWith('audio/') && !/\.(mp3|m4a|aac|wav|ogg|oga|flac|webm|opus)$/i.test(file.name)) {
    toast("That file doesn't look like audio");
    return null;
  }
  if (file.size > MAX_SOUND_BYTES) {
    toast(`That file is too big (max ${MAX_SOUND_BYTES / 1024 / 1024} MB)`);
    return null;
  }
  // Make sure the browser can actually play it before saving.
  try {
    ensureAudio();
    await audioCtx.decodeAudioData(await file.arrayBuffer());
  } catch {
    toast("This browser can't play that sound file");
    return null;
  }
  const sound = { id: uid(), name: file.name.replace(/\.[^.]+$/, '').slice(0, 60) || 'Sound', blob: file, createdAt: Date.now() };
  try {
    await soundDb.put(sound);
  } catch {
    toast("Couldn't save the sound on this device");
    return null;
  }
  await refreshSounds();
  toast(`Added "${sound.name}"`);
  return sound;
}

$('#ringtone-upload').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  const sound = await addSoundFile(file);
  if (sound) renderRingtoneSelect(`custom:${sound.id}`);
});

$('#ringtone-preview').addEventListener('click', () => {
  ensureAudio();
  if (previewSource) stopPreview();
  else playRingtone($('#ringtone-select').value, { preview: true });
});

$('#ringtone-select').addEventListener('change', stopPreview);

const soundsDialog = $('#sounds-dialog');

function renderSoundList() {
  $('#sound-list').replaceChildren(
    ...(customSounds.length
      ? customSounds.map((s) => {
          const users = state.timers.filter((t) => t.ringtone === `custom:${s.id}`).length;
          return el('div', { class: 'row' },
            el('span', { text: s.name }),
            users ? el('span', { class: 'total', text: `${users} timer${users === 1 ? '' : 's'}` }) : null,
            el('div', { class: 'row-actions' },
              el('button', { type: 'button', class: 'btn', text: '▶', 'aria-label': `Play ${s.name}`, onclick: () => { ensureAudio(); playRingtone(`custom:${s.id}`, { preview: true }); } }),
              el('button', { type: 'button', class: 'btn danger', text: 'Delete', onclick: () => deleteSound(s) })
            )
          );
        })
      : [el('p', { class: 'none', text: 'No uploaded sounds yet.' })])
  );
}

async function deleteSound(s) {
  const id = `custom:${s.id}`;
  const users = state.timers.filter((t) => t.ringtone === id);
  const note = users.length ? ` ${users.length} timer${users.length === 1 ? '' : 's'} using it will switch to Beeps.` : '';
  if (!confirm(`Delete "${s.name}"?${note}`)) return;
  stopPreview();
  await soundDb.remove(s.id).catch(() => {});
  users.forEach((t) => { t.ringtone = DEFAULT_RINGTONE; bookAlarms(t); });
  decodedSounds.delete(id);
  await refreshSounds();
  commit();
  renderSoundList();
}

$('#sounds-btn').addEventListener('click', async () => {
  await refreshSounds();
  renderSoundList();
  soundsDialog.showModal();
});

$('#sound-upload').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (await addSoundFile(file)) renderSoundList();
});

for (const d of [timerDialog, stopwatchDialog, soundsDialog, commitDialog]) {
  d.querySelector('[data-close]').addEventListener('click', () => d.close());
  d.addEventListener('close', stopPreview);
}

// ---------------------------------------------------------------------------
// Audio: built-in tones are synthesized, uploads are decoded into buffers

let audioCtx = null;
const decodedSounds = new Map(); // ringtone id -> AudioBuffer
let previewSource = null;
const activeAlarms = new Set();

function ensureAudio() {
  // Browsers only allow audio after a user gesture, so unlock it on Start.
  let ready = Promise.resolve();
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') ready = audioCtx.resume().catch(() => {});
  } catch {}
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
  return ready;
}

function tone(freq, start, dur, { type = 'sine', vol = 0.35, out } = {}) {
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(vol, start + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  osc.connect(gain).connect(out);
  osc.start(start);
  osc.stop(start + dur + 0.05);
}

const BUILTIN_PATTERNS = {
  beeps: (t0, out) => { for (let i = 0; i < 6; i++) tone(i % 2 ? 660 : 880, t0 + i * 0.35, 0.28, { out }); return 2.2; },
  chime: (t0, out) => { [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, t0 + i * 0.22, 1.6, { vol: 0.25, out })); return 2.4; },
  digital: (t0, out) => {
    for (let r = 0; r < 4; r++) for (let i = 0; i < 4; i++) tone(2000, t0 + r * 0.8 + i * 0.1, 0.06, { type: 'square', vol: 0.12, out });
    return 3.2;
  },
  bell: (t0, out) => {
    for (let r = 0; r < 3; r++) [1, 2.76, 5.4].forEach((m, i) => tone(440 * m, t0 + r * 1.2, 1.4 / (i + 1), { vol: 0.3 / (i + 1), out }));
    return 3.6;
  },
};

async function loadCustomBuffer(id) {
  if (decodedSounds.has(id)) return decodedSounds.get(id);
  const sound = customSounds.find((s) => `custom:${s.id}` === id);
  if (!sound || !audioCtx) return null;
  try {
    const buf = await audioCtx.decodeAudioData(await sound.blob.arrayBuffer());
    decodedSounds.set(id, buf);
    return buf;
  } catch {
    return null;
  }
}

/** Decode an uploaded ringtone ahead of time so it can play instantly later. */
function preloadRingtone(id) {
  if (id?.startsWith('custom:')) loadCustomBuffer(id);
}

/** Play a ringtone. Returns a stop() function. */
async function playRingtone(id, { preview = false } = {}) {
  if (!audioCtx) return () => {};
  const out = audioCtx.createGain();
  out.connect(audioCtx.destination);
  const stop = () => {
    try { out.gain.cancelScheduledValues(0); out.gain.setValueAtTime(0, audioCtx.currentTime); out.disconnect(); } catch {}
    activeAlarms.delete(stop);
    if (previewSource === stop) previewSource = null;
    updatePreviewButton();
  };
  let length = 0;
  if (id?.startsWith('custom:')) {
    const buf = await loadCustomBuffer(id);
    if (buf) {
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(out);
      src.start();
      length = buf.duration;
    } else {
      length = BUILTIN_PATTERNS.beeps(audioCtx.currentTime, out);
    }
  } else {
    const pattern = BUILTIN_PATTERNS[(id || DEFAULT_RINGTONE).replace('builtin:', '')];
    if (pattern) length = pattern(audioCtx.currentTime, out);
  }
  if (preview) {
    previewSource?.();
    previewSource = stop;
  } else {
    activeAlarms.add(stop);
  }
  updatePreviewButton();
  setTimeout(() => (activeAlarms.has(stop) || previewSource === stop) && stop(), (length + 0.2) * 1000);
  return stop;
}

function stopPreview() {
  previewSource?.();
}

function updatePreviewButton() {
  $('#ringtone-preview').textContent = previewSource ? '■ Stop' : '▶ Play';
}

/** Short cue when switching between work and rest (now, or at audio time `t0`). */
function phaseCue(kind, t0 = audioCtx?.currentTime, out = audioCtx?.destination) {
  if (!audioCtx) return;
  if (kind === 'rest') { tone(880, t0, 0.18, { out }); tone(660, t0 + 0.22, 0.3, { out }); }
  else { tone(660, t0, 0.18, { out }); tone(880, t0 + 0.22, 0.18, { out }); tone(1100, t0 + 0.44, 0.3, { out }); }
}

const vibrateCue = (kind) => navigator.vibrate?.(kind === 'rest' ? [200, 100, 200] : [200, 100, 200, 100, 200]);

// Sounds booked ahead on the audio clock. Browsers slow down JavaScript in
// background tabs, but audio scheduled with Web Audio still plays on time.
// timer id -> { out, cues: Set<segment index>, finish: boolean }
const booked = new Map();

function cancelBooked(id) {
  const b = booked.get(id);
  if (!b) return;
  try { b.out.disconnect(); } catch {}
  booked.delete(id);
}

/** (Re)book a running timer's phase cues and final ringtone; cancels them otherwise. */
async function bookAlarms(t) {
  cancelBooked(t.id);
  if (isExtra(t) || t.status !== 'running' || !audioCtx || audioCtx.state !== 'running') return;
  const out = audioCtx.createGain();
  out.connect(audioCtx.destination);
  const entry = { out, cues: new Set(), finish: false };
  booked.set(t.id, entry);
  const e = timerElapsed(t);
  const nowAudio = audioCtx.currentTime;
  const at = (ms) => nowAudio + (ms - e) / 1000;
  const cycle = t.workMs + t.restMs;
  for (let r = 0; r < t.reps - 1; r++) {
    const workEnd = r * cycle + t.workMs;
    const restEnd = (r + 1) * cycle;
    if (t.restMs > 0 && workEnd > e) { phaseCue('rest', at(workEnd), out); entry.cues.add(r * 2 + 1); }
    if (restEnd > e) { phaseCue('work', at(restEnd), out); entry.cues.add(r * 2 + 2); }
  }
  const when = at(totalLength(t));
  if (t.ringtone?.startsWith('custom:')) {
    const buf = await loadCustomBuffer(t.ringtone);
    if (booked.get(t.id) !== entry) return; // re-booked or cancelled meanwhile
    if (buf) {
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(out);
      src.start(Math.max(audioCtx.currentTime, when));
    } else {
      BUILTIN_PATTERNS.beeps(when, out);
    }
  } else {
    BUILTIN_PATTERNS[(t.ringtone || DEFAULT_RINGTONE).replace('builtin:', '')]?.(when, out);
  }
  entry.finish = true;
}

// Background mode: browsers (Chrome's Energy Saver in particular) can slow a
// hidden tab's JavaScript down to once a minute after only ~10 seconds, but
// they leave tabs that are playing sound alone. While a timer runs, play a
// 30 Hz tone at -60 dB: far too quiet to hear, but enough to count as audio.
const KEEPALIVE_KEY = STORAGE_KEY + ':keepalive';
let keepAliveNodes = null;
const keepAliveWanted = () => { try { return localStorage.getItem(KEEPALIVE_KEY) !== 'off'; } catch { return true; } };

function updateKeepAlive() {
  const want = keepAliveWanted() && state.timers.some((t) => t.status === 'running') && audioCtx?.state === 'running';
  if (want && !keepAliveNodes) {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.frequency.value = 30;
    gain.gain.value = 0.001;
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    keepAliveNodes = { osc, gain };
  } else if (!want && keepAliveNodes) {
    try { keepAliveNodes.osc.stop(); keepAliveNodes.gain.disconnect(); } catch {}
    keepAliveNodes = null;
  }
}

const keepAliveToggle = $('#keepalive-toggle');
keepAliveToggle.checked = keepAliveWanted();
keepAliveToggle.addEventListener('change', () => {
  try { localStorage.setItem(KEEPALIVE_KEY, keepAliveToggle.checked ? 'on' : 'off'); } catch {}
  if (keepAliveToggle.checked) ensureAudio().then(updateKeepAlive);
  else updateKeepAlive();
});
$('#app-version').textContent = `Version ${APP_VERSION}`;

/** Re-sync bookings with the wall clock (e.g. after the tab was hidden). */
function bookAllAlarms() {
  state.timers.forEach((t) => bookAlarms(t));
}

// ---------------------------------------------------------------------------
// Alarm: sound, vibration, notification, toast

function toast(message, { ms = 8000, onClose } = {}) {
  const close = () => { node.remove(); onClose?.(); };
  const node = el('div', { class: 'toast', role: 'status' },
    el('span', { text: message }),
    el('button', { class: 'btn', text: onClose ? 'Stop' : 'OK', onclick: close })
  );
  $('#toasts').append(node);
  setTimeout(() => node.remove(), ms);
}

/** Take a too-short run's work time back off the day's total and its stopwatches. */
function uncreditShortRun(t, workMs) {
  if (!workMs) return;
  const k = dayKey(Date.now());
  const d = state.log[k];
  if (d) {
    d.workMs = Math.max(0, d.workMs - workMs);
    if (!d.workMs && !d.setAt) delete state.log[k];
  }
  for (const id of t.stopwatchIds) {
    const w = findStopwatch(id);
    if (w) w.totalMs = Math.max(0, w.totalMs - workMs);
  }
}

function announceFinished(t, { workMs = t.reps * t.workMs, restMs = (t.reps - 1) * t.restMs, early = false } = {}) {
  const names = (ids) => ids.map(findStopwatch).filter(Boolean).map((w) => w.name).join(', ');
  const work = names(t.stopwatchIds);
  const rest = names(t.restStopwatchIds);
  // Runs under a minute aren't logged: no session, no check-in, no time on the totals.
  const tooShort = workMs < MIN_SESSION_MS;
  if (tooShort) { uncreditShortRun(t, workMs); render(); }
  let msg = `"${t.name}" finished${early ? ' early' : ''}`;
  if (tooShort) msg += ' — under a minute, so it wasn\'t logged';
  else if (isExtra(t)) msg += ` — +${fmtDuration(workMs)} on the lock-in totals${work ? ` and ${work}` : ''}`;
  else if (work) msg += ` — +${fmtDuration(workMs)} on ${work}`;
  else msg += ` — +${fmtDuration(workMs)} locked in`;
  if (!tooShort && rest && t.restMs && restMs > 0) msg += `; +${fmtDuration(restMs)} rest on ${rest}`;
  // The ringtone was normally booked ahead on the audio clock; play it now only if not.
  const b = booked.get(t.id);
  let stop;
  if (b?.finish) {
    stop = () => cancelBooked(t.id);
    setTimeout(() => booked.get(t.id) === b && cancelBooked(t.id), 120_000);
  } else {
    cancelBooked(t.id);
    const stopPromise = playRingtone(t.ringtone);
    stop = () => stopPromise.then((s) => s());
  }
  navigator.vibrate?.([300, 150, 300, 150, 300]);
  toast(msg, { ms: 15000, onClose: stop });
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    try { new Notification('Timer finished', { body: msg, icon: 'icon.svg', tag: t.id }); } catch {}
  }
  document.querySelector(`[data-timer="${CSS.escape(t.id)}"]`)?.classList.add('ringing');
  ringHero();
  if (tooShort) { saveState(); return; }
  const session = { id: uid(), timerName: t.name, end: Date.now(), workMs, focus: null, focusScale: 10, place: '', subject: '' };
  state.sessions.push(session);
  saveState();
  queueReview(session);
}

function ringHero() {
  for (const node of [$('#hero'), $('#focus-mode')]) {
    node.classList.remove('ringing');
    void node.offsetWidth; // restart the animation
    node.classList.add('ringing');
  }
  clearTimeout(ringHero.timer);
  ringHero.timer = setTimeout(() => { $('#hero').classList.remove('ringing'); $('#focus-mode').classList.remove('ringing'); }, 10_000);
}

function flashTimerCard(t) {
  const card = document.querySelector(`[data-timer="${CSS.escape(t.id)}"]`);
  if (!card) return;
  card.classList.remove('phase-flash');
  void card.offsetWidth;
  card.classList.add('phase-flash');
}

// ---------------------------------------------------------------------------
// End-of-session check-in: focus rating and place

const reviewDialog = $('#review-dialog');
const reviewForm = $('#review-form');
const reviewQueue = [];
let reviewing = null;

function queueReview(session) {
  reviewQueue.push(session);
  showNextReview();
}

// Slider visuals: color, emoji and word follow the value.
const focusSlider = $('#focus-slider');
function paintFocus() {
  const v = Number(focusSlider.value);
  const [, emoji, word] = focusLevel(v);
  const meter = $('#focus-meter');
  meter.style.setProperty('--fc', focusColor(v));
  focusSlider.style.setProperty('--fill', `${((v - 1) / 9) * 100}%`);
  $('#focus-emoji').textContent = emoji;
  $('#focus-value').textContent = v;
  $('#focus-word').textContent = word;
  focusSlider.setAttribute('aria-valuetext', `${v} out of 10, ${word}`);
  meter.classList.remove('bump'); void meter.offsetWidth; meter.classList.add('bump');
  setTimeout(() => meter.classList.remove('bump'), 150);
}
focusSlider.addEventListener('input', paintFocus);

// ---- "What did you study?" picker: categories as folders, nested to any depth.
const pick = { path: [], editing: false, adding: null, renaming: null };

const listAt = (level) => (level === 0 ? state.categories : resolvePath(pick.path.slice(0, level))?.at(-1)?.subs || []);
function touchCats() { commit(); } // saves, syncs and refreshes the dashboard

function addNode(level, name) {
  const n = { id: uid(), name, updatedAt: Date.now(), subs: [] };
  listAt(level).push(n);
  pick.path = [...pick.path.slice(0, level), n.id];
  touchCats();
}
function renameItem(item, name) { item.name = name; item.updatedAt = Date.now(); touchCats(); }
function deleteNode(level, n) {
  const list = listAt(level);
  list.splice(list.indexOf(n), 1);
  const bury = (v) => { state.deleted[v.id] = Date.now(); v.subs.forEach(bury); };
  bury(n);
  if (pick.path[level] === n.id) pick.path = pick.path.slice(0, level);
  touchCats();
}
const countNested = (n) => n.subs.reduce((a, v) => a + 1 + countNested(v), 0);

/** The last few picks, for one-click reuse. */
function recentPicks() {
  const seen = new Set(), out = [];
  for (const x of [...state.sessions].sort((a, b) => b.end - a.end)) {
    const nodes = x.catPath && resolvePath(x.catPath);
    if (!nodes?.length || (reviewing && x.id === reviewing.id)) continue;
    const key = x.catPath.join('/');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: [...x.catPath], label: nodes.map((n) => n.name).join(' › ') });
    if (out.length === 3) break;
  }
  return out;
}

function renderSubjectPicker() {
  const box = $('#subject-picker');
  // Drop any part of the chosen path that no longer exists.
  const chosen = [];
  for (const id of pick.path) { if (!resolvePath([...chosen, id])) break; chosen.push(id); }
  pick.path = chosen;
  const nodes = resolvePath(pick.path) || [];
  $('#subject-edit').textContent = pick.editing ? 'Done' : 'Edit';
  $('#subject-edit').hidden = !state.categories.length;

  const reset = () => { pick.adding = null; pick.renaming = null; renderSubjectPicker(); };
  // An inline text box for adding or renaming.
  const nameBox = (placeholder, initial, onSave) => {
    const input = el('input', { type: 'text', maxlength: '40', placeholder, value: initial || '', 'aria-label': placeholder });
    const save = () => {
      const name = input.value.trim().replace(/\s+/g, ' ');
      if (!name) { input.focus(); return; }
      pick.adding = null; pick.renaming = null;
      onSave(name);
      renderSubjectPicker();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); reset(); }
    });
    setTimeout(() => input.focus(), 0);
    return el('span', { class: 'pick-input' }, input,
      el('button', { type: 'button', class: 'btn primary', text: initial ? 'Save' : 'Add', onclick: save }),
      el('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: reset }));
  };

  const chip = (n, level) => {
    if (pick.renaming === n.id) return nameBox('New name', n.name, (name) => renameItem(n, name));
    const icon = level === 0 ? '📁 ' : '';
    if (pick.editing) {
      const inside = countNested(n);
      return el('span', { class: 'pick-chip editing' },
        el('button', { type: 'button', class: 'btn', title: 'Rename', text: `${icon}${n.name} ✎`, onclick: () => { pick.renaming = n.id; pick.adding = null; renderSubjectPicker(); } }),
        el('button', { type: 'button', class: 'pick-x', 'aria-label': `Delete ${n.name}`, title: 'Delete', text: '×', onclick: () => {
          if (confirm(`Delete "${n.name}"${inside ? ` and the ${inside} categor${inside === 1 ? 'y' : 'ies'} inside it` : ''}? Past sessions keep their time under the old name.`)) { deleteNode(level, n); renderSubjectPicker(); }
        } }));
    }
    const active = pick.path[level] === n.id;
    return el('button', {
      type: 'button', class: `btn pick-chip${active ? ' active' : ''}${n.subs.length ? ' has-subs' : ''}`, 'aria-pressed': String(active),
      text: `${icon}${n.name}${n.subs.length ? ' ›' : ''}`,
      onclick: () => { pick.path = active ? pick.path.slice(0, level) : [...pick.path.slice(0, level), n.id]; pick.adding = null; renderSubjectPicker(); },
    });
  };

  // One row per level: the top categories, then what's inside each chosen one.
  const rows = [];
  for (let level = 0; level <= nodes.length && level < CAT_MAX_DEPTH; level++) {
    const parent = level ? nodes[level - 1] : null;
    const list = level ? parent.subs : state.categories;
    const addLabel = level === 0 ? (list.length ? '+ Category' : '+ Add your first category') : '+ Subcategory';
    const row = el('div', { class: 'pick-row', role: 'group', 'aria-label': parent ? `Inside ${parent.name}` : 'Category' },
      list.map((n) => chip(n, level)),
      pick.adding === level
        ? nameBox(level ? `New in ${parent.name}` : 'New category, e.g. Data science', '', (name) => addNode(level, name))
        : el('button', { type: 'button', class: 'btn ghost pick-add', text: addLabel, onclick: () => { pick.adding = level; pick.renaming = null; renderSubjectPicker(); } }));
    rows.push(level ? el('div', { class: 'pick-subs', style: `--lvl:${level}` }, el('span', { class: 'pick-label', text: `Inside ${level === 1 ? '📁 ' : ''}${parent.name}` }), row) : row);
  }

  const recents = pick.editing ? [] : recentPicks();
  const trail = nodes.map((n) => n.name).join(' › ');
  fillKids(box,
    recents.length ? el('div', { class: 'pick-recent' }, el('span', { class: 'pick-label', text: 'Recent' }),
      recents.map((r) => el('button', {
        type: 'button', class: `btn pick-recent-btn${r.path.join('/') === pick.path.join('/') ? ' active' : ''}`, text: r.label,
        onclick: () => { pick.path = [...r.path]; renderSubjectPicker(); },
      }))) : null,
    ...rows,
    el('p', { class: 'pick-trail', text: trail ? `Logging to: ${trail}` : (state.categories.length ? 'Pick a category, then go as deep as you like (optional).' : 'Make categories like Reading or Data science, then subcategories inside each.') })
  );
}

$('#subject-edit').addEventListener('click', () => { pick.editing = !pick.editing; pick.adding = null; pick.renaming = null; renderSubjectPicker(); });

let reviewMode = 'new'; // 'new' (just finished) | 'edit' (a past session) | 'add' (logged by hand)

function showNextReview() {
  if (reviewing || !reviewQueue.length || document.querySelector('dialog[open]')) return;
  reviewing = reviewQueue.shift();
  fillReview('new');
}

/** Edit a past session, or add one you forgot to time (pass nothing). */
function openSessionEditor(x = null) {
  if (reviewDialog.open) return;
  if (x) reviewing = x;
  else {
    const end = Math.floor(Date.now() / 60_000) * 60_000;
    reviewing = { id: uid(), timerName: 'Added by hand', end, workMs: 30 * 60_000, focus: null, focusScale: 10, place: '', subject: '' };
  }
  fillReview(x ? 'edit' : 'add');
}

function fillReview(mode) {
  reviewMode = mode;
  reviewForm.reset();
  const x = reviewing;
  const past = mode !== 'new';
  $('#review-title').textContent = { new: 'Session complete 🎉', edit: 'Edit session', add: 'Add a past session' }[mode];
  $('#session-when').hidden = !past;
  $('#review-delete').hidden = mode !== 'edit';
  reviewDialog.querySelector('[data-close]').textContent = past ? 'Cancel' : 'Skip';
  if (past) {
    const d = new Date(x.end);
    reviewForm.elements.sdate.value = dayKey(x.end);
    reviewForm.elements.sdate.max = dayKey(Date.now());
    reviewForm.elements.stime.value = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const mins = Math.round(x.workMs / 60_000);
    reviewForm.elements.sh.value = Math.floor(mins / 60);
    reviewForm.elements.sm.value = mins % 60;
    reviewForm.elements.place.value = x.place || '';
  }
  // Your rating for this session, else your most recent one, else the middle.
  const lastRated = [...state.sessions].sort((a, b) => b.end - a.end).find((v) => v.focus && v.id !== x.id);
  focusSlider.value = x.focus || (lastRated ? lastRated.focus : 5);
  paintFocus();
  $('#review-summary').textContent = mode === 'add'
    ? 'Forgot to run a timer? Log it here.'
    : `${x.timerName} · ${fmtHM(x.workMs)} of work, finished ${mode === 'edit' ? `${fmtDay(dayKey(x.end))} at` : 'at'} ${fmtTimeOfDay(x.end)}`;
  // Suggest the subjects and places used most, most recent first on ties.
  const suggest = (field, chipsId) => {
    const counts = new Map();
    for (const x of [...state.sessions].sort((a, b) => b.end - a.end)) {
      if (!x[field]) continue;
      const key = x[field].toLowerCase();
      counts.set(key, { name: counts.get(key)?.name || x[field], n: (counts.get(key)?.n || 0) + 1 });
    }
    const top = [...counts.values()].sort((a, b) => b.n - a.n).slice(0, 6);
    $(chipsId).replaceChildren(...top.map((p) =>
      el('button', { type: 'button', class: 'btn', text: p.name, onclick: () => { reviewForm.elements[field].value = p.name; } })
    ));
  };
  Object.assign(pick, { path: [...(reviewing.catPath || [])], editing: false, adding: null, renaming: null });
  renderSubjectPicker();
  suggest('place', '#place-chips');
  if ($('#focus-mode').hidden === false) exitFocusMode();
  reviewDialog.showModal();
}

/** Move a session's work time between days in the log (for edits, additions and deletions). */
function adjustDay(k, deltaMs, { start, end } = {}) {
  const d = state.log[k] || { workMs: 0, firstStart: null, lastEnd: null };
  d.workMs = Math.max(0, Math.min(86_400_000, d.workMs + deltaMs));
  if (start && deltaMs > 0) d.firstStart = d.firstStart ? Math.min(d.firstStart, start) : start;
  if (end && deltaMs > 0) d.lastEnd = Math.max(d.lastEnd || 0, end);
  d.setAt = Date.now();
  state.log[k] = d;
}

/** Read the "When and how long" fields. Returns { end, workMs } or null (after showing why). */
function readWhen() {
  const f = reviewForm.elements;
  const bad = (input, msg) => { input.setCustomValidity(msg); input.reportValidity(); input.setCustomValidity(''); return null; };
  if (!f.sdate.value) return bad(f.sdate, 'Pick a date');
  if (!f.stime.value) return bad(f.stime, 'Pick a time');
  const [y, mo, da] = f.sdate.value.split('-').map(Number);
  const [hh, mi] = f.stime.value.split(':').map(Number);
  const end = new Date(y, mo - 1, da, hh, mi).getTime();
  if (end > Date.now() + 60_000) return bad(f.stime, "That's in the future");
  const workMs = ((Number(f.sh.value) || 0) * 60 + (Number(f.sm.value) || 0)) * 60_000;
  if (workMs < 60_000) return bad(f.sm, 'Work time must be at least 1 minute');
  if (workMs > 24 * 3_600_000) return bad(f.sh, 'At most 24 hours');
  return { end, workMs };
}

$('#review-delete').addEventListener('click', () => {
  const x = reviewing && state.sessions.find((v) => v.id === reviewing.id);
  if (!x || !confirm(`Delete this session (${fmtHM(x.workMs)} on ${fmtDay(dayKey(x.end))})? Its time comes off that day's lock-in totals.`)) return;
  adjustDay(dayKey(x.end), -x.workMs);
  state.sessions = state.sessions.filter((v) => v !== x);
  state.deleted[x.id] = Date.now();
  reviewDialog.close();
  commit();
  toast('Session deleted', { ms: 2500 });
});

reviewForm.addEventListener('submit', (e) => {
  e.preventDefault();
  let when = null;
  if (reviewMode !== 'new') {
    when = readWhen();
    if (!when) return;
  }
  if (reviewMode === 'add') state.sessions.push(reviewing);
  const x = reviewing && state.sessions.find((s_) => s_.id === reviewing.id);
  if (x && when && (when.end !== x.end || when.workMs !== x.workMs || reviewMode === 'add')) {
    if (reviewMode !== 'add') adjustDay(dayKey(x.end), -x.workMs);
    adjustDay(dayKey(when.end), when.workMs, { start: when.end - when.workMs, end: when.end });
    x.end = when.end;
    x.workMs = when.workMs;
    state.sessions.sort((a, b) => a.end - b.end);
  }
  if (x) {
    const f = Number(reviewForm.elements.focus.value);
    x.focus = f >= 1 && f <= 10 ? Math.round(f) : null;
    x.focusScale = 10;
    x.place = reviewForm.elements.place.value.trim().slice(0, 40);
    const nodes = resolvePath(pick.path) || [];
    if (nodes.length) { x.catPath = nodes.map((n) => n.id); x.subject = nodes.map((n) => n.name).join(' › ').slice(0, 60); } else { delete x.catPath; x.subject = ''; }
    delete x.catId; delete x.subId;
    x.editedAt = Date.now();
  }
  const mode = reviewMode;
  reviewDialog.close();
  commit();
  if (mode === 'add') toast('Session added', { ms: 2500 });
  else if (mode === 'edit') toast('Session updated', { ms: 2500 });
});

reviewDialog.querySelector('[data-close]').addEventListener('click', () => reviewDialog.close());

reviewDialog.addEventListener('close', () => {
  reviewing = null;
  setTimeout(showNextReview, 300);
});

// Another dialog closing may free the screen for a waiting check-in.
document.addEventListener('close', (e) => { if (e.target !== reviewDialog) setTimeout(showNextReview, 300); }, true);

// ---------------------------------------------------------------------------
// Focus mode

const focusMode = $('#focus-mode');
let lastTimerId = null; // the timer Space / focus mode act on when none is running

function focusTimer() {
  return state.timers.find((t) => t.status === 'running')
    || state.timers.find((t) => t.id === lastTimerId)
    || state.timers.find((t) => t.status === 'paused')
    || state.timers[0]
    || null;
}

function openFocusMode() {
  focusMode.hidden = false;
  document.body.style.overflow = 'hidden';
  focusMode.requestFullscreen?.().catch(() => {});
  renderFocusMode();
}

function exitFocusMode() {
  focusMode.hidden = true;
  document.body.style.overflow = '';
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}

$('#focus-btn').addEventListener('click', openFocusMode);
$('#focus-exit').addEventListener('click', exitFocusMode);
document.addEventListener('fullscreenchange', () => {
  // Leaving full screen (e.g. with Esc) also leaves focus mode.
  if (!document.fullscreenElement && !focusMode.hidden && focusMode.dataset.wasFull === '1') exitFocusMode();
  focusMode.dataset.wasFull = document.fullscreenElement ? '1' : '0';
});

$('#distracted-btn').addEventListener('click', () => {
  const k = dayKey(Date.now());
  state.distractions[k] = (state.distractions[k] || 0) + 1;
  saveState();
  updateFocusMode();
  updateToday();
  toast('Noted. Take a breath and get back to it 💪', { ms: 2500 });
});

let focusControlsKey = '';
function renderFocusMode() {
  if (focusMode.hidden) return;
  const t = focusTimer();
  const key = t ? `${t.id}|${t.status}` : 'none';
  if (key !== focusControlsKey) {
    focusControlsKey = key;
    const controls = $('#focus-controls');
    if (!t) {
      controls.replaceChildren(el('p', { class: 'focus-phase', text: 'Create a timer first, then come back here.' }));
    } else {
      controls.replaceChildren(...[
        t.status === 'running'
          ? el('button', { class: 'btn', text: 'Pause', onclick: () => act(t, pauseTimer) })
          : el('button', { class: 'btn go', text: t.status === 'paused' ? 'Resume' : t.status === 'done' ? 'Restart' : 'Start', onclick: () => act(t, startTimer) }),
        el('button', { class: 'btn', text: isExtra(t) ? 'Finish' : 'Reset', disabled: t.status === 'idle', onclick: () => act(t, resetTimer) }),
        !isExtra(t) && (t.status === 'running' || t.status === 'paused')
          ? el('button', { class: 'btn finish', text: 'Finish', onclick: () => act(t, finishTimer) })
          : null,
        state.timers.length > 1 ? el('button', { class: 'btn', text: 'Switch timer', onclick: () => {
          const i = state.timers.indexOf(t);
          lastTimerId = state.timers[(i + 1) % state.timers.length].id;
          if (t.status !== 'running') renderFocusMode();
          else toast('Pause the running timer to switch.', { ms: 2500 });
        } }) : null,
      ].filter(Boolean));
    }
  }
  updateFocusMode();
}

function updateFocusMode(now = Date.now()) {
  if (focusMode.hidden) return;
  if (!focusMode.hidden) {
    const t = focusTimer();
    if ((t ? `${t.id}|${t.status}` : 'none') !== focusControlsKey) return renderFocusMode();
    $('#focus-now').textContent = new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (t) {
      const p = phaseAt(t, timerElapsed(t, now));
      const kind = t.status === 'idle' ? 'work' : p.kind;
      focusMode.classList.toggle('work', t.status === 'running' && kind === 'work');
      focusMode.classList.toggle('rest', kind === 'rest');
      $('#focus-name').textContent = t.name;
      $('#focus-remaining').textContent = isExtra(t) ? fmtClock(timerElapsed(t, now)) : t.status === 'idle' ? fmtClock(t.workMs) : fmtRemaining(p.remaining);
      $('#focus-phase').textContent = isExtra(t) ? (t.status === 'running' ? 'Extra study · counting up' : t.status === 'paused' ? 'Extra study · stopped' : 'Extra study')
        : t.status === 'done' ? 'Done — nice work!'
        : `${kind === 'rest' ? 'Rest' : 'Work'}${isInterval(t) ? ` · round ${t.status === 'idle' ? 1 : p.round} of ${t.reps}` : ''}${t.status === 'paused' ? ' · paused' : ''}`;
    } else {
      $('#focus-name').textContent = '';
      $('#focus-remaining').textContent = new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      $('#focus-phase').textContent = '';
    }
    const today = dayKey(now);
    const work = dayWork(today);
    const c = state.commitments[today];
    $('#focus-today').textContent = c
      ? `Today ${fmtClock(work, { alwaysHours: true })} · ${work >= c ? 'commitment met 🎉' : `${fmtHM(c - work)} to go`}`
      : `Today ${fmtClock(work, { alwaysHours: true })} locked in`;
    $('#focus-bar').style.width = c ? `${Math.min(100, (work / c) * 100)}%` : '0%';
    const n = state.distractions[today] || 0;
    $('#distract-count').textContent = n ? `(${n} today)` : '';
  }
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts: Space start/pause, R reset, F focus mode, Esc exit

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open]')) return;
  const t = focusTimer();
  if (e.key === ' ' || e.code === 'Space') {
    if (e.target.closest?.('button')) return; // let Space press the focused button
    e.preventDefault();
    if (t) act(t, t.status === 'running' ? pauseTimer : startTimer);
  } else if (e.key === 'r' || e.key === 'R') {
    if (t && t.status !== 'idle') act(t, resetTimer);
  } else if (e.key === 'f' || e.key === 'F') {
    focusMode.hidden ? openFocusMode() : exitFocusMode();
  } else if (e.key === 'Escape' && !focusMode.hidden) {
    exitFocusMode();
  }
});

// ---------------------------------------------------------------------------
// Background themes

const THEME_KEY = STORAGE_KEY + ':bg';
function applyTheme(name) {
  if (name && name !== 'aurora') document.documentElement.dataset.bg = name;
  else delete document.documentElement.dataset.bg;
  const meta = document.querySelectorAll('meta[name="theme-color"]');
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  meta.forEach((m) => m.setAttribute('content', bg || m.getAttribute('content')));
}
const themeSelect = $('#theme-select');
try { themeSelect.value = localStorage.getItem(THEME_KEY) || 'aurora'; } catch {}
themeSelect.addEventListener('change', () => {
  try { localStorage.setItem(THEME_KEY, themeSelect.value); } catch {}
  // Picking Night means "red all the time", so stop switching at sunrise.
  if (themeSelect.value === 'night' && autoNightToggle.checked) {
    autoNightToggle.checked = false;
    writeLS(AUTO_NIGHT_KEY, 'off');
  }
  updateAutoNight({ force: true });
});

// --- Automatic night mode: red light from sunset to sunrise.
// Sun times are computed on the device (no network) from a rough location:
// the browser's location if allowed, otherwise a guess from the time zone.

const AUTO_NIGHT_KEY = STORAGE_KEY + ':autonight';
const LOCATION_KEY = STORAGE_KEY + ':location';
const autoNightToggle = $('#auto-night-toggle');
const readLS = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const writeLS = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

function savedLocation() {
  try {
    const loc = JSON.parse(readLS(LOCATION_KEY) || 'null');
    if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) return { ...loc, exact: true };
  } catch {}
  // Guess: longitude from the standard-time UTC offset, a mid-latitude for latitude.
  const year = new Date().getFullYear();
  const stdOffset = Math.max(new Date(year, 0, 1).getTimezoneOffset(), new Date(year, 6, 1).getTimezoneOffset());
  return { lat: 40, lon: -stdOffset / 4, exact: false };
}

/**
 * Sunrise and sunset (ms) for the local calendar day of `date`, using the
 * standard solar position formulas (as in the SunCalc library).
 * Returns { sunrise, sunset } or { always: 'day' | 'night' } near the poles.
 */
function sunTimes(date, lat, lon) {
  const rad = Math.PI / 180, dayMs = 86_400_000, J1970 = 2440588, J2000 = 2451545, J0 = 0.0009;
  const fromJulian = (j) => (j + 0.5 - J1970) * dayMs;
  const noon = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12).getTime();
  const days = noon / dayMs - 0.5 + J1970 - J2000;
  const lw = -lon * rad, phi = lat * rad, tilt = 23.4397 * rad;
  const n = Math.round(days - J0 - lw / (2 * Math.PI));
  const transit = (ht) => J0 + (ht + lw) / (2 * Math.PI) + n;
  const ds = transit(0);
  const M = rad * (357.5291 + 0.98560028 * ds);
  const L = M + rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M)) + rad * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(tilt) * Math.sin(L));
  const julian = (x) => J2000 + x + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  const cosW = (Math.sin(-0.833 * rad) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (cosW > 1) return { always: 'night' };
  if (cosW < -1) return { always: 'day' };
  const jNoon = julian(ds);
  const jSet = julian(transit(Math.acos(cosW)));
  return { sunrise: fromJulian(jNoon - (jSet - jNoon)), sunset: fromJulian(jSet) };
}

function isNightNow(now = Date.now()) {
  const { lat, lon } = savedLocation();
  const t = sunTimes(new Date(now), lat, lon);
  if (t.always) return t.always === 'night';
  return now < t.sunrise || now >= t.sunset;
}

let appliedTheme = null;
function updateAutoNight({ force = false } = {}) {
  const auto = autoNightToggle.checked;
  const night = auto && isNightNow();
  // In the daytime use the chosen background; Night as a daytime choice would
  // never switch back at sunrise, so fall back to Aurora.
  const day = auto && themeSelect.value === 'night' ? 'aurora' : themeSelect.value;
  const theme = night ? 'night' : day;
  if (theme !== appliedTheme || force) {
    const switched = appliedTheme !== null && !force && auto;
    appliedTheme = theme;
    applyTheme(theme);
    if (switched) toast(night ? 'Sunset — switched to night red light 🌙' : 'Sunrise — back to your daytime theme ☀️', { ms: 5000 });
  }
  renderAutoNightInfo();
}

function renderAutoNightInfo() {
  const info = $('#auto-night-info');
  if (!autoNightToggle.checked) { info.replaceChildren(); return; }
  const loc = savedLocation();
  const now = new Date();
  const today = sunTimes(now, loc.lat, loc.lon);
  const tomorrow = sunTimes(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1), loc.lat, loc.lon);
  let text;
  if (today.always) text = today.always === 'night' ? 'The sun stays down today — night mode all day.' : 'The sun stays up today — no night mode.';
  else if (now.getTime() < today.sunrise) text = `Night mode until sunrise at ${fmtTimeOfDay(today.sunrise)}`;
  else if (now.getTime() < today.sunset) text = `Night mode from sunset at ${fmtTimeOfDay(today.sunset)}${tomorrow.sunrise ? ` to ${fmtTimeOfDay(tomorrow.sunrise)}` : ''}`;
  else text = `Night mode until sunrise at ${tomorrow.sunrise ? fmtTimeOfDay(tomorrow.sunrise) : 'tomorrow'}`;
  info.replaceChildren(
    `${text}${loc.exact ? '' : ' (estimated from your time zone · '}`,
    loc.exact ? '' : el('button', { type: 'button', text: 'use my location', onclick: requestLocation }),
    loc.exact ? '' : ')'
  );
}

function requestLocation() {
  if (!navigator.geolocation) { toast("This browser can't share its location."); return; }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      // Two decimals (~1 km) is plenty for sun times.
      const round = (x) => Math.round(x * 100) / 100;
      writeLS(LOCATION_KEY, JSON.stringify({ lat: round(pos.coords.latitude), lon: round(pos.coords.longitude) }));
      updateAutoNight();
      toast('Location saved on this device for sunset times.', { ms: 3000 });
    },
    () => toast('Location not available — using an estimate from your time zone.', { ms: 4000 }),
    { maximumAge: 24 * 3_600_000, timeout: 15_000 }
  );
}

autoNightToggle.checked = readLS(AUTO_NIGHT_KEY) !== 'off'; // on by default
autoNightToggle.addEventListener('change', () => {
  writeLS(AUTO_NIGHT_KEY, autoNightToggle.checked ? 'on' : 'off');
  if (autoNightToggle.checked && themeSelect.value === 'night') {
    themeSelect.value = 'aurora';
    writeLS(THEME_KEY, 'aurora');
  }
  if (autoNightToggle.checked && !readLS(LOCATION_KEY)) requestLocation();
  updateAutoNight({ force: true });
});
updateAutoNight({ force: true });
// Ask for location once, the first time auto night mode is used.
if (autoNightToggle.checked && !readLS(LOCATION_KEY) && !readLS(LOCATION_KEY + ':asked')) {
  writeLS(LOCATION_KEY + ':asked', '1');
  requestLocation();
}

// ---------------------------------------------------------------------------
// Collapsible dashboard sections (remembered per device)

const COLLAPSE_KEY = STORAGE_KEY + ':collapsed';
let collapsed = new Set();
try { collapsed = new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]')); } catch {}
for (const block of document.querySelectorAll('.dash-block[data-key]')) {
  const h = block.querySelector(':scope > h3');
  const sync = () => {
    const isCollapsed = collapsed.has(block.dataset.key);
    block.classList.toggle('collapsed', isCollapsed);
    h.setAttribute('aria-expanded', String(!isCollapsed));
  };
  h.setAttribute('role', 'button');
  h.tabIndex = 0;
  const toggle = () => {
    collapsed.has(block.dataset.key) ? collapsed.delete(block.dataset.key) : collapsed.add(block.dataset.key);
    try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed])); } catch {}
    sync();
  };
  h.addEventListener('click', toggle);
  h.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  sync();
}

// ---------------------------------------------------------------------------
// Backup (uploaded sounds are not included; timers fall back to Beeps)

$('#export-btn').addEventListener('click', () => {
  state.timers.forEach((t) => settle(t));
  saveState();
  const blob = new Blob([JSON.stringify({ app: 'linked-clock', version: 2, exportedAt: new Date().toISOString(), ...state }, null, 2)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `productivity-tracker-backup-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = normalize(JSON.parse(await file.text()));
    if (!confirm(`Replace everything with this backup (${data.stopwatches.length} stopwatches, ${data.timers.length} timers)?`)) return;
    [...booked.keys()].forEach(cancelBooked);
    state = data;
    lastSegment.clear();
    commit();
    toast('Backup imported');
  } catch {
    toast("That file isn't a valid Productivity Tracker backup");
  }
});

// ---------------------------------------------------------------------------
// Main loop

/**
 * Call fn every `ms`. Uses a tiny Web Worker when possible: browsers heavily
 * throttle timers in background tabs (Chrome: once a minute after 5 minutes),
 * but not a worker's, so the countdown, tab title and alarms stay on time.
 */
function startTicker(fn, ms) {
  setInterval(fn, 1000); // backup if the worker can't start or gets paused
  try {
    const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms});`], { type: 'text/javascript' }));
    const worker = new Worker(url);
    worker.onmessage = () => fn();
  } catch {
    setInterval(fn, ms);
  }
}

let lastSave = 0;
let lastDashboard = Date.now();
let currentDay = dayKey(Date.now());
const lastSegment = new Map(); // timer id -> segment index seen on the last tick

let lastAutoNightMinute = -1;
function tick() {
  const now = Date.now();
  updateClock(now);
  const minute = Math.floor(now / 60000);
  if (minute !== lastAutoNightMinute) { lastAutoNightMinute = minute; updateAutoNight(); }
  const finished = [];
  let anyRunning = false;
  for (const t of state.timers) {
    if (t.status !== 'running') continue;
    anyRunning = true;
    const segment = phaseAt(t, timerElapsed(t, now)).segment;
    const prev = lastSegment.get(t.id);
    if (settle(t, now)) {
      finished.push(t);
      lastSegment.delete(t.id);
      continue;
    }
    if (prev != null && segment !== prev) {
      const kind = segment % 2 ? 'rest' : 'work';
      if (!booked.get(t.id)?.cues.has(segment)) phaseCue(kind);
      vibrateCue(kind);
      flashTimerCard(t);
    }
    lastSegment.set(t.id, segment);
  }
  const newDay = dayKey(now) !== currentDay;
  if (finished.length || newDay) {
    currentDay = dayKey(now);
    commit();
    finished.forEach((t) => announceFinished(t)); // not forEach(fn): its index would become workMs
    if (newDay) maybePromptCommitment(now);
  } else {
    updateLive(now);
    if (anyRunning && now - lastSave > 1000) {
      saveState();
      lastSave = now;
    }
    // Charts and tables only need refreshing now and then while time accrues.
    if (anyRunning && now - lastDashboard > 30_000) renderDashboard(now);
  }
  const running = state.timers.find((t) => t.status === 'running');
  if (running) {
    const p = phaseAt(running, timerElapsed(running, now));
    if (isExtra(running)) document.title = `+${fmtClock(timerElapsed(running, now))} · Extra study`;
    else document.title = `${fmtRemaining(p.remaining)} · ${p.kind === 'rest' ? 'Rest · ' : ''}${running.name}`;
  } else {
    document.title = 'Productivity Tracker';
  }
}

// Catch up on anything that happened while the app was closed. Timers that
// ran out in the meantime are credited with their full length.
state.timers.forEach((t) => settle(t));
saveState();
render();
updateClock();
refreshSounds();
startTicker(tick, 250);
maybePromptCommitment();

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { saveState(); return; }
  tick();
  bookAllAlarms();
});

// After a reload, audio stays locked until the next tap or key press.
const unlockAudio = () => {
  if (!state.timers.some((t) => t.status === 'running')) return;
  if (audioCtx?.state === 'running' && keepAliveNodes && state.timers.every((t) => t.status !== 'running' || booked.has(t.id))) return;
  ensureAudio().then(() => { bookAllAlarms(); updateKeepAlive(); });
};
document.addEventListener('pointerdown', unlockAudio, true);
document.addEventListener('keydown', unlockAudio, true);
window.addEventListener('pagehide', () => { state.timers.forEach((t) => settle(t)); saveState(); });

navigator.storage?.persist?.().catch(() => {});
// ---------------------------------------------------------------------------
// Sync across devices
//
// A sync key (a random code you keep) unlocks your data on any device. The
// key never leaves the browser: it is hashed into an id for the server, and
// separately stretched into an AES key that encrypts everything before
// upload, so the server only ever stores unreadable data.

// Your Supabase project (both values are meant to be public).
const SYNC_URL = 'https://rflxsbbbwkhbsqupoukq.supabase.co';
const SYNC_API_KEY = 'sb_publishable_KyDatLX7pBGXbsGEwQDFig_dMGvXsKp';
const syncConfigured = () => !!(SYNC_URL && SYNC_API_KEY);

const SYNC_KEY = STORAGE_KEY + ':sync';
let sync = (() => { try { return JSON.parse(localStorage.getItem(SYNC_KEY)) || null; } catch { return null; } })();
let syncCrypto = null; // { id, key } derived from the phrase
let syncStatus = { kind: 'idle', text: '' };
let syncBusy = false;
let syncDirty = false;
let syncTimer = null;
let lastPushedJson = '';
// Compare copies by content, not by the order their fields happen to be in.
const canon = (s) => JSON.stringify(normalize(JSON.parse(JSON.stringify(s))));

const saveSyncConfig = () => {
  try { sync ? localStorage.setItem(SYNC_KEY, JSON.stringify(sync)) : localStorage.removeItem(SYNC_KEY); } catch {}
};

// 25 characters from an alphabet without look-alikes (no 0/O, 1/I/L): ~124 bits.
const KEY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
function newSyncPhrase() {
  const bytes = crypto.getRandomValues(new Uint8Array(25));
  const chars = [...bytes].map((b) => KEY_ALPHABET[b % KEY_ALPHABET.length]).join('');
  return chars.match(/.{5}/g).join('-');
}
const cleanPhrase = (p) => String(p).toUpperCase().replace(/[^0-9A-Z]/g, '');
const formatPhrase = (p) => (cleanPhrase(p).match(/.{1,5}/g) || []).join('-');

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const toB64 = (bytes) => { let s = ''; bytes.forEach((b) => { s += String.fromCharCode(b); }); return btoa(s); };
const fromB64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));

async function deriveSyncCrypto(phrase) {
  const enc = new TextEncoder();
  const clean = cleanPhrase(phrase);
  const id = toHex(await crypto.subtle.digest('SHA-256', enc.encode('productivity-tracker:id:' + clean)));
  const base = await crypto.subtle.importKey('raw', enc.encode(clean), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('productivity-tracker:sync:v1'), iterations: 210_000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  return { id, key };
}

async function encryptState(obj, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
  const out = new Uint8Array(iv.length + data.length);
  out.set(iv); out.set(data, iv.length);
  return 'v1:' + toB64(out);
}

async function decryptState(text, key) {
  const bytes = fromB64(String(text).replace(/^v1:/, ''));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

async function rpc(name, body) {
  const headers = { 'Content-Type': 'application/json', apikey: SYNC_API_KEY };
  if (SYNC_API_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${SYNC_API_KEY}`; // older "anon" keys
  const res = await fetch(`${SYNC_URL.replace(/\/+$/, '')}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(body), cache: 'no-store' });
  if (!res.ok) throw new Error(`Server said ${res.status}`);
  return res.json();
}

async function fetchVault() {
  const rows = await rpc('get_vault', { p_id: syncCrypto.id });
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row || !row.data) return null;
  return { state: normalize(await decryptState(row.data, syncCrypto.key)), version: row.version };
}

// ---- Accounts (email + password, via Supabase Auth)
//
// Signed-in data is stored per account and protected by database rules:
// only that account can read or change it.

class SignedOut extends Error {}

const authHeaders = (token) => {
  const h = { 'Content-Type': 'application/json', apikey: SYNC_API_KEY };
  h.Authorization = `Bearer ${token || (SYNC_API_KEY.startsWith('eyJ') ? SYNC_API_KEY : '')}`;
  if (!token && !SYNC_API_KEY.startsWith('eyJ')) delete h.Authorization;
  return h;
};
const syncBase = () => SYNC_URL.replace(/\/+$/, '');

async function authCall(path, body, { method = 'POST', token } = {}) {
  const res = await fetch(`${syncBase()}/auth/v1/${path}`, { method, headers: authHeaders(token), body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.msg || data.error_description || data.message || data.error || `Server said ${res.status}`;
    const err = new Error(msg); err.status = res.status; err.code = data.error_code || data.code; throw err;
  }
  return data;
}

const sessionFrom = (d) => ({
  access_token: d.access_token,
  refresh_token: d.refresh_token,
  expires_at: d.expires_at ? d.expires_at * 1000 : Date.now() + (Number(d.expires_in) || 3600) * 1000,
});

async function refreshSession() {
  try {
    const d = await authCall('token?grant_type=refresh_token', { refresh_token: sync.session.refresh_token });
    sync.session = sessionFrom(d);
    saveSyncConfig();
  } catch (err) {
    if (err.status && err.status < 500) throw new SignedOut('Your sign-in expired');
    throw err;
  }
}

/** A data request on behalf of the signed-in account, refreshing the sign-in when needed. */
async function accountFetch(path, init = {}) {
  if (Date.now() > sync.session.expires_at - 60_000) await refreshSession();
  const go = () => fetch(`${syncBase()}/rest/v1/${path}`, { ...init, headers: authHeaders(sync.session.access_token), cache: 'no-store' });
  let res = await go();
  if (res.status === 401) { await refreshSession(); res = await go(); }
  if (res.status === 401) throw new SignedOut('Your sign-in expired');
  if (!res.ok) throw new Error(`Server said ${res.status}`);
  return res.json();
}

// The two storage backends behind one interface.
async function remoteGet() {
  if (sync.mode === 'account') {
    const rows = await accountFetch('user_data?select=data,version');
    const row = rows[0];
    return row ? { state: normalize(row.data), version: row.version } : null;
  }
  return fetchVault();
}

async function remotePut(obj, version) {
  if (sync.mode === 'account') {
    return accountFetch('rpc/put_user_data', { method: 'POST', body: JSON.stringify({ p_data: obj, p_version: version }) });
  }
  return rpc('put_vault', { p_id: syncCrypto.id, p_data: await encryptState(obj, syncCrypto.key), p_version: version });
}

/** Start syncing this device with an account or key that already has data (or none yet). */
async function joinSync(config) {
  sync = { ...config, version: 0, lastSync: 0 };
  saveSyncConfig();
  const remote = await remoteGet();
  if (remote) {
    // This device's timers and settings give way to the synced ones; its study history is added in.
    const local = JSON.parse(JSON.stringify(state));
    local.modifiedAt = 0;
    local.timers.forEach((t) => { t.updatedAt = 0; });
    local.stopwatches.forEach((w) => { w.updatedAt = 0; });
    applySynced(mergeStates(local, remote.state));
  }
  await syncNow();
  if (config.mode === 'account') setTimeout(refreshBoard, 0);
}

function signOutLocally(message) {
  const wasAccount = sync?.mode === 'account';
  const token = sync?.session?.access_token;
  sync = null; syncCrypto = null; lastPushedJson = '';
  saveSyncConfig();
  setSyncStatus(message ? 'err' : 'idle', message || '');
  if (wasAccount && token) authCall('logout', null, { token }).catch(() => {});
  if (typeof renderBoard === 'function') setTimeout(refreshBoard, 0);
}

// Links from emails (confirm sign-up, reset password) come back with the
// sign-in in the address: pick it up, then tidy the address.
let pendingRecovery = false;
async function adoptSessionFromLink() {
  if (!location.hash.includes('access_token=') && !location.hash.includes('error=')) return;
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  if (params.get('error')) { toast(`Sign-in link problem: ${params.get('error_description') || params.get('error')}`); return; }
  if (!syncConfigured()) return;
  try {
    const session = sessionFrom({ access_token: params.get('access_token'), refresh_token: params.get('refresh_token'), expires_at: Number(params.get('expires_at')) || 0, expires_in: params.get('expires_in') });
    const user = await authCall('user', null, { method: 'GET', token: session.access_token });
    if (sync && !(sync.mode === 'account' && sync.email === user.email)) signOutLocally();
    pendingRecovery = params.get('type') === 'recovery';
    await joinSync({ mode: 'account', email: user.email, session });
    toast(pendingRecovery ? 'Signed in — now choose a new password' : `Signed in as ${user.email} ☁`);
    if (pendingRecovery) { renderSyncDialog(); syncDialog.showModal(); }
  } catch (err) {
    toast(`Couldn't sign in from that link (${err.message || err})`);
  }
}

const friendlyAuthError = (err) => {
  const m = String(err.message || err);
  if (/invalid login credentials/i.test(m)) return 'Wrong email or password.';
  if (/email not confirmed/i.test(m)) return 'Please confirm your email first — check your inbox for the link.';
  if (/already registered|already exists/i.test(m)) return 'There\'s already an account with that email. Sign in instead.';
  if (/rate limit|too many/i.test(m)) return 'Too many attempts. Wait a minute and try again.';
  if (/password/i.test(m)) return m;
  if (/fetch|network/i.test(m)) return 'Couldn\'t reach the server. Check your connection.';
  return m;
};

/**
 * Combine two copies of the data. Study history is merged (each day keeps
 * the most time either copy saw, sessions are combined), timers and
 * stopwatches keep their newest edit, deletions and resets carry over.
 */
function mergeStates(a, b) {
  const m = normalize(JSON.parse(JSON.stringify(a)));
  const newer = (b.modifiedAt || 0) > (a.modifiedAt || 0) ? b : a;
  m.deleted = { ...a.deleted, ...b.deleted };
  for (const [id, at] of Object.entries(b.deleted)) m.deleted[id] = Math.max(at, a.deleted[id] || 0);

  // History. A copy that hasn't seen a newer "clear history" only adds what came after it.
  const clearedAt = Math.max(a.historyClearedAt, b.historyClearedAt);
  const clearDay = clearedAt ? dayKey(clearedAt) : '';
  const fresh = (x) => (x.historyClearedAt >= clearedAt
    ? { log: x.log, sessions: x.sessions, distractions: x.distractions, commitments: x.commitments }
    : {
        log: Object.fromEntries(Object.entries(x.log).filter(([k]) => k > clearDay)),
        sessions: x.sessions.filter((s) => s.end > clearedAt),
        distractions: Object.fromEntries(Object.entries(x.distractions).filter(([k]) => k > clearDay)),
        commitments: Object.fromEntries(Object.entries(x.commitments).filter(([k]) => k > clearDay)),
      });
  const ha = fresh(a), hb = fresh(b);
  m.historyClearedAt = clearedAt;
  m.log = {};
  for (const k of new Set([...Object.keys(ha.log), ...Object.keys(hb.log)])) {
    const x = ha.log[k], y = hb.log[k];
    if (!x || !y) { m.log[k] = { ...(x || y) }; continue; }
    const starts = [x.firstStart, y.firstStart].filter(Boolean);
    // A day edited by hand takes the most recent edit's total; otherwise the larger one.
    const xs = x.setAt || 0, ys = y.setAt || 0;
    const workMs = xs === ys ? Math.max(x.workMs, y.workMs) : (xs > ys ? x : y).workMs;
    m.log[k] = { workMs, firstStart: starts.length ? Math.min(...starts) : null, lastEnd: Math.max(x.lastEnd || 0, y.lastEnd || 0) || null, ...(Math.max(xs, ys) ? { setAt: Math.max(xs, ys) } : {}) };
  }
  m.distractions = {};
  for (const k of new Set([...Object.keys(ha.distractions), ...Object.keys(hb.distractions)])) m.distractions[k] = Math.max(ha.distractions[k] || 0, hb.distractions[k] || 0);
  const older = newer === a ? hb : ha, newest = newer === a ? ha : hb;
  m.commitments = { ...older.commitments, ...newest.commitments };
  const filled = (s) => (s.focus ? 1 : 0) + (s.subject ? 1 : 0) + (s.place ? 1 : 0);
  const sessions = new Map();
  for (const s of [...ha.sessions, ...hb.sessions]) {
    if (m.deleted[s.id]) continue;
    const cur = sessions.get(s.id);
    // The latest check-in answer wins; otherwise the more complete one.
    if (!cur || s.editedAt > cur.editedAt || (s.editedAt === cur.editedAt && filled(s) > filled(cur))) sessions.set(s.id, s);
  }
  m.sessions = [...sessions.values()].sort((x, y) => x.end - y.end);
  m.promptedDay = [a.promptedDay, b.promptedDay].sort().pop() || '';

  // Stopwatches: newest name; a more recent reset wins, otherwise the larger total.
  const swB = new Map(b.stopwatches.map((w) => [w.id, w]));
  const swIds = [...a.stopwatches.map((w) => w.id), ...b.stopwatches.map((w) => w.id).filter((id) => !a.stopwatches.some((w) => w.id === id))];
  m.stopwatches = swIds.filter((id) => !m.deleted[id]).map((id) => {
    const x = a.stopwatches.find((w) => w.id === id), y = swB.get(id);
    if (!x || !y) return { ...(x || y) };
    const named = (y.updatedAt || 0) > (x.updatedAt || 0) ? y : x;
    const total = x.resetAt === y.resetAt ? Math.max(x.totalMs, y.totalMs) : (x.resetAt > y.resetAt ? x : y).totalMs;
    return { ...named, totalMs: total, resetAt: Math.max(x.resetAt, y.resetAt) };
  });

  // Timers: the newest edit of each.
  const tB = new Map(b.timers.map((t) => [t.id, t]));
  const tIds = [...a.timers.map((t) => t.id), ...b.timers.map((t) => t.id).filter((id) => !a.timers.some((t) => t.id === id))];
  m.timers = tIds.filter((id) => !m.deleted[id]).map((id) => {
    const x = a.timers.find((t) => t.id === id), y = tB.get(id);
    if (!x || !y) return { ...(x || y) };
    return { ...((y.updatedAt || 0) > (x.updatedAt || 0) ? y : x) };
  });
  // Study categories and their subcategories: union, newest name of each, deletions carried over.
  const prune = (list) => list.filter((v) => !m.deleted[v.id]).map((v) => ({ ...v, subs: prune(v.subs || []) }));
  const mergeById = (xs, ys) => {
    const yMap = new Map(ys.map((y) => [y.id, y]));
    const ids = [...xs.map((x) => x.id), ...ys.map((y) => y.id).filter((id) => !xs.some((x) => x.id === id))];
    return ids.filter((id) => !m.deleted[id]).map((id) => {
      const x = xs.find((v) => v.id === id), y = yMap.get(id);
      if (!x || !y) return prune([x || y])[0];
      const named = (y.updatedAt || 0) > (x.updatedAt || 0) ? y : x;
      return { ...named, subs: mergeById(x.subs || [], y.subs || []) };
    });
  };
  m.categories = mergeById(a.categories || [], b.categories || []);
  m.modifiedAt = Math.max(a.modifiedAt || 0, b.modifiedAt || 0);
  return normalize(m); // re-checks links and the built-in timers
}

function applySynced(next) {
  [...booked.keys()].forEach(cancelBooked);
  state = next;
  lastSegment.clear();
  lastSig.clear();
  stampEdits(); // remember these as the baseline, not as new edits
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
  render();
  updateKeepAlive();
  bookAllAlarms();
}

function setSyncStatus(kind, text) {
  syncStatus = { kind, text };
  const badge = $('#sync-state');
  badge.className = `sync-state ${kind}`;
  badge.textContent = !sync ? '' : kind === 'ok' ? '✓' : kind === 'err' ? '!' : kind === 'busy' ? '…' : '';
  badge.title = text;
  if (syncDialog.open) renderSyncDialog();
}

/** Pull, merge and push. Safe to call any time; overlapping calls are folded. */
async function syncNow({ quiet = true } = {}) {
  if (!sync || !syncConfigured()) return;
  if (syncBusy) { syncDirty = true; return; }
  // Don't swap data out from under an open editor; try again shortly.
  if ([...document.querySelectorAll('dialog[open]')].some((d) => d !== syncDialog)) { scheduleSync(5000); return; }
  syncBusy = true;
  setSyncStatus('busy', 'Syncing…');
  try {
    if (sync.mode !== 'account') syncCrypto ||= await deriveSyncCrypto(sync.phrase);
    for (let attempt = 0; attempt < 3; attempt++) {
      const remote = await remoteGet();
      let merged = state;
      if (remote) {
        merged = mergeStates(state, remote.state);
        sync.version = remote.version;
        if (canon(merged) !== canon(state)) applySynced(merged);
      } else {
        sync.version = 0;
      }
      const json = canon(state);
      const remoteJson = remote ? canon(remote.state) : '';
      if (json === remoteJson || (json === lastPushedJson && remote)) break; // nothing new to send
      const v = await remotePut(JSON.parse(JSON.stringify(state)), sync.version);
      if (v === -1) continue; // another device saved first: merge again
      sync.version = v;
      lastPushedJson = json;
      break;
    }
    sync.lastSync = Date.now();
    saveSyncConfig();
    setSyncStatus('ok', `Synced at ${fmtTimeOfDay(sync.lastSync)}`);
  } catch (err) {
    console.warn('Sync failed', err);
    if (err instanceof SignedOut) {
      // Keep the data on this device; just ask to sign in again.
      signOutLocally('Signed out — sign in again to keep syncing');
      return;
    }
    setSyncStatus('err', navigator.onLine === false ? 'Offline — will sync when you\'re back online' : `Couldn't sync (${err.message || err}). Will retry.`);
    scheduleSync(30_000);
  } finally {
    syncBusy = false;
    if (syncDirty) { syncDirty = false; scheduleSync(1000); }
  }
}

function scheduleSync(ms = 4000) {
  if (!sync || !syncConfigured()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow(), ms);
}

// Every save schedules a sync a few seconds later (running timers save every
// second, so this also keeps a running session up to date, about every 30s).
let lastAutoSync = 0;
afterSave = () => {
  if (!sync) return;
  const now = Date.now();
  if (now - lastAutoSync > 30_000) { lastAutoSync = now; scheduleSync(4000); }
};

// ---- Sync dialog

const syncDialog = $('#sync-dialog');
let showKey = false;

const fillKids = (node, ...kids) => node.replaceChildren(...kids.filter(Boolean)); // skips empty slots
let syncView = 'signin'; // 'signin' | 'signup' | 'forgot' | 'key'

function renderSyncDialog() {
  const body = $('#sync-body');
  if (!syncConfigured()) {
    fillKids(body, el('p', { text: "Sync isn't connected to a server yet." }));
    return;
  }
  const status = el('p', { class: 'sync-status', role: 'status' });
  const say = (text, kind = '') => { status.className = `sync-status ${kind}`; status.textContent = text; };

  if (!sync) {
    if (syncView === 'key') return renderKeyJoin(body, status, say);
    const email = el('input', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email', 'aria-label': 'Email' });
    const pass = el('input', { type: 'password', placeholder: syncView === 'signup' ? 'At least 8 characters' : 'Password', autocomplete: syncView === 'signup' ? 'new-password' : 'current-password', 'aria-label': 'Password' });
    const pass2 = el('input', { type: 'password', placeholder: 'Type it again', autocomplete: 'new-password', 'aria-label': 'Confirm password' });
    const tabs = el('div', { class: 'sync-tabs', role: 'tablist' },
      ...[['signin', 'Sign in'], ['signup', 'Create account']].map(([v, label]) =>
        el('button', { class: `btn${syncView === v || (v === 'signin' && syncView === 'forgot') ? ' active' : ''}`, role: 'tab', text: label, onclick: () => { syncView = v; renderSyncDialog(); } }))
    );
    const field = (label, input) => el('label', { class: 'field' }, el('span', { text: label }), input);
    let submit;
    if (syncView === 'forgot') {
      submit = el('button', { class: 'btn primary', text: 'Email me a reset link', onclick: async () => {
        if (!email.value.includes('@')) return say('Enter your email address.', 'err');
        say('Sending…');
        try {
          await authCall(`recover?redirect_to=${encodeURIComponent(location.origin + location.pathname)}`, { email: email.value.trim() });
          say('If there\'s an account for that email, a reset link is on its way. Open it on this device.', 'ok');
        } catch (err) { say(friendlyAuthError(err), 'err'); }
      } });
      fillKids(body, tabs, el('p', { text: 'Enter your account email and we\'ll send you a link to choose a new password.' }), field('Email', email), submit, status,
        el('button', { class: 'link-btn', text: '← Back to sign in', onclick: () => { syncView = 'signin'; renderSyncDialog(); } }));
      return;
    }
    submit = el('button', { class: 'btn primary', text: syncView === 'signup' ? 'Create account' : 'Sign in', onclick: async () => {
      const em = email.value.trim();
      if (!em.includes('@')) return say('Enter your email address.', 'err');
      if (syncView === 'signup') {
        if (pass.value.length < 8) return say('Use at least 8 characters for your password.', 'err');
        if (pass.value !== pass2.value) return say('The two passwords don\'t match.', 'err');
      } else if (!pass.value) return say('Enter your password.', 'err');
      submit.disabled = true;
      say(syncView === 'signup' ? 'Creating your account…' : 'Signing in…');
      try {
        const d = syncView === 'signup'
          ? await authCall(`signup?redirect_to=${encodeURIComponent(location.origin + location.pathname)}`, { email: em, password: pass.value })
          : await authCall('token?grant_type=password', { email: em, password: pass.value });
        if (!d.access_token) {
          say(`Almost done — we sent a confirmation link to ${em}. Open it on this device to finish.`, 'ok');
          submit.disabled = false;
          return;
        }
        await joinSync({ mode: 'account', email: d.user?.email || em, session: sessionFrom(d) });
        toast(syncView === 'signup' ? 'Account created — this device is synced ☁' : `Signed in as ${d.user?.email || em} ☁`);
        renderSyncDialog();
      } catch (err) {
        submit.disabled = false;
        if (sync?.mode === 'account' && !(err instanceof SignedOut)) { renderSyncDialog(); return; }
        say(friendlyAuthError(err), 'err');
      }
    } });
    for (const input of [email, pass, pass2]) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit.click(); });
    fillKids(body, 
      el('p', { text: 'Sign in to keep your timers, stopwatches and study history the same on every device. Each account\'s data is private to that account.' }),
      tabs,
      field('Email', email),
      field('Password', pass),
      syncView === 'signup' ? field('Confirm password', pass2) : null,
      submit,
      status,
      el('div', { class: 'sync-links' },
        syncView === 'signin' ? el('button', { class: 'link-btn', text: 'Forgot password?', onclick: () => { syncView = 'forgot'; renderSyncDialog(); } }) : null,
        el('button', { class: 'link-btn', text: 'Use a sync key instead', onclick: () => { syncView = 'key'; renderSyncDialog(); } })
      )
    );
    return;
  }

  const last = el('p', { class: `sync-status ${syncStatus.kind}`, text: syncStatus.text || (sync.lastSync ? `Last synced ${fmtTimeOfDay(sync.lastSync)}` : 'Not synced yet') });
  const syncBtn = el('button', { class: 'btn primary', text: 'Sync now', disabled: syncBusy, onclick: () => syncNow({ quiet: false }) });

  if (sync.mode === 'account') {
    const pass = el('input', { type: 'password', placeholder: 'New password (8+ characters)', autocomplete: 'new-password', 'aria-label': 'New password' });
    const changeBtn = el('button', { class: 'btn', text: 'Save new password', onclick: async () => {
      if (pass.value.length < 8) return say('Use at least 8 characters.', 'err');
      say('Saving…');
      try {
        if (Date.now() > sync.session.expires_at - 60_000) await refreshSession();
        await authCall('user', { password: pass.value }, { method: 'PUT', token: sync.session.access_token });
        pendingRecovery = false; pass.value = '';
        say('Password changed ✓', 'ok');
      } catch (err) { say(friendlyAuthError(err), 'err'); }
    } });
    fillKids(body, 
      el('p', {}, 'Signed in as ', el('strong', { text: sync.email })),
      last,
      el('div', { class: 'sync-row' }, syncBtn),
      pendingRecovery ? el('p', { class: 'sync-warn', text: 'Choose a new password for your account:' }) : null,
      el('details', { open: pendingRecovery || undefined }, el('summary', { text: 'Change password' }), el('div', { class: 'sync-row', style: 'margin-top:8px' }, pass, changeBtn)),
      status,
      el('button', { class: 'link-btn danger-link', text: 'Sign out on this device', onclick: () => {
        if (!confirm('Sign out on this device? Your data stays here and in your account; sign in again any time.')) return;
        signOutLocally(); syncView = 'signin'; renderSyncDialog();
      } })
    );
    return;
  }

  const keyBox = el('div', { class: `sync-key${showKey ? '' : ' masked'}`, text: showKey ? sync.phrase : '•••••-•••••-•••••-•••••-•••••' });
  fillKids(body, 
    last,
    el('div', {}, el('p', { class: 'sync-status', text: 'Your sync key — enter it on your other devices:' })),
    keyBox,
    sync.fresh ? el('p', { class: 'sync-warn', text: '⚠️ Save this key somewhere safe (a password manager or a photo). Without it your synced data can\'t be recovered — not even by the app.' }) : null,
    el('div', { class: 'sync-row' },
      el('button', { class: 'btn', text: showKey ? 'Hide key' : 'Show key', onclick: () => { showKey = !showKey; renderSyncDialog(); } }),
      el('button', { class: 'btn', text: 'Copy key', onclick: async () => {
        try { await navigator.clipboard.writeText(sync.phrase); toast('Sync key copied', { ms: 2500 }); } catch { showKey = true; renderSyncDialog(); }
      } }),
      syncBtn
    ),
    el('button', { class: 'link-btn danger-link', text: 'Turn off sync on this device', onclick: () => {
      if (!confirm('Stop syncing this device? Your data stays here and in your sync storage; you can reconnect later with your key.')) return;
      signOutLocally(); syncView = 'signin'; renderSyncDialog();
    } })
  );
}

// The original sync-key option, kept for anyone already using it.
function renderKeyJoin(body, status, say) {
  const input = el('input', { type: 'text', placeholder: 'XXXXX-XXXXX-XXXXX-XXXXX-XXXXX', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Sync key' });
  const connect = el('button', { class: 'btn primary', text: 'Connect', onclick: async () => {
    const phrase = formatPhrase(input.value);
    if (cleanPhrase(phrase).length !== 25) return say('A sync key has 25 letters and numbers.', 'err');
    say('Checking…');
    try {
      syncCrypto = await deriveSyncCrypto(phrase);
      const remote = await fetchVault();
      if (!remote) { syncCrypto = null; return say('No data found for that key. Check it and try again.', 'err'); }
      await joinSync({ mode: 'key', phrase });
      toast('Connected — this device is now synced ☁');
      renderSyncDialog();
    } catch (err) {
      syncCrypto = null;
      say(err.name === 'OperationError' ? "That key doesn't match the saved data." : `Couldn't connect (${err.message || err}).`, 'err');
    }
  } });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') connect.click(); });
  fillKids(body, 
    el('p', { text: 'A sync key keeps your data end-to-end encrypted with no account. Enter a key from another device, or create a new one.' }),
    el('div', { class: 'sync-row' }, input, connect),
    status,
    el('button', { class: 'btn', text: 'Create a new sync key', onclick: async () => {
      sync = { mode: 'key', phrase: newSyncPhrase(), version: 0, lastSync: 0, fresh: true };
      syncCrypto = null;
      saveSyncConfig();
      showKey = true;
      renderSyncDialog();
      await syncNow();
    } }),
    el('button', { class: 'link-btn', text: '← Sign in with email instead', onclick: () => { syncView = 'signin'; renderSyncDialog(); } })
  );
}

$('#sync-btn').addEventListener('click', () => {
  if (sync?.fresh && sync.lastSync) { /* keep the warning until the dialog is closed once */ }
  renderSyncDialog();
  syncDialog.showModal();
});
$('#sync-close').addEventListener('click', () => syncDialog.close());
syncDialog.addEventListener('close', () => {
  if (sync?.fresh && sync.lastSync) { delete sync.fresh; saveSyncConfig(); }
  showKey = false;
});
syncDialog.addEventListener('click', (e) => { if (e.target === syncDialog) syncDialog.close(); });

// Sync when the app opens, when you come back to it, when the network
// returns, and every minute while it's open.
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSync(500); });
window.addEventListener('online', () => scheduleSync(500));
setInterval(() => { if (!document.hidden) syncNow(); }, 60_000);
if (sync) { setSyncStatus('idle', ''); scheduleSync(300); }
adoptSessionFromLink();
window.addEventListener('hashchange', adoptSessionFromLink);

// ---------------------------------------------------------------------------
// Leaderboard: today's lock-in time and commitment for everyone signed in.
// Only a chosen display name and today's numbers are shared — never emails.

const board = { rows: [], fetchedAt: 0, name: null, hidden: false, error: '', busy: false, menu: false, editing: false, lastWorking: null };
const BOARD_STALE_MS = 3 * 60_000; // a "studying now" flag older than this is ignored

const boardEl = $('#board');
const signedIn = () => sync?.mode === 'account' && !!sync.session;

function myStats(now = Date.now()) {
  const today = dayKey(now);
  return { p_day: today, p_work: Math.min(86_400_000, Math.round(dayWork(today))), p_commitment: Math.min(86_400_000, state.commitments[today] || 0), p_working: !!anyWorking(now) };
}

async function publishStats(extra = {}) {
  const rows = await accountFetch('rpc/publish_stats', { method: 'POST', body: JSON.stringify({ ...myStats(), ...extra }) });
  const me = Array.isArray(rows) ? rows[0] : null;
  board.name = me ? me.display_name : '';
  board.hidden = !!me?.hidden;
  board.lastWorking = myStats().p_working;
}

async function fetchBoard() {
  const today = dayKey(Date.now());
  board.rows = await accountFetch(`leaderboard?select=display_name,work_ms,commitment_ms,working,updated_at&day=eq.${today}&order=work_ms.desc&limit=100`);
  board.fetchedAt = Date.now();
}

async function refreshBoard() {
  if (!signedIn()) { board.name = null; board.rows = []; renderBoard(); return; }
  if (board.busy) return;
  board.busy = true;
  try {
    await publishStats();
    if (board.name) await fetchBoard();
    board.error = '';
  } catch (err) {
    if (err instanceof SignedOut) signOutLocally('Signed out — sign in again to keep syncing');
    else board.error = navigator.onLine === false ? 'Offline — showing the last update' : "Couldn't load the leaderboard. Retrying soon.";
  } finally {
    board.busy = false;
    renderBoard();
  }
}

/** The numbers to show for a row right now (your own row uses this device's live numbers). */
function liveRow(r, now = Date.now()) {
  if (r.display_name === board.name) {
    const s = myStats(now);
    return { name: r.display_name, work: s.p_work, commitment: s.p_commitment, working: s.p_working, me: true };
  }
  const fresh = now - new Date(r.updated_at).getTime() < BOARD_STALE_MS + (now - board.fetchedAt);
  const working = r.working && fresh;
  const extra = working ? Math.min(BOARD_STALE_MS, now - board.fetchedAt) : 0;
  return { name: r.display_name, work: Math.min(86_400_000, Number(r.work_ms) + extra), commitment: Number(r.commitment_ms), working, me: false };
}

function renderBoard() {
  if (!boardEl) return;
  const head = (...extra) => el('div', { class: 'board-head' }, el('h2', { text: '🏆 Today' }), ...extra);
  const openSync = () => { syncView = 'signin'; renderSyncDialog(); syncDialog.showModal(); };

  if (!signedIn()) {
    fillKids(boardEl, head(),
      el('p', { class: 'board-note', text: sync?.mode === 'key' ? 'The leaderboard needs an account. Sign in with email to join.' : 'See how everyone\'s studying today and compete with friends.' }),
      el('button', { class: 'btn primary', text: sync?.mode === 'key' ? 'Sign in with email' : 'Sign in to join', onclick: openSync }));
    return;
  }
  if (board.name === null) {
    fillKids(boardEl, head(), el('p', { class: 'board-note', text: board.error || 'Loading…' }));
    return;
  }
  if (!board.name || board.editing) {
    const input = el('input', { type: 'text', maxlength: '24', placeholder: 'e.g. Hamza', 'aria-label': 'Display name', value: board.name || '' });
    const status = el('p', { class: 'board-note err', role: 'status' });
    const join = el('button', { class: 'btn primary', text: board.name ? 'Save' : 'Join', onclick: async () => {
      const name = input.value.trim().replace(/\s+/g, ' ');
      if (name.length < 2) { status.textContent = 'Use 2 to 24 characters.'; return; }
      join.disabled = true;
      try {
        await publishStats({ p_name: name });
        board.editing = false;
        await fetchBoard();
        renderBoard();
      } catch (err) {
        join.disabled = false;
        status.textContent = /409/.test(err.message) ? 'That name is taken — try another.' : /400/.test(err.message) ? 'Use 2 to 24 characters.' : "Couldn't save. Check your connection.";
      }
    } });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') join.click(); if (e.key === 'Escape' && board.name) { board.editing = false; renderBoard(); } });
    fillKids(boardEl, head(),
      el('p', { class: 'board-note', text: board.name ? 'Change your leaderboard name:' : 'Pick a name for the leaderboard. Others see this name with today\'s lock-in time and commitment — never your email.' }),
      el('div', { class: 'sync-row' }, input, join),
      status,
      board.name ? el('button', { class: 'link-btn', text: 'Cancel', onclick: () => { board.editing = false; renderBoard(); } }) : null);
    return;
  }

  const now = Date.now();
  let rows = board.rows.map((r) => liveRow(r, now));
  if (!rows.some((r) => r.me)) rows.push(liveRow({ display_name: board.name }, now));
  rows.sort((a, b) => b.work - a.work);
  const medal = ['🥇', '🥈', '🥉'];
  const menuBtn = el('button', { class: 'btn ghost board-menu-btn', 'aria-label': 'Leaderboard options', 'aria-expanded': String(board.menu), text: '⋯', onclick: () => { board.menu = !board.menu; renderBoard(); } });
  fillKids(boardEl, 
    head(el('span', { class: 'board-count', text: `${rows.length} ${rows.length === 1 ? 'person' : 'people'}` }), menuBtn),
    board.menu ? el('div', { class: 'board-menu' },
      el('button', { class: 'btn', text: 'Change name', onclick: () => { board.menu = false; board.editing = true; renderBoard(); } }),
      el('button', { class: 'btn', text: board.hidden ? 'Show me to others' : 'Hide me from others', onclick: async () => {
        board.menu = false;
        try { await publishStats({ p_hidden: !board.hidden }); toast(board.hidden ? 'You\'re hidden from the leaderboard' : 'You\'re back on the leaderboard', { ms: 2500 }); } catch { toast("Couldn't change that. Check your connection."); }
        renderBoard();
      } })) : null,
    board.hidden ? el('p', { class: 'board-note', text: '🙈 You\'re hidden — only you can see your row.' }) : null,
    el('ol', { class: 'board-list' }, rows.map((r, i) => {
      const pct = r.commitment ? Math.min(100, (r.work / r.commitment) * 100) : 0;
      const met = r.commitment && r.work >= r.commitment;
      return el('li', { class: `board-row${r.me ? ' me' : ''}${met ? ' met' : ''}`, 'data-name': r.name },
        el('span', { class: 'board-rank', text: medal[i] || String(i + 1) }),
        el('div', { class: 'board-who' },
          el('div', { class: 'board-name' }, r.working ? el('span', { class: 'board-live', title: 'Studying now' }) : null, el('span', { text: r.name }), r.me ? el('small', { text: 'you' }) : null),
          el('div', { class: 'board-bar', title: r.commitment ? `${Math.round(pct)}% of ${fmtHM(r.commitment)}` : 'No commitment today' }, el('i', { style: `width:${pct}%` })),
          el('div', { class: 'board-commit', text: r.commitment ? `${met ? '✓ ' : ''}Commitment ${fmtHM(r.commitment)}` : 'No commitment set' })),
        el('span', { class: 'board-time', 'data-live': '', text: fmtClock(r.work, { alwaysHours: true }) }));
    })),
    board.error ? el('p', { class: 'board-note err', text: board.error }) : null
  );
}

/** Keep the live numbers moving between refreshes. */
function tickBoard() {
  if (!boardEl || !board.name || board.editing || !signedIn()) return;
  const now = Date.now();
  const byName = new Map(board.rows.map((r) => [r.display_name, r]));
  for (const li of boardEl.querySelectorAll('.board-row')) {
    const r = liveRow(byName.get(li.dataset.name) || { display_name: li.dataset.name }, now);
    if (!r.working && !r.me) continue;
    li.querySelector('[data-live]').textContent = fmtClock(r.work, { alwaysHours: true });
    const pct = r.commitment ? Math.min(100, (r.work / r.commitment) * 100) : 0;
    li.querySelector('.board-bar i').style.width = `${pct}%`;
  }
  // Starting or stopping a timer updates everyone's view within a few seconds.
  const working = !!anyWorking(now);
  if (board.lastWorking !== null && working !== board.lastWorking) { board.lastWorking = working; setTimeout(refreshBoard, 1500); }
}

setInterval(tickBoard, 1000);
setInterval(() => { if (!document.hidden) refreshBoard(); }, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshBoard(); });
refreshBoard();

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  // updateViaCache 'none': always fetch sw.js fresh so new versions are noticed.
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    })
    .catch(() => {});
  // When a new version takes over, reload once so its files are used.
  // (Skipped while a timer runs; it is picked up on the next open.)
  if (navigator.serviceWorker.controller) {
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded || state.timers.some((t) => t.status === 'running')) return;
      reloaded = true;
      saveState();
      location.reload();
    });
  }
}
