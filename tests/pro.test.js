// Pro rules, cups, handling, drill and rush (node --test).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMatch, step, applyCommand, stateHash, createReplay, recordCommand, verifyReplay,
  CMD, PHASE, METER_MAX, SPEED_RUSH_RULESET, DEFAULT_RULESET,
} from '../js/rules/engine.js';
import { LocalMatch } from '../js/session/match.js';
import { CUPS, CUP_ROUNDS, cupRound, drillRuleset, handlingUnlocked } from '../js/content/cups.js';
import { defaultProgress, mergeProgress, migrateProgress, migrateSettings } from '../js/session/storage.js';

const mk = (rules = {}) => createMatch({ seed: 5, ruleset: { pro: true, ...rules } });
const serve = (s, extra = {}) => applyCommand(s, { player: 0, type: CMD.SERVE, ...extra });
const run = (s, n) => { for (let i = 0; i < n && s.phase !== PHASE.OVER; i++) step(s); };
// Park the ball just before side 1's paddle so the next contact is deterministic.
function incoming(s, { x = 0, speed = 14, side = 0 } = {}) {
  s.phase = PHASE.RALLY;
  const dir = side === 0 ? -1 : 1;
  s.ball.x = x; s.ball.y = dir * 8; s.ball.vx = 0; s.ball.vy = dir * speed; s.ball.speed = speed; s.ball.lastHit = 1 - side;
  s.paddles[side].x = s.paddles[side].tx = x;
}

test('pro commands are refused when the rules are off, and when not ready', () => {
  const s = createMatch({ seed: 1 });
  serve(s);
  assert.equal(applyCommand(s, { player: 0, type: CMD.STRIKE, style: 'chop' }).reason, 'pro-rules-off');
  assert.equal(applyCommand(s, { player: 0, type: CMD.LUNGE, dir: 1 }).reason, 'pro-rules-off');
  const p = mk();
  assert.equal(applyCommand(p, { player: 0, type: CMD.STRIKE, style: 'chop' }).reason, 'not-rally-phase');
  serve(p);
  assert.equal(applyCommand(p, { player: 0, type: CMD.STRIKE, style: 'nope' }).ok, false);
  assert.equal(applyCommand(p, { player: 0, type: CMD.STRIKE, style: 'over' }).reason, 'meter-not-full');
  assert.equal(applyCommand(p, { player: 0, type: CMD.STRIKE, style: 'chop' }).ok, true);
  assert.equal(applyCommand(p, { player: 0, type: CMD.STRIKE, style: 'smash' }).reason, 'not-ready');
});

test('chop kills pace, smash adds it, an unarmed return gains the normal amount', () => {
  const out = {};
  for (const style of [null, 'chop', 'smash']) {
    const s = mk(); serve(s); incoming(s);
    if (style) applyCommand(s, { player: 0, type: CMD.STRIKE, style, hold: 90 });
    run(s, 80);
    out[style] = s.ball.speed;
  }
  assert.ok(out.chop < 14 * 0.8 + 0.01, 'chop dies short');
  assert.ok(out.smash > out.null, 'smash is faster');
  assert.ok(Math.abs(out.null - 14 * DEFAULT_RULESET.speedGain) < 0.01);
});

test('parry deadens a fast ball and places the reply away from the opponent', () => {
  const s = mk(); serve(s); incoming(s, { x: 0, speed: 24 });
  s.ball.y = -9.8;
  s.paddles[1].x = s.paddles[1].tx = -5;
  applyCommand(s, { player: 0, type: CMD.STRIKE, style: 'parry' });
  run(s, 80);
  assert.ok(s.ball.speed < 14, 'deadened');
  assert.ok(s.ball.vx > 0, 'sent away from the opponent at -5');
});

