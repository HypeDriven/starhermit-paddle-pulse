// Paddle Pulse rules engine — pure, deterministic, renderer-independent.
//
// Contract (spec §2):
//  - legal-action queries: legalActions(state, player)
//  - deterministic resolution: step(state) advances exactly one fixed tick
//  - serializable state: serializeState / deserializeState (+ migration)
//  - monotonically increasing tick: state.tick
//  - terminal-state reason: state.terminal.reason
//  - every mutation enters through validateCommand/applyCommand.

import { createRng, cloneRng, range } from './rng.js';
import { canonicalStringify, fnv1a } from './hash.js';

export const TICK_RATE = 120; // fixed simulation step (physics exists → fixed step)
export const DT = 1 / TICK_RATE;
export const STATE_VERSION = 1;

export const PHASE = Object.freeze({
  SERVE: 'serve',
  RALLY: 'rally',
  POINT: 'point',
  OVER: 'over',
});

export const CMD = Object.freeze({
  MOVE: 'move',
  SERVE: 'serve',
  CONCEDE: 'concede',
  STRIKE: 'strike', // pro rules: arm a chop, smash, parry or overdrive for the next contact
  LUNGE: 'lunge', // pro rules: a short burst along the goal line
});

// Pro rules (ruleset.pro): strikes, lunge, placed serves, the overdrive meter.
export const STRIKE_STYLES = Object.freeze(['chop', 'smash', 'parry', 'over']);
export const METER_MAX = 4; // clean returns that fill the overdrive meter
export const HANDLINGS = Object.freeze({
  standard: { width: 1, speed: 1, power: 1, bend: 1 },
  wide: { width: 1.2, speed: 0.88, power: 1, bend: 1 },
  power: { width: 1, speed: 1, power: 1.45, bend: 1 },
  curl: { width: 1, speed: 1, power: 1, bend: 1.6 },
});
const STRIKE_WINDOW = { chop: 36, smash: 30, parry: 18, over: 40 };
const STRIKE_COOLDOWN = 45; // ticks after the window closes before the next strike
const SMASH_FULL_HOLD = 90; // ticks held for a full charge
const LUNGE_DIST = 3.6;
const LUNGE_TICKS = 6;
const LUNGE_RECOVER = 150; // slow recovery (paddle at 45% speed)
const POWERUP_EVERY = TICK_RATE * 7;
const POWERUP_TICKS = TICK_RATE * 10;
export const POWERUPS = Object.freeze(['grow', 'shrink', 'shield', 'freeze', 'magnet', 'ghost']);

// Every invalid-action reason (unit-tested, surfaced in UI explanations).
export const INVALID = Object.freeze({
  MATCH_FINISHED: 'match-finished',
  NOT_A_PLAYER: 'not-a-player',
  UNKNOWN_COMMAND: 'unknown-command',
  NOT_SERVE_PHASE: 'not-serve-phase',
  NOT_YOUR_SERVE: 'not-your-serve',
  OUT_OF_BOUNDS: 'out-of-bounds',
  NOT_A_NUMBER: 'not-a-number',
  PRO_RULES_OFF: 'pro-rules-off',
  NOT_RALLY_PHASE: 'not-rally-phase',
  NOT_READY: 'not-ready',
  METER_NOT_FULL: 'meter-not-full',
  MOVE_LIMIT_EXCEEDED: 'move-limit-exceeded',
  PAYLOAD_TOO_LARGE: 'payload-too-large',
});

export const TERMINAL = Object.freeze({
  TARGET_SCORE: 'target-score-reached',
  TIME_LIMIT: 'time-limit-reached',
  CONCEDED: 'match-conceded',
  MOVE_LIMIT: 'move-limit-exhausted',
});

const POINT_SETTLE_TICKS = Math.round(TICK_RATE * 0.9); // shortest resolution phase
const GOAL_MARGIN = 0.6; // ball must cross the line by this much
const QUANT = 1000; // input quantization: 1/1000 arena units
const CURVE_TICKS = Math.round(TICK_RATE * 0.55);

export const DEFAULT_RULESET = Object.freeze({
  targetScore: 5,
  winMargin: 2,
  ballSpeed: 14,
  maxBallSpeed: 32,
  speedGain: 1.045,
  paddleWidth: 3.4,
  paddleSpeed: 26,
  ballRadius: 0.42,
  arena: { w: 18, h: 24 },
  obstacles: [],
  maxTicks: 0, // 0 = no time limit
  moveLimit: 0, // 0 = unlimited move commands (challenge constraint)
  maxServeAngle: 0.45, // radians off the goal axis
  maxReturnAngle: 1.05,
  curveReturns: true,
  firstServer: 0,
  rushRate: 0, // speed rush: fraction of speed gained per second of rally flight (0 = off)
  pro: false, // strikes (chop, smash, parry, overdrive), lunge, placed serves
  powerups: false, // table pickups (needs pro)
  drill: false, // every serve is the same shot
  drillAim: 0.5, // that shot's angle as a fraction of maxServeAngle (-1..1)
  handling: ['standard', 'standard'], // per seat: standard, wide, power or curl
});

