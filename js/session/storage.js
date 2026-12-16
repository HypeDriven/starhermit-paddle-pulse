// Versioned, checksummed persistence (spec §6). Local-first; the host adapter
// can sync the same document shape to cloud save. Conflicts preserve both
// snapshots (primary + backup) rather than destroying data.
// Never stores credentials, tokens, or private chat.

import { hashObject } from '../rules/hash.js';

const PREFIX = 'paddlepulse:';
export const SETTINGS_VERSION = 1;
export const PROGRESS_VERSION = 1;

function memoryBackend() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function defaultBackend() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PREFIX + 'probe', '1');
      localStorage.removeItem(PREFIX + 'probe');
      return localStorage;
    }
  } catch {
    /* fall through to memory */
  }
  return memoryBackend();
}

export class Storage {
  constructor(backend = defaultBackend()) {
    this.backend = backend;
  }

  saveDoc(key, data) {
    const doc = { v: data.v ?? 1, updatedAt: Date.now(), data };
    doc.checksum = hashObject(doc.data);
    const full = PREFIX + key;
    try {
      const prev = this.backend.getItem(full);
      if (prev) this.backend.setItem(full + ':bak', prev); // preserve both
      this.backend.setItem(full, JSON.stringify(doc));
      return true;
    } catch {
      return false;
    }
  }

  loadDoc(key) {
    const full = PREFIX + key;
    const primary = this._read(full);
    if (primary) return primary;
    return this._read(full + ':bak'); // conflict/corruption fallback
  }

  _read(full) {
    try {
      const raw = this.backend.getItem(full);
      if (!raw) return null;
      const doc = JSON.parse(raw);
      if (!doc || typeof doc !== 'object' || doc.checksum !== hashObject(doc.data)) return null;
      return doc;
    } catch {
      return null;
    }
  }

  clear(key) {
    this.backend.removeItem(PREFIX + key);
    this.backend.removeItem(PREFIX + key + ':bak');
  }
}

// ---------------------------------------------------------------------------
// Settings (spec §6): accessibility, audio, graphics tier, tutorial
// completion, camera preference, rules options, control bindings.
// ---------------------------------------------------------------------------

export function defaultSettings() {
  return {
    v: SETTINGS_VERSION,
    displayName: 'Guest',
    language: 'auto', // 'auto' detects from navigator; otherwise a LOCALES tag
    privacy: { hiddenProfile: false },
    audio: { music: 0.7, effects: 0.9, ambience: 0.5, voice: 0.8, muted: false },
    // Graphics quality (render/gfx.js): preset 'auto' | low | balanced | high |
    // ultra, per-category overrides ('preset' = follow the preset), render
    // scale multiplier, adaptive resolution and frame-rate readout.
    graphics: { preset: 'auto', render_scale: 1, adaptive: true, show_fps: false, trails: true },
    camera: { view: 'broadcast' }, // 'broadcast' | 'behind'
    accessibility: {
      reducedMotion: false,
      highContrast: false,
      palette: 'none', // none|deuteranopia|protanopia|tritanopia|high-contrast
      textScale: 1,
      leftHanded: false,
      holdVsToggle: 'hold',
      timingAssist: false, // widened paddle in solo play (declared assist)
      haptics: true,
      captions: true,
    },
    controls: {
      keys: { left: 'ArrowLeft', right: 'ArrowRight', serve: 'Space', chop: 'KeyZ', smash: 'KeyX', parry: 'KeyV', over: 'KeyB', lungeleft: 'KeyQ', lungeright: 'KeyE', pause: 'Escape', undo: 'KeyU', camera: 'KeyC', hint: 'KeyH' },
      gamepad: { moveAxis: 0, serve: 0, pause: 9, altLeft: 14, altRight: 15 },
    },
    tutorialDone: {},
    solo: { difficulty: 'steady', handling: 'standard', drill: { speed: 'steady', bumpers: 0, shot: 'center' } },
  };
}

export function migrateSettings(s) {
  const d = defaultSettings();
  if (!s || typeof s !== 'object') return d;
  const merged = { ...d, ...s };
  for (const k of ['audio', 'graphics', 'camera', 'accessibility', 'controls', 'privacy', 'solo']) {
    merged[k] = { ...d[k], ...(s[k] || {}) };
  }
  merged.solo.drill = { ...d.solo.drill, ...((s.solo || {}).drill || {}) };
  merged.controls.keys = { ...d.controls.keys, ...((s.controls || {}).keys || {}) };
  merged.controls.gamepad = { ...d.controls.gamepad, ...((s.controls || {}).gamepad || {}) };
  // v1 builds stored a single `tier` (auto|low|medium|high) and an unused bloom flag.
  const oldTier = (s.graphics || {}).tier;
  if (oldTier !== undefined) {
    if (!(s.graphics || {}).preset) merged.graphics.preset = { low: 'low', medium: 'balanced', high: 'high' }[oldTier] || 'auto';
    delete merged.graphics.tier;
    delete merged.graphics.bloom;
  }
  merged.tutorialDone = { ...(s.tutorialDone || {}) };
  merged.v = SETTINGS_VERSION;
  return merged;
}

// ---------------------------------------------------------------------------
// Progress: journey stars, challenges, dailies, achievements, streaks,
// mastery track, long-term counters.
// ---------------------------------------------------------------------------