test('clean returns fill the overdrive meter; an edge hit and a conceded point empty it; overdrive spends it', () => {
  const s = mk(); serve(s);
  for (let i = 0; i < METER_MAX; i++) { incoming(s, { x: 0 }); run(s, 80); }
  assert.equal(s.meter[0], METER_MAX);
  incoming(s); applyCommand(s, { player: 0, type: CMD.STRIKE, style: 'over' }); run(s, 80);
  assert.equal(s.meter[0], 0);
  assert.ok(s.ball.speed > 14 * 1.3);
  incoming(s); s.meter[0] = 3; s.ball.x = 1.9; s.paddles[0].x = s.paddles[0].tx = 0; run(s, 80);
  assert.equal(s.meter[0], 0);
});

test('lunge jumps the paddle then recovers slowly', () => {
  const s = mk(); serve(s); incoming(s, { side: 0 });
  s.ball.vy = 0; s.ball.y = 0;
  const x0 = s.paddles[0].x;
  assert.equal(applyCommand(s, { player: 0, type: CMD.LUNGE, dir: 1 }).ok, true);
  run(s, 10);
  assert.ok(Math.abs(s.paddles[0].x - x0 - 3.6) < 1e-6);
  assert.equal(applyCommand(s, { player: 0, type: CMD.LUNGE, dir: 1 }).reason, 'not-ready');
  s.paddles[0].tx = x0; const before = s.paddles[0].x;
  run(s, 30);
  assert.ok(before - s.paddles[0].x < 26 * 0.45 * 0.26, 'recovering at 45% speed');
});

test('a placed serve uses aim and spin; a drill repeats one shot', () => {
  const a = mk(); serve(a, { aim: 1, spin: 1 });
  assert.ok(Math.abs(Math.atan2(a.ball.vx, a.ball.vy) - 0.45) < 1e-6);
  assert.ok(a.ball.curve);
  const d1 = createMatch({ seed: 1, ruleset: drillRuleset({ shot: 'left' }) });
  const d2 = createMatch({ seed: 99, ruleset: drillRuleset({ shot: 'left' }) });
  serve(d1); serve(d2);
  assert.equal(d1.ball.vx, d2.ball.vx);
  assert.ok(d1.ball.vx < 0);
});

test('power-up pickups spawn, apply and expire', () => {
  const s = mk({ powerups: true }); serve(s);
  s.paddles[0].x = s.paddles[0].tx = 0;
  s.ball.x = 0; s.ball.y = 0; s.ball.vx = s.ball.vy = 0; s.rally.ticks = 7 * 120 - 1;
  run(s, 1);
  assert.ok(s.pickup, 'spawned');
  for (const kind of ['grow', 'shrink', 'shield', 'freeze', 'magnet', 'ghost']) {
    s.pickup = { x: 0, y: 0, kind }; s.ball.x = 0; s.ball.y = 0; s.ball.lastHit = 0; s.ball.vx = s.ball.vy = 0; run(s, 1);
    assert.equal(s.pickup, null, kind + ' taken');
  }
  assert.ok(s.paddles[0].grow > 0 && s.paddles[1].shrink > 0 && s.paddles[0].shield && s.paddles[1].frozen > 0 && s.paddles[0].magnet > 0 && s.ghost > 0);
  assert.ok(Math.abs(s.paddles[0].halfW - s.paddles[0].base * 1.5) < 1e-9);
  run(s, 1300);
  assert.ok(Math.abs(s.paddles[0].halfW - s.paddles[0].base) < 1e-9, 'grow expired');
});

test('a goal shield saves one ball', () => {
  const s = mk({ powerups: true }); serve(s);
  s.paddles[0].shield = true; s.paddles[0].x = s.paddles[0].tx = 7;
  s.phase = PHASE.RALLY; s.ball.x = -5; s.ball.y = -11.8; s.ball.vx = 0; s.ball.vy = -14; s.ball.lastHit = 1;
  run(s, 30);
  assert.deepEqual(s.score, [0, 0]);
  assert.equal(s.paddles[0].shield, false);
  assert.ok(s.ball.vy > 0);
});