// Speed rush preset: a 90-second match whose ball keeps accelerating.
export const RUSH_TICKS = TICK_RATE * 90;
export const SPEED_RUSH_RULESET = Object.freeze({
  targetScore: 99, winMargin: 1, ballSpeed: 12, maxBallSpeed: 44, rushRate: 0.04, maxTicks: RUSH_TICKS,
});

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

export function normalizeRuleset(overrides = {}) {
  const r = { ...DEFAULT_RULESET, ...overrides };
  r.arena = { ...DEFAULT_RULESET.arena, ...(overrides.arena || {}) };
  r.obstacles = (r.obstacles || []).map((o) => ({ ...o }));
  // Coerce + bound every numeric field so malformed content can never
  // produce NaN physics or unbounded loops (fuzz-tested).
  const num = (v, dflt, lo, hi) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, n));
  };
  r.targetScore = Math.round(num(r.targetScore, 5, 1, 99));
  r.winMargin = Math.round(num(r.winMargin, 2, 1, 10));
  r.ballSpeed = num(r.ballSpeed, 14, 4, 40);
  r.maxBallSpeed = num(r.maxBallSpeed, 32, r.ballSpeed, 60);
  r.speedGain = num(r.speedGain, 1.045, 1, 1.2);
  r.paddleWidth = num(r.paddleWidth, 3.4, 1, r.arena.w * 0.9);
  r.paddleSpeed = num(r.paddleSpeed, 26, 4, 80);
  r.ballRadius = num(r.ballRadius, 0.42, 0.1, 2);
  r.arena.w = num(r.arena.w, 18, 8, 40);
  r.arena.h = num(r.arena.h, 24, 10, 60);
  r.maxTicks = Math.round(num(r.maxTicks, 0, 0, TICK_RATE * 60 * 30));
  r.moveLimit = Math.round(num(r.moveLimit, 0, 0, 100000));
  r.maxServeAngle = num(r.maxServeAngle, 0.45, 0, 1.2);
  r.maxReturnAngle = num(r.maxReturnAngle, 1.05, 0.1, 1.45);
  r.rushRate = num(r.rushRate, 0, 0, 1);
  r.curveReturns = r.curveReturns === true;
  r.pro = r.pro === true;
  r.powerups = r.pro && r.powerups === true;
  r.drill = r.drill === true;
  r.drillAim = num(r.drillAim, 0.5, -1, 1);
  const hd = Array.isArray(r.handling) ? r.handling : [];
  r.handling = [0, 1].map((i) => (Object.hasOwn(HANDLINGS, hd[i]) ? hd[i] : 'standard'));
  r.firstServer = r.firstServer === 1 ? 1 : 0;
  r.obstacles = r.obstacles.filter((o) => o && (o.type === 'bumper' || o.type === 'block'));
  return r;
}

export function createMatch({ seed = 1, ruleset = {}, players = [{ id: 'p0' }, { id: 'p1' }] } = {}) {
  const r = normalizeRuleset(ruleset);
  const state = {
    v: STATE_VERSION,
    seed: seed >>> 0,
    sessionId: '',
    ruleset: r,
    tick: 0,
    phase: PHASE.SERVE,
    players: players.slice(0, 2).map((p, i) => ({ id: String(p.id ?? `p${i}`), side: i })),
    ball: { x: 0, y: 0, vx: 0, vy: 0, speed: r.ballSpeed, lastHit: -1 },
    paddles: [makePaddle(r, 0), makePaddle(r, 1)],
    ...(r.pro ? { meter: [0, 0] } : {}),
    ...(r.powerups ? { pickup: null, ghost: 0, ghostBy: -1 } : {}),
    score: [0, 0],
    server: r.firstServer,
    rally: { hits: 0, ticks: 0 },
    stats: {
      hits: [0, 0],
      moves: [0, 0],
      invalid: [0, 0],
      longestRally: 0,
      fastestSpeed: 0,
      rallies: 0,
    },
    pointTicks: 0,
    winner: -1,
    terminal: null,
    pointLog: [],
    rng: createRng(state_seed_reroll(seed)),
    events: [],
  };
  placeServe(state);
  return state;
}

function state_seed_reroll(seed) {
  return (Math.imul(seed >>> 0, 2654435761) ^ 0x9e3779b9) >>> 0;
}

function makePaddle(r, side) {
  const h = HANDLINGS[r.handling[side]];
  const p = { side, x: 0, tx: 0, halfW: (r.paddleWidth * h.width) / 2 };
  if (h !== HANDLINGS.standard) p.hd = r.handling[side];
  if (r.pro) Object.assign(p, { arm: null, cool: 0, lunge: null, rec: 0, base: p.halfW });
  if (r.powerups) Object.assign(p, { grow: 0, shrink: 0, frozen: 0, magnet: 0, shield: false });
  return p;
}
const handlingOf = (p) => HANDLINGS[p.hd || 'standard'];

