// Cup nights: a bracket of named opponents played back to back on the pro
// rules. The last round is the boss match: arena hazards and table pickups.
// Opponent names are proper names and stay as authored in every language.

import { hashSeed } from '../rules/rng.js';
import { HANDLINGS } from '../rules/engine.js';

export const CUPS = [
  { id: 'dawn', key: 'cup.dawn', theme: 'solar-flare', ai: [0, 1, 1, 2], names: ['Wren', 'Tamsin', 'Okoye', 'Bastion'] },
  { id: 'neon', key: 'cup.neon', theme: 'neon-district', ai: [2, 3, 3, 4], names: ['Kestrel', 'Isolde', 'Marrow', 'Vanta'] },
  { id: 'zenith', key: 'cup.zenith', theme: 'violet-zenith', ai: [4, 4, 5, 5], names: ['Rook', 'Sable', 'Quill', 'Apex'] },
];

export const CUP_ROUNDS = 4;

const HAZARDS = [
  [{ type: 'bumper', x: 0, y: 0, r: 1.3 }],
  [{ type: 'bumper', x: -4, y: 2, r: 1 }, { type: 'bumper', x: 4, y: -2, r: 1 }],
  [{ type: 'block', x: 0, y: 0, hw: 1.6, hh: 0.5, move: { axis: 'x', amp: 4.5, period: 480 } }],
];

export function getCup(id) {
  return CUPS.find((c) => c.id === id) || null;
}

// The match a cup round plays: the same seed every time, so a lost round can be retried.
export function cupRound(cupId, round) {
  const cup = getCup(cupId);
  if (!cup || !Number.isInteger(round) || round < 1 || round > CUP_ROUNDS) return null;
  const boss = round === CUP_ROUNDS;
  const idx = CUPS.indexOf(cup);
  return {
    cup: cup.id,
    round,
    boss,
    opponent: cup.names[round - 1],
    ai: cup.ai[round - 1],
    theme: cup.theme,
    seed: hashSeed(`paddle-pulse:cup:${cup.id}:${round}`),
    ruleset: {
      pro: true,
      powerups: boss,
      targetScore: boss ? 5 : 4,
      winMargin: 1,
      ballSpeed: 12 + idx * 1.5 + round * 0.5,
      obstacles: boss ? HAZARDS[idx % HAZARDS.length].map((o) => ({ ...o })) : [],
    },
  };
}

// Handling styles are earned by winning matches.
export const HANDLING_UNLOCKS = Object.freeze({ standard: 0, wide: 3, curl: 6, power: 10 });
export const HANDLING_IDS = Object.freeze(Object.keys(HANDLINGS));

export function handlingUnlocked(id, wins) {
  return Object.hasOwn(HANDLING_UNLOCKS, id) && wins >= HANDLING_UNLOCKS[id];
}

// Drill table choices.
export const DRILL_SPEEDS = Object.freeze({ slow: 10, steady: 14, fast: 20 });
export const DRILL_SHOTS = Object.freeze({ left: -0.8, center: 0, right: 0.8 });
export function drillRuleset({ speed = 'steady', bumpers = 0, shot = 'center' } = {}) {
  const spots = [{ type: 'bumper', x: -3.5, y: 0, r: 1 }, { type: 'bumper', x: 3.5, y: 0, r: 1 }];
  return {
    pro: true,
    drill: true,
    drillAim: DRILL_SHOTS[shot] ?? 0,
    ballSpeed: DRILL_SPEEDS[speed] ?? 14,
    maxBallSpeed: 40,
    targetScore: 99,
    winMargin: 1,
    maxTicks: 120 * 180,
    obstacles: spots.slice(0, Math.max(0, Math.min(2, bumpers))),
  };
}