test('handling styles change width, speed and bend', () => {
  const s = createMatch({ seed: 1, ruleset: { handling: ['wide', 'curl'] } });
  assert.ok(Math.abs(s.paddles[0].halfW - 3.4 * 1.2 / 2) < 1e-9);
  assert.equal(s.paddles[1].hd, 'curl');
  assert.equal(createMatch({ seed: 1 }).paddles[0].hd, undefined);
  assert.equal(createMatch({ seed: 1, ruleset: { handling: ['bogus'] } }).ruleset.handling[0], 'standard');
  assert.equal(handlingUnlocked('wide', 2), false);
  assert.equal(handlingUnlocked('wide', 3), true);
});

test('speed rush: 90 seconds, the ball keeps accelerating', () => {
  const s = createMatch({ seed: 4, ruleset: SPEED_RUSH_RULESET });
  serve(s);
  const v0 = s.ball.speed;
  run(s, 240);
  assert.ok(s.ball.speed > v0 || s.rally.hits > 0);
  run(s, 120 * 90);
  assert.equal(s.phase, PHASE.OVER);
  assert.equal(s.terminal.reason, 'time-limit-reached');
});

test('cups: every round is deterministic, the last is a boss with hazards and pickups', () => {
  for (const cup of CUPS) {
    for (let r = 1; r <= CUP_ROUNDS; r++) {
      const a = cupRound(cup.id, r), b = cupRound(cup.id, r);
      assert.deepEqual(a, b);
      assert.equal(a.ruleset.pro, true);
      assert.equal(a.boss, r === CUP_ROUNDS);
      assert.equal(Boolean(a.ruleset.powerups), a.boss);
      assert.equal(a.ruleset.obstacles.length > 0, a.boss);
      createMatch({ seed: a.seed, ruleset: a.ruleset });
    }
  }
  assert.equal(cupRound('dawn', 5), null);
  assert.equal(cupRound('nope', 1), null);
});

test('replays with pro commands verify, including placed serves and AI strikes', () => {
  for (const seed of [1, 2, 3]) {
    const m = new LocalMatch({
      seats: [{ kind: 'ai', level: 3 }, { kind: 'ai', level: 4 }], seed,
      ruleset: { pro: true, powerups: true, targetScore: 3, winMargin: 1 },
    });
    for (let i = 0; i < 120 * 150 && !m.finished; i++) m.step();
    assert.ok(m.finished);
    const styles = new Set(m.replay.commands.filter((c) => c.type === CMD.STRIKE).map((c) => c.style));
    assert.ok(styles.size > 0, 'AI used strikes');
    assert.equal(verifyReplay(JSON.parse(JSON.stringify(m.replay))).ok, true);
    const snap = m.snapshot();
    assert.ok(LocalMatch.restore(snap).state.tick === m.state.tick);
  }
});

test('a pro snapshot resumes bit-exactly', () => {
  const a = new LocalMatch({ seats: [{ kind: 'ai', level: 3 }, { kind: 'ai', level: 2 }], seed: 8, ruleset: { pro: true, powerups: true } });
  for (let i = 0; i < 1500; i++) a.step();
  const b = LocalMatch.restore(a.snapshot());
  for (let i = 0; i < 3000; i++) { a.step(); b.step(); }
  assert.equal(stateHash(a.state), stateHash(b.state));
});

test('progress and settings carry cups and handling; merges keep the better', () => {
  const x = defaultProgress(), y = defaultProgress();
  x.cups.dawn = { round: 2, won: false }; y.cups.dawn = { round: 4, won: true }; y.cups.neon = { round: 1, won: false };
  const m = mergeProgress(x, y);
  assert.deepEqual(m.cups.dawn, { round: 4, won: true });
  assert.equal(m.cups.neon.round, 1);
  assert.deepEqual(migrateProgress({ v: 1 }).cups, {});
  const s = migrateSettings({ solo: { difficulty: 'hard' } });
  assert.equal(s.solo.handling, 'standard');
  assert.equal(s.solo.drill.shot, 'center');
  assert.equal(s.controls.keys.chop, 'KeyZ');
});