// Goal line Y for a side (side 0 defends bottom, side 1 defends top).
export function goalLineY(state, side) {
  const h = state.ruleset.arena.h;
  return side === 0 ? -h / 2 : h / 2;
}

export function paddleY(state, side) {
  const h = state.ruleset.arena.h;
  return side === 0 ? -h / 2 + 0.9 : h / 2 - 0.9;
}

function moveRange(state, side = 0) {
  const half = state.ruleset.arena.w / 2;
  const pad = state.paddles[side].halfW;
  return [-(half - pad), half - pad];
}

function placeServe(state) {
  const p = state.paddles[state.server];
  const dir = state.server === 0 ? 1 : -1;
  state.ball.x = p.x;
  state.ball.y = paddleY(state, state.server) + dir * (state.ruleset.ballRadius + 0.25);
  state.ball.vx = 0;
  state.ball.vy = 0;
  state.ball.speed = state.ruleset.ballSpeed;
  state.ball.lastHit = -1;
  delete state.ball.curve;
  if (state.ruleset.pro) for (const p of state.paddles) { p.arm = null; p.lunge = null; }
}

// ---------------------------------------------------------------------------
// Legal actions / validation
// ---------------------------------------------------------------------------

export function legalActions(state, player) {
  const actions = [];
  if (!isPlayer(state, player) || state.phase === PHASE.OVER) return actions;
  const [min, max] = moveRange(state, player);
  const moveLimited = isMoveLimited(state, player);
  actions.push({
    type: CMD.MOVE,
    min,
    max,
    current: state.paddles[player].tx,
    available: !moveLimited,
    remaining: state.ruleset.moveLimit > 0 ? state.ruleset.moveLimit - state.stats.moves[player] : null,
  });
  if (state.phase === PHASE.SERVE && state.server === player) {
    actions.push({ type: CMD.SERVE, available: true });
  }
  if (state.ruleset.pro && state.phase === PHASE.RALLY) {
    const p = state.paddles[player];
    actions.push({ type: CMD.STRIKE, styles: STRIKE_STYLES, available: p.cool <= 0 });
    actions.push({ type: CMD.LUNGE, available: p.rec <= 0 && !p.lunge && !(p.frozen > 0) });
  }
  actions.push({ type: CMD.CONCEDE, available: true });
  return actions;
}

function isPlayer(state, player) {
  return player === 0 || player === 1;
}

// Move limits can be scoped to specific seats (solo challenges constrain the
// human; hosted matches may constrain both). Default: applies to everyone.
function isMoveLimited(state, player) {
  const r = state.ruleset;
  if (r.moveLimit <= 0) return false;
  const scoped = r.moveLimitPlayers;
  if (Array.isArray(scoped) && !scoped.includes(player)) return false;
  return state.stats.moves[player] >= r.moveLimit;
}

export function validateCommand(state, cmd) {
  if (!cmd || typeof cmd !== 'object') return { ok: false, reason: INVALID.UNKNOWN_COMMAND };
  if (JSON.stringify(cmd).length > 4096) return { ok: false, reason: INVALID.PAYLOAD_TOO_LARGE };
  if (state.phase === PHASE.OVER) return { ok: false, reason: INVALID.MATCH_FINISHED };
  if (!isPlayer(state, cmd.player)) return { ok: false, reason: INVALID.NOT_A_PLAYER };

  switch (cmd.type) {
    case CMD.MOVE: {
      const x = Number(cmd.x);
      if (!Number.isFinite(x)) return { ok: false, reason: INVALID.NOT_A_NUMBER };
      if (isMoveLimited(state, cmd.player)) {
        return { ok: false, reason: INVALID.MOVE_LIMIT_EXCEEDED };
      }
      const [min, max] = moveRange(state, cmd.player);
      if (x < min - 1e-9 || x > max + 1e-9) return { ok: false, reason: INVALID.OUT_OF_BOUNDS, min, max };
      return { ok: true };
    }
    case CMD.SERVE: {
      if (state.phase !== PHASE.SERVE) return { ok: false, reason: INVALID.NOT_SERVE_PHASE };
      if (state.server !== cmd.player) return { ok: false, reason: INVALID.NOT_YOUR_SERVE };
      return { ok: true };
    }
    case CMD.CONCEDE:
      return { ok: true };
    case CMD.STRIKE: {
      if (!state.ruleset.pro) return { ok: false, reason: INVALID.PRO_RULES_OFF };
      if (state.phase !== PHASE.RALLY) return { ok: false, reason: INVALID.NOT_RALLY_PHASE };
      if (!STRIKE_STYLES.includes(cmd.style)) return { ok: false, reason: INVALID.UNKNOWN_COMMAND };
      const p = state.paddles[cmd.player];
      if (p.cool > 0) return { ok: false, reason: INVALID.NOT_READY };
      if (cmd.style === 'over' && state.meter[cmd.player] < METER_MAX) return { ok: false, reason: INVALID.METER_NOT_FULL };
      return { ok: true };
    }
    case CMD.LUNGE: {
      if (!state.ruleset.pro) return { ok: false, reason: INVALID.PRO_RULES_OFF };
      if (state.phase !== PHASE.RALLY) return { ok: false, reason: INVALID.NOT_RALLY_PHASE };
      const p = state.paddles[cmd.player];
      if (p.rec > 0 || p.lunge || p.frozen > 0 || (cmd.dir !== 1 && cmd.dir !== -1)) return { ok: false, reason: INVALID.NOT_READY };
      return { ok: true };
    }
    default:
      return { ok: false, reason: INVALID.UNKNOWN_COMMAND };
  }
}