export function defaultProgress() {
  return {
    v: PROGRESS_VERSION,
    journey: {}, // id -> { stars, bestConceded, wins }
    challenges: {}, // id -> { cleared, best }
    dailies: {}, // date -> { won, score, duration, seed, rulesetVersion }
    achievements: {}, // key -> { at, progress }
    cups: {}, // cup id -> { round: rounds cleared, won }
    streak: { current: 0, best: 0 },
    totals: { matches: 0, wins: 0, angledHits: 0, masteryCleared: 0 },
    leaderboards: { daily: {}, local: [] }, // local entries: validated below
    rating: { mu: 25, rd: 8, matches: 0 }, // display-only; server-authoritative when hosted
  };
}

export function migrateProgress(p) {
  const d = defaultProgress();
  if (!p || typeof p !== 'object') return d;
  const merged = { ...d, ...p };
  for (const k of ['journey', 'challenges', 'dailies', 'achievements', 'leaderboards', 'cups']) {
    merged[k] = { ...d[k], ...(p[k] || {}) };
  }
  merged.streak = { ...d.streak, ...(p.streak || {}) };
  merged.totals = { ...d.totals, ...(p.totals || {}) };
  merged.rating = { ...d.rating, ...(p.rating || {}) };
  merged.v = PROGRESS_VERSION;
  return merged;
}

// Merge two progress documents (cloud vs this device): nothing either side
// earned is dropped. Journey stars and wins, challenge clears, streak bests and
// totals take the larger value; dailies keep the first result recorded for a
// date (this device's when both have one); achievements keep the earliest
// unlock and the larger progress; local and daily boards are unioned.
export function mergeProgress(remote, local) {
  const a = migrateProgress(JSON.parse(JSON.stringify(remote || {})));
  const b = migrateProgress(JSON.parse(JSON.stringify(local || {})));
  const out = defaultProgress();
  for (const id of new Set([...Object.keys(a.journey), ...Object.keys(b.journey)])) {
    const x = a.journey[id] || {}, y = b.journey[id] || {};
    out.journey[id] = { ...x, ...y, stars: Math.max(x.stars || 0, y.stars || 0), wins: Math.max(x.wins || 0, y.wins || 0) };
  }
  for (const id of new Set([...Object.keys(a.challenges), ...Object.keys(b.challenges)])) {
    const x = a.challenges[id], y = b.challenges[id];
    out.challenges[id] = y?.cleared ? y : x?.cleared ? x : (y || x);
  }
  for (const id of new Set([...Object.keys(a.cups), ...Object.keys(b.cups)])) {
    const x = a.cups[id] || {}, y = b.cups[id] || {};
    out.cups[id] = { round: Math.max(x.round || 0, y.round || 0), won: Boolean(x.won || y.won) };
  }
  out.dailies = { ...a.dailies, ...b.dailies };
  for (const key of new Set([...Object.keys(a.achievements), ...Object.keys(b.achievements)])) {
    const x = a.achievements[key] || {}, y = b.achievements[key] || {};
    const at = [x.at, y.at].filter(Boolean).sort()[0] || null;
    out.achievements[key] = { at, progress: Math.max(x.progress || 0, y.progress || 0) };
  }
  out.streak = { current: Math.max(a.streak.current, b.streak.current), best: Math.max(a.streak.best, b.streak.best) };
  for (const k of new Set([...Object.keys(a.totals), ...Object.keys(b.totals)])) out.totals[k] = Math.max(a.totals[k] || 0, b.totals[k] || 0);
  const byScore = (p, q) => q.score - p.score || p.duration - q.duration;
  const daily = {};
  for (const date of new Set([...Object.keys(a.leaderboards.daily || {}), ...Object.keys(b.leaderboards.daily || {})])) {
    const seen = new Set();
    daily[date] = [...(b.leaderboards.daily[date] || []), ...(a.leaderboards.daily[date] || [])]
      .filter((e) => { const k = `${e.name}|${e.score}|${e.duration}|${e.seed}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort(byScore).slice(0, 20);
  }
  const byName = new Map();
  for (const e of [...(a.leaderboards.local || []), ...(b.leaderboards.local || [])]) {
    const prev = byName.get(e.name);
    byName.set(e.name, prev ? { ...e, score: Math.max(prev.score, e.score), duration: Math.min(prev.duration, e.duration) } : { ...e });
  }
  out.leaderboards = { daily, local: [...byName.values()].sort(byScore).slice(0, 20) };
  out.rating = (b.rating.matches || 0) >= (a.rating.matches || 0) ? b.rating : a.rating;
  return out;
}

// Leaderboard submission validation (spec §6): reject impossible or
// stale-version scores; every entry carries ruleset, version, seed, assists,
// and duration.
export function validateLeaderboardEntry(entry, { targetScore = 99 } = {}) {
  if (!entry || typeof entry !== 'object') return { ok: false, reason: 'malformed' };
  if (!Number.isInteger(entry.score) || entry.score < 0 || entry.score > targetScore) {
    return { ok: false, reason: 'impossible-score' };
  }
  if (!Number.isFinite(entry.duration) || entry.duration < 5 || entry.duration > 36000) {
    return { ok: false, reason: 'impossible-duration' };
  }
  if (entry.rulesetVersion == null || entry.rulesetVersion < 1) return { ok: false, reason: 'stale-version' };
  if (!Number.isInteger(entry.seed)) return { ok: false, reason: 'bad-seed' };
  return { ok: true };
}