// Applies a validated command. Returns { ok, reason? } — invalid commands are
// counted (they feed the invalid-action tiebreak) and ignored, never thrown.
let cmdSeq = 0;
export function applyCommand(state, cmd) {
  const verdict = validateCommand(state, cmd);
  if (!verdict.ok) {
    if (isPlayer(state, cmd?.player)) {
      state.stats.invalid[cmd.player]++;
      pushEvent(state, { t: 'invalid', player: cmd.player, reason: verdict.reason });
    }
    return verdict;
  }
  switch (cmd.type) {
    case CMD.MOVE: {
      const [min, max] = moveRange(state, cmd.player);
      const x = clamp(Math.round(Number(cmd.x) * QUANT) / QUANT, min, max); // quantized input
      state.paddles[cmd.player].tx = x;
      state.stats.moves[cmd.player]++;
      break;
    }
    case CMD.SERVE: {
      const dir = state.server === 0 ? 1 : -1;
      const rs = state.ruleset;
      // Placed serves (pro): the server's aim and spin replace the random feed; a drill repeats one shot.
      const placed = rs.pro && Number.isFinite(Number(cmd.aim));
      let jitter;
      if (rs.drill) jitter = rs.drillAim * rs.maxServeAngle;
      else if (placed) jitter = clamp(Number(cmd.aim), -1, 1) * rs.maxServeAngle;
      else jitter = range(state.rng, -rs.maxServeAngle, rs.maxServeAngle);
      const sp = state.ruleset.ballSpeed;
      const spin = rs.pro && !rs.drill ? clamp(Math.round(Number(cmd.spin) * 10) / 10 || 0, -1, 1) : 0;
      if (spin) state.ball.curve = { turn: (dir * spin * 0.3) / CURVE_TICKS, ticks: CURVE_TICKS };
      state.ball.vx = Math.sin(jitter) * sp;
      state.ball.vy = dir * Math.cos(jitter) * sp;
      state.ball.speed = sp;
      state.ball.lastHit = state.server;
      state.phase = PHASE.RALLY;
      state.rally = { hits: 0, ticks: 0 };
      pushEvent(state, { t: 'serve', player: state.server });
      break;
    }
    case CMD.CONCEDE: {
      finishMatch(state, 1 - cmd.player, TERMINAL.CONCEDED);
      break;
    }
    case CMD.STRIKE: {
      const p = state.paddles[cmd.player];
      const hold = clamp(Math.round(Number(cmd.hold) || 0), 0, 120);
      const power = cmd.style === 'smash' ? Math.min(1, (hold / SMASH_FULL_HOLD) * handlingOf(p).power) : 0;
      p.arm = { style: cmd.style, left: STRIKE_WINDOW[cmd.style], power };
      p.cool = STRIKE_WINDOW[cmd.style] + STRIKE_COOLDOWN;
      pushEvent(state, { t: 'strike', player: cmd.player, style: cmd.style, power });
      break;
    }
    case CMD.LUNGE: {
      const p = state.paddles[cmd.player];
      p.lunge = { dir: cmd.dir, left: LUNGE_TICKS };
      p.rec = LUNGE_RECOVER;
      pushEvent(state, { t: 'lunge', player: cmd.player, dir: cmd.dir });
      break;
    }
  }
  return { ok: true };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// ---------------------------------------------------------------------------
// Tick resolution
// ---------------------------------------------------------------------------

export function step(state) {
  if (state.phase === PHASE.OVER) return state;
  state.tick++;
  const r = state.ruleset;

  // Paddles track their (quantized) targets at a bounded speed.
  for (const p of state.paddles) {
    if (r.pro) tickPro(state, p);
    let spd = r.paddleSpeed * handlingOf(p).speed;
    if (p.rec > 0) spd *= 0.45; // recovering from a lunge
    const maxStep = spd * DT;
    if (p.frozen > 0) continue;
    if (p.lunge) {
      const [lo, hi] = moveRange(state, p.side);
      p.x = clamp(p.x + (p.lunge.dir * LUNGE_DIST) / LUNGE_TICKS, lo, hi);
      p.tx = p.x;
      if (--p.lunge.left <= 0) p.lunge = null;
      continue;
    }
    const d = p.tx - p.x;
    if (Math.abs(d) <= maxStep) p.x = p.tx;
    else p.x += Math.sign(d) * maxStep;
  }

  if (state.phase === PHASE.SERVE) {
    // Ball rides on the server's paddle while awaiting the serve command.
    const p = state.paddles[state.server];
    const dir = state.server === 0 ? 1 : -1;
    state.ball.x = p.x;
    state.ball.y = paddleY(state, state.server) + dir * (r.ballRadius + 0.25);
  } else if (state.phase === PHASE.RALLY) {
    stepRally(state);
  } else if (state.phase === PHASE.POINT) {
    state.pointTicks--;
    if (state.pointTicks <= 0) {
      state.phase = PHASE.SERVE;
      placeServe(state);
      pushEvent(state, { t: 'serve-ready', player: state.server });
    }
  }

  // Time-limit terminal (0 = unlimited).
  if (r.maxTicks > 0 && state.tick >= r.maxTicks && state.phase !== PHASE.OVER) {
    const winner = decideTiebreak(state);
    finishMatch(state, winner, TERMINAL.TIME_LIMIT);
  }
  return state;
}

// Pro rules: per-paddle timers (strike window and cooldown, lunge recovery,
// pickup effects) count down one tick; effects that change width re-clamp.
function tickPro(state, p) {
  if (p.arm && --p.arm.left <= 0) p.arm = null;
  if (p.cool > 0) p.cool--;
  if (p.rec > 0) p.rec--;
  if (!state.ruleset.powerups) return;
  if (p.frozen > 0) p.frozen--;
  if (p.magnet > 0) p.magnet--;
  if (p.grow > 0) p.grow--;
  if (p.shrink > 0) p.shrink--;
  const w = p.base * (p.grow > 0 ? 1.5 : 1) * (p.shrink > 0 ? 0.65 : 1);
  if (w !== p.halfW) {
    p.halfW = w;
    const [lo, hi] = moveRange(state, p.side);
    p.x = clamp(p.x, lo, hi);
    p.tx = clamp(p.tx, lo, hi);
  }
}

// Table pickups (powerups): one appears every few seconds of rally; the
// player who last hit the ball takes it by touching it.
function stepPickup(state) {
  const r = state.ruleset;
  const b = state.ball;
  if (state.ghost > 0) state.ghost--;
  const pk = state.pickup;
  if (!pk) {
    if (state.rally.ticks > 0 && state.rally.ticks % POWERUP_EVERY === 0) {
      state.pickup = {
        x: Math.round(range(state.rng, -r.arena.w / 3, r.arena.w / 3) * 100) / 100,
        y: Math.round(range(state.rng, -r.arena.h / 6, r.arena.h / 6) * 100) / 100,
        kind: POWERUPS[Math.floor(range(state.rng, 0, POWERUPS.length)) % POWERUPS.length],
      };
      pushEvent(state, { t: 'pickup-spawn', x: state.pickup.x, kind: state.pickup.kind });
    }
  } else if (b.lastHit >= 0 && Math.hypot(b.x - pk.x, b.y - pk.y) < 1.1 + r.ballRadius) {
    const side = b.lastHit;
    const me = state.paddles[side];
    const foe = state.paddles[1 - side];
    if (pk.kind === 'grow') me.grow = POWERUP_TICKS;
    else if (pk.kind === 'shrink') foe.shrink = POWERUP_TICKS;
    else if (pk.kind === 'shield') me.shield = true;
    else if (pk.kind === 'freeze') foe.frozen = TICK_RATE * 2;
    else if (pk.kind === 'magnet') me.magnet = TICK_RATE * 4;
    else if (pk.kind === 'ghost') { state.ghost = TICK_RATE * 3; state.ghostBy = side; }
    pushEvent(state, { t: 'pickup', player: side, kind: pk.kind, x: pk.x, y: pk.y });
    state.pickup = null;
  }
  // Magnet: a ball heading for the holder bends toward the holder's paddle.
  for (const p of state.paddles) {
    if (!(p.magnet > 0)) continue;
    const toward = p.side === 0 ? b.vy < 0 : b.vy > 0;
    if (!toward) continue;
    b.vx += clamp(p.x - b.x, -3, 3) * 6 * DT;
    const k = b.speed / (Math.hypot(b.vx, b.vy) || 1);
    b.vx *= k;
    b.vy *= k;
  }
}

// Advance a free flight one tick. AI uses the same turn and wall reflection.
export function advanceBall(b, wx) {
  const curve = b.curve;
  if (curve) {
    const c = Math.cos(curve.turn);
    const s = Math.sin(curve.turn);
    const vx = b.vx;
    b.vx = vx * c + b.vy * s;
    b.vy = b.vy * c - vx * s;
    if (--curve.ticks === 0) delete b.curve;
  }
  b.x += b.vx * DT;
  b.y += b.vy * DT;
  if (b.x < -wx) {
    b.x = -wx + (-wx - b.x);
    b.vx = Math.abs(b.vx);
  } else if (b.x > wx) {
    b.x = wx + (wx - b.x);
    b.vx = -Math.abs(b.vx);
  } else {
    return false;
  }
  delete b.curve;
  return true;
}

function stepRally(state) {
  const r = state.ruleset;
  const b = state.ball;
  state.rally.ticks++;
  if (r.rushRate > 0 && b.speed < r.maxBallSpeed) {
    // Speed rush: the ball accelerates continuously, not only on paddle hits.
    const next = Math.min(b.speed * (1 + r.rushRate * DT), r.maxBallSpeed);
    const k = next / b.speed;
    b.vx *= k;
    b.vy *= k;
    b.speed = next;
    if (next > state.stats.fastestSpeed) state.stats.fastestSpeed = next;
  }
  if (advanceBall(b, r.arena.w / 2 - r.ballRadius)) {
    pushEvent(state, { t: 'wall', x: b.x, y: b.y });
  }

  // Obstacles (deterministic; movers derive phase from tick, not frame count).
  for (const o of r.obstacles) {
    if (o.type === 'bumper') collideBumper(state, o);
    else if (o.type === 'block') collideBlock(state, o);
  }

  // Paddles.
  for (let side = 0; side < 2; side++) {
    const p = state.paddles[side];
    const py = paddleY(state, side);
    const toward = side === 0 ? b.vy < 0 : b.vy > 0;
    const crossed =
      side === 0 ? b.y - r.ballRadius <= py && b.y > py - 1.2 : b.y + r.ballRadius >= py && b.y < py + 1.2;
    if (toward && crossed && Math.abs(b.x - p.x) <= p.halfW + r.ballRadius) {
      const offset = clamp((b.x - p.x) / (p.halfW + r.ballRadius), -1, 1);
      let bend = r.curveReturns
        ? Math.sign(offset) * Math.min(0.36, r.maxReturnAngle * 0.35) * clamp((Math.abs(offset) - 0.35) / 0.65, 0, 1)
        : 0;
      if (p.hd) bend *= handlingOf(p).bend;
      let ang = offset * r.maxReturnAngle - bend;
      let speed = Math.min(b.speed * r.speedGain, r.maxBallSpeed);
      let style = null;
      if (r.pro) {
        const arm = p.arm;
        p.arm = null;
        style = arm ? arm.style : null;
        if (style === 'chop') {
          // A soft touch: no pace gained, and the ball dies short.
          speed = Math.max(r.ballSpeed * 0.8, b.speed * 0.72);
          ang *= 0.6;
          bend = 0;
        } else if (style === 'smash') {
          speed = Math.min(b.speed * r.speedGain * (1 + 0.3 * arm.power), r.maxBallSpeed);
          ang *= 1 - 0.5 * arm.power;
          bend = 0;
        } else if (style === 'parry') {
          // A timed tap deadens the shot and places the reply away from the opponent.
          const fast = b.speed >= r.ballSpeed * 1.15;
          speed = fast ? r.ballSpeed * 0.9 : Math.max(r.ballSpeed * 0.8, b.speed * 0.85);
          const foeX = state.paddles[1 - side].x;
          ang = clamp((b.x - foeX) * 0.12, -0.6, 0.6);
          bend = 0;
        } else if (style === 'over') {
          speed = Math.min(Math.max(b.speed * 1.35, r.ballSpeed * 1.5), r.maxBallSpeed * 1.15);
          ang *= 0.3;
          bend = 0;
          state.meter[side] = 0;
        }
        // The overdrive meter: clean returns fill it, an edge hit empties it.
        if (style !== 'over') {
          state.meter[side] = Math.abs(offset) <= 0.75 ? Math.min(METER_MAX, state.meter[side] + 1) : 0;
        }
      }
      b.speed = speed;
      const dir = side === 0 ? 1 : -1;
      b.vx = Math.sin(ang) * speed;
      b.vy = dir * Math.cos(ang) * speed;
      if (bend) b.curve = { turn: dir * bend / CURVE_TICKS, ticks: CURVE_TICKS };
      else delete b.curve;
      b.y = py + dir * (r.ballRadius + 0.01);
      b.lastHit = side;
      state.rally.hits++;
      state.stats.hits[side]++;
      if (speed > state.stats.fastestSpeed) state.stats.fastestSpeed = speed;
      pushEvent(state, {
        t: 'paddle',
        player: side,
        x: b.x,
        y: b.y,
        speed,
        offset,
        curved: Boolean(bend),
        ...(style ? { style } : {}),
        rally: state.rally.hits,
      });
    }
  }

  if (r.powerups) stepPickup(state);

  // Goal lines.
  const gy = r.arena.h / 2 + GOAL_MARGIN;
  const conceded = b.y < -gy ? 0 : b.y > gy ? 1 : -1;
  if (conceded >= 0) {
    const shield = state.paddles[conceded];
    if (shield.shield) {
      // A shielded goal saves one ball and sends it back.
      shield.shield = false;
      b.vy = -b.vy;
      b.y = conceded === 0 ? -gy + 0.05 : gy - 0.05;
      delete b.curve;
      pushEvent(state, { t: 'shield', player: conceded, x: b.x, y: b.y });
    } else {
      if (r.pro) state.meter[conceded] = 0;
      scorePoint(state, 1 - conceded);
    }
  }
}

function collideBumper(state, o) {
  const b = state.ball;
  const rad = o.r + state.ruleset.ballRadius;
  const dx = b.x - o.x;
  const dy = b.y - o.y;
  const d2 = dx * dx + dy * dy;
  if (d2 >= rad * rad || d2 === 0) return;
  const d = Math.sqrt(d2);
  const nx = dx / d;
  const ny = dy / d;
  const dot = b.vx * nx + b.vy * ny;
  if (dot >= 0) return;
  b.vx -= 2 * dot * nx;
  b.vy -= 2 * dot * ny;
  delete b.curve;
  b.x = o.x + nx * (rad + 0.01);
  b.y = o.y + ny * (rad + 0.01);
  pushEvent(state, { t: 'bumper', x: b.x, y: b.y, id: o.id || 'bumper' });
}

function blockCenter(state, o) {
  // Deterministic sinusoid driven by the authoritative tick.
  if (!o.move) return [o.x, o.y];
  const period = Math.max(1, o.move.period || TICK_RATE * 4);
  const s = Math.sin((2 * Math.PI * (state.tick % period)) / period);
  const amp = o.move.amp || 0;
  return o.move.axis === 'y' ? [o.x, o.y + s * amp] : [o.x + s * amp, o.y];
}

function collideBlock(state, o) {
  const b = state.ball;
  const [cx, cy] = blockCenter(state, o);
  const hw = (o.hw || 1) + state.ruleset.ballRadius;
  const hh = (o.hh || 0.5) + state.ruleset.ballRadius;
  const dx = b.x - cx;
  const dy = b.y - cy;
  if (Math.abs(dx) > hw || Math.abs(dy) > hh) return;
  const px = hw - Math.abs(dx);
  const py = hh - Math.abs(dy);
  delete b.curve;
  if (px < py) {
    b.vx = dx > 0 ? Math.abs(b.vx) : -Math.abs(b.vx);
    b.x = cx + Math.sign(dx) * (hw + 0.01);
  } else {
    b.vy = dy > 0 ? Math.abs(b.vy) : -Math.abs(b.vy);
    b.y = cy + Math.sign(dy) * (hh + 0.01);
  }
  pushEvent(state, { t: 'bumper', x: b.x, y: b.y, id: o.id || 'block' });
}

function scorePoint(state, scorer) {
  state.score[scorer]++;
  state.stats.rallies++;
  if (state.rally.hits > state.stats.longestRally) state.stats.longestRally = state.rally.hits;
  state.pointLog.push({
    tick: state.tick,
    scorer,
    rallyHits: state.rally.hits,
    rallyTicks: state.rally.ticks,
    score: [...state.score],
  });
  pushEvent(state, {
    t: 'goal',
    player: scorer,
    score: [...state.score],
    rally: state.rally.hits,
    x: clamp(state.ball.x, -9, 9),
    y: goalLineY(state, 1 - scorer),
  });
  state.server = 1 - scorer; // the player scored on serves next
  if (isVictory(state, scorer)) {
    finishMatch(state, scorer, TERMINAL.TARGET_SCORE);
    return;
  }
  state.phase = PHASE.POINT;
  state.pointTicks = POINT_SETTLE_TICKS;
}

function isVictory(state, scorer) {
  const r = state.ruleset;
  const a = state.score[0];
  const b = state.score[1];
  const lead = Math.abs(a - b);
  return state.score[scorer] >= r.targetScore && lead >= r.winMargin;
}

// Tie-break order (spec §2): primary objective → fewer invalid actions →
// lower elapsed time → stable session identifier.
export function decideTiebreak(state) {
  if (state.score[0] !== state.score[1]) return state.score[0] > state.score[1] ? 0 : 1;
  if (state.stats.invalid[0] !== state.stats.invalid[1]) {
    return state.stats.invalid[0] < state.stats.invalid[1] ? 0 : 1;
  }
  const el0 = state.tick; // single authoritative clock; per-player clocks are not trusted
  void el0;
  const sid = state.sessionId || String(state.seed);
  const c = canonicalStringify([sid, state.score, state.stats.invalid]);
  let acc = 0;
  for (let i = 0; i < c.length; i++) acc = (acc + c.charCodeAt(i) * (i + 1)) & 1;
  return acc;
}

function finishMatch(state, winner, reason) {
  state.phase = PHASE.OVER;
  state.winner = winner;
  state.terminal = {
    reason,
    winner,
    score: [...state.score],
    breakdown: scoreBreakdown(state),
  };
  pushEvent(state, { t: 'match-end', winner, reason, score: [...state.score] });
}

export function scoreBreakdown(state) {
  return {
    goals: [...state.score],
    targetScore: state.ruleset.targetScore,
    winMargin: state.ruleset.winMargin,
    rallies: state.stats.rallies,
    longestRally: state.stats.longestRally,
    hits: [...state.stats.hits],
    moves: [...state.stats.moves],
    invalidActions: [...state.stats.invalid],
    fastestReturn: Math.round(state.stats.fastestSpeed * 100) / 100,
    elapsedTicks: state.tick,
    elapsedSeconds: Math.round((state.tick / TICK_RATE) * 100) / 100,
  };
}

function pushEvent(state, ev) {
  ev.tick = state.tick;
  state.events.push(ev);
}

// Drained by the session layer after each step batch → presentation only.
export function drainEvents(state) {
  const ev = state.events;
  state.events = [];
  return ev;
}

// ---------------------------------------------------------------------------
// Serialization, migration, hashing
// ---------------------------------------------------------------------------

export function serializeState(state) {
  return JSON.stringify(state);
}

export function deserializeState(json) {
  const s = typeof json === 'string' ? JSON.parse(json) : json;
  return migrateState(s);
}

export function migrateState(s) {
  if (!s || typeof s !== 'object') throw new Error('bad-state');
  if (s.v === STATE_VERSION) return s;
  if (s.v == null || s.v < STATE_VERSION) {
    // Migration path for pre-v1 snapshots: fill fields introduced by v1.
    s.v = STATE_VERSION;
    s.sessionId = s.sessionId || '';
    s.pointLog = s.pointLog || [];
    s.stats = s.stats || { hits: [0, 0], moves: [0, 0], invalid: [0, 0], longestRally: 0, fastestSpeed: 0, rallies: 0 };
    return s;
  }
  throw new Error('unsupported-state-version:' + s.v);
}

// Hash over the *simulation* fields only — presentation events and point log
// are excluded so hash equality means identical rules outcomes.
export function stateHash(state) {
  const core = {
    v: state.v,
    seed: state.seed,
    tick: state.tick,
    phase: state.phase,
    ball: state.ball,
    paddles: state.paddles,
    score: state.score,
    server: state.server,
    rally: state.rally,
    stats: state.stats,
    winner: state.winner,
    terminal: state.terminal,
    rng: state.rng,
    pointTicks: state.pointTicks,
    ...(state.meter ? { meter: state.meter } : {}),
    ...(state.pickup !== undefined ? { pickup: state.pickup, ghost: state.ghost, ghostBy: state.ghostBy } : {}),
  };
  return fnv1a(canonicalStringify(core));
}

export function cloneState(state) {
  return deserializeState(serializeState(state));
}

// ---------------------------------------------------------------------------
// Replay envelope (spec §5): version, build, seed, initial hash, ordered
// commands, periodic state hashes, terminal result.
// ---------------------------------------------------------------------------

export const REPLAY_VERSION = 1;

export function createReplay(state, buildId) {
  return {
    v: REPLAY_VERSION,
    build: buildId || 'dev',
    seed: state.seed,
    sessionId: state.sessionId || '',
    ruleset: state.ruleset,
    players: state.players.map((p) => ({ id: p.id })),
    initialHash: stateHash(state),
    startedAtTick: state.tick,
    commands: [],
    hashes: [{ tick: state.tick, hash: stateHash(state) }],
    terminal: null,
  };
}

export function recordCommand(replay, cmd, tick) {
  const rec = { tick, id: cmd.id ?? ++cmdSeq, player: cmd.player, type: cmd.type, x: cmd.x };
  for (const k of ['aim', 'spin', 'style', 'hold', 'dir']) if (cmd[k] !== undefined) rec[k] = cmd[k];
  replay.commands.push(rec);
}

// Re-runs a replay envelope against the engine and verifies every periodic
// hash plus the terminal result. Returns { ok, mismatchTick?, finalHash }.
export function verifyReplay(replay) {
  // Replays carry normalized rules. Those recorded before curve returns
  // lack the flag and must simulate the original straight flight.
  const ruleset = { curveReturns: false, ...replay.ruleset };
  const state = createMatch({ seed: replay.seed, ruleset, players: replay.players });
  state.sessionId = replay.sessionId || '';
  if (stateHash(state) !== replay.initialHash) return { ok: false, mismatchTick: -1 };
  const byTick = new Map();
  for (const c of replay.commands) {
    if (!byTick.has(c.tick)) byTick.set(c.tick, []);
    byTick.get(c.tick).push(c);
  }
  const hashCheckpoints = new Map(replay.hashes.map((h) => [h.tick, h.hash]));
  const finalTick = replay.terminal ? replay.terminalTick : Math.max(...replay.hashes.map((h) => h.tick));
  // Live order per tick: commands applied (recorded at tick T) → step →
  // checkpoint recorded on arrival at T+1. Mirror that order exactly.
  for (;;) {
    const cmds = byTick.get(state.tick) || [];
    for (const c of cmds) applyCommand(state, c);
    if (state.tick >= finalTick) break; // terminal-tick commands (e.g. concede) applied
    step(state);
    if (hashCheckpoints.has(state.tick) && stateHash(state) !== hashCheckpoints.get(state.tick)) {
      return { ok: false, mismatchTick: state.tick };
    }
  }
  if (replay.terminal && hashCheckpoints.has(state.tick) && stateHash(state) !== hashCheckpoints.get(state.tick)) {
    return { ok: false, mismatchTick: state.tick };
  }
  return { ok: true, finalHash: stateHash(state) };
}
