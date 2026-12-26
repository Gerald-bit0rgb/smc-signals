import test from 'node:test';
import assert from 'node:assert/strict';
import { findSetup, mandatoryConditions, replay, RULES, STRATEGY_PRESETS, structure } from '../lib/smc.js';

function setupFixture({ dir = 1, close, lowExtreme } = {}) {
  const candles = Array.from({ length: 20 }, (_, i) => ({
    time: i * 60, open: 10, high: 10.5, low: 9.5, close: 10,
  }));
  if (lowExtreme != null) {
    candles[10].low = lowExtreme;
    candles[10].high = 10.5;
  }
  const i = candles.length - 1;
  candles[i] = dir === 1
    ? { time: i * 60, open: 10, high: close + 0.5, low: 9.5, close }
    : { time: i * 60, open: 10, high: 10.5, low: close - 0.5, close };
  const event = {
    from: 1, to: i, price: dir === 1 ? 10.2 : 9.8, dir, strong: true,
  };
  const structureState = {
    events: [event],
    lows: dir === 1 ? [{ i: 0, price: 11 }, { i: 2, price: 10 }] : [{ i: 0, price: 8 }, { i: 1, price: 9.8 }],
    highs: dir === 1 ? [{ i: 0, price: 12 }, { i: 1, price: 10.2 }] : [{ i: 0, price: 9 }, { i: 2, price: 10 }],
    zones: [{
      kind: 'OB', dir, i: 0, born: 1,
      top: dir === 1 ? 10 : 11,
      bottom: dir === 1 ? (lowExtreme == null ? 9 : lowExtreme - 0.5) : 10,
    }],
    sweeps: [],
  };
  const higher = {
    trend: dir, zones: [],
    highs: dir === 1 ? [{ price: 15, broken: false }, { price: 18, broken: false }] : [],
    lows: dir === -1 ? [{ price: 5, broken: false }, { price: 2, broken: false }] : [],
  };
  const htf = Array.from({ length: 5 }, (_, j) => ({
    time: j * 3600, open: 10, high: 15, low: 5, close: 10,
  }));
  return { candles, event, structureState, higher, htf, i };
}

function setup(options = {}, ruleOverrides = {}) {
  const fixture = setupFixture({
    dir: 1,
    close: 10.5,
    ...options,
  });
  const rules = { ...RULES, arrays: ['OB'], from: 'ltf', ...ruleOverrides };
  return { ...fixture, rules, plan: findSetup(
    fixture.i, fixture.structureState, fixture.candles, fixture.htf,
    fixture.higher, fixture.htf.length - 1, new Set(), rules,
  ) };
}

function lockedTrade(overrides = {}) {
  return {
    id: 'locked-buy', dir: 1, createdAt: 0, filledAt: 0, tp1At: null,
    entry: 100, sl: 90, tp1: 120, tp2: 130, rr1: 2, rr2: 3,
    zone: { kind: 'OB', time: 0 }, barsHeld: 0, lastCountedAt: 0,
    ...overrides,
  };
}

function replayCandles(count, candle = { open: 100, high: 101, low: 99, close: 100 }) {
  return Array.from({ length: count }, (_, i) => ({ time: i * 60, ...candle }));
}

function candlesAfterMoves(moves) {
  const candles = Array.from({ length: 30 }, (_, i) => ({
    time: i * 60, open: 100, high: 100.2, low: 99.8, close: 100,
  }));
  for (const close of moves) {
    const open = candles.at(-1).close;
    candles.push({
      time: candles.length * 60,
      open,
      high: Math.max(open, close) + 0.2,
      low: Math.min(open, close) - 0.2,
      close,
    });
  }
  return candles;
}

const quietHigher = Array.from({ length: 4 }, (_, i) => ({
  time: i * 3600, open: 100, high: 101, low: 99, close: 100,
}));

test('incomplete setup reports two of three mandatory conditions passed', () => {
  const conditions = mandatoryConditions(1, true, 99, 100);

  assert.equal(conditions.length, 3);
  assert.equal(conditions.every((condition) => condition.mandatory), true);
  assert.deepEqual(conditions.map((condition) => condition.ok), [true, true, false]);
  assert.equal(conditions.filter((condition) => condition.mandatory && condition.ok).length, 2);
  assert.equal(conditions[2].requirement, 'must close above the last leg high');
  assert.equal(conditions[2].price, 100);
});

test('completed setup reports all three mandatory conditions passed', () => {
  const conditions = mandatoryConditions(-1, true, 99, 100);

  assert.deepEqual(conditions.map((condition) => condition.ok), [true, true, true]);
  assert.equal(conditions[2].requirement, 'must close below the last leg low');
  assert.equal(conditions[2].price, 100);
});

test('confirmation progress follows each new candle close against the level', () => {
  const pending = mandatoryConditions(1, true, 100, 100);
  const confirmed = mandatoryConditions(1, true, 100.01, 100);
  const pendingAgain = mandatoryConditions(1, true, 99.99, 100);

  assert.equal(pending[2].ok, false);
  assert.equal(confirmed[2].ok, true);
  assert.equal(pendingAgain[2].ok, false);
  assert.equal(pendingAgain[2].price, 100);
});

test('rejects a BUY whose close is too far above the selected PD array', () => {
  assert.equal(setup({ close: 11.5 }).plan, null);
});

test('rejects a SELL whose close is too far below the selected PD array', () => {
  const fixture = setupFixture({ dir: -1, close: 8.5 });
  const plan = findSetup(
    fixture.i, fixture.structureState, fixture.candles, fixture.htf,
    fixture.higher, fixture.htf.length - 1, new Set(),
    { ...RULES, arrays: ['OB'], from: 'ltf' },
  );
  assert.equal(plan, null);
});

test('accepts an entry within the configured PD-array distance', () => {
  const { plan } = setup();
  assert.ok(plan);
  assert.ok(plan.entryDistanceAtr <= RULES.maxChaseAtr);
  assert.equal(plan.entry, 10.5);
});

test('HTF-zone experiment rejects a setup supported only by an entry-timeframe zone', () => {
  const fixture = setupFixture({ dir: 1, close: 10.5 });
  const rules = { ...STRATEGY_PRESETS['htf-zones'].rules, arrays: ['OB'] };
  assert.equal(findSetup(
    fixture.i, fixture.structureState, fixture.candles, fixture.htf,
    fixture.higher, fixture.htf.length - 1, new Set(), rules,
  ), null);
});

test('keeps a valid SELL stop beyond the pullback high', () => {
  const fixture = setupFixture({ dir: -1, close: 9.5 });
  const rules = { ...RULES, arrays: ['OB'], from: 'ltf' };
  const plan = findSetup(
    fixture.i, fixture.structureState, fixture.candles, fixture.htf,
    fixture.higher, fixture.htf.length - 1, new Set(), rules,
  );

  assert.ok(plan);
  const pullbackHigh = Math.max(...fixture.candles.slice(1, fixture.i + 1).map((candle) => candle.high));
  assert.ok(plan.sl > pullbackHigh);
  assert.ok(plan.stopAtr <= rules.maxStopAtr);
});

test('rejects a structurally valid stop that exceeds the maximum ATR distance', () => {
  assert.equal(setup({ lowExtreme: 7 }, { maxStopAtr: 2.5 }).plan, null);
});

test('preserves the pullback invalidation extreme and ATR stop buffer', () => {
  const { candles, i, plan } = setup();
  assert.ok(plan);
  const expectedExtreme = Math.min(...candles.slice(1, i + 1).map((candle) => candle.low));
  const entryAtr = structure(candles).atr;
  assert.equal(plan.sl, expectedExtreme - entryAtr * RULES.stopBuffer);
});

test('rejects the nearest opposing swing when it cannot provide 1:2 RR', () => {
  const { candles, event, structureState, higher, htf, i, rules } = setup();
  higher.highs = [{ price: 12, broken: false }, { price: 16, broken: false }];
  assert.equal(findSetup(i, structureState, candles, htf, higher, htf.length - 1, new Set(), rules), null);
});

test('accepts the nearest profitable opposing higher-timeframe liquidity swing', () => {
  const { plan } = setup();
  assert.ok(plan);
  assert.equal(plan.tp2, 15);
  assert.ok(plan.rr2 >= RULES.minTargetRR);
  assert.ok(plan.tp1 <= plan.tp2);
});

test('expires an unhit trade at its maximum number of closed candles', () => {
  const ltf = replayCandles(5);
  const { open, done } = replay(
    quietHigher, ltf, null, 3600, 60, lockedTrade(), () => true,
    { ...RULES, maxTradeBars: 3 },
  );
  assert.equal(open, null);
  assert.equal(done.at(-1).result, 'expired');
  assert.equal(done.at(-1).barsHeld, 3);
});

test('clears an expired lock and permits a fresh setup to be found', () => {
  const ltf = candlesAfterMoves([
    102, 104, 106, 108, 110, 108, 106, 104, 102, 100, 98, 100, 102,
    104, 106, 108, 106, 104, 102, 100, 98, 97, 99, 101, 103, 105, 107, 109,
  ]);
  const htf = candlesAfterMoves([
    110, 120, 130, 140, 138, 136, 134, 130, 125, 120, 115, 110, 105, 100, 95,
    98, 102, 106, 110, 114, 118, 122, 126, 130, 135, 141, 138, 135, 145, 150, 148, 146, 144,
  ]);
  const rules = { ...RULES, arrays: ['PD'], minStop: 0.1, maxStopAtr: 6, maxTradeBars: 2 };
  const expired = replay(
    htf, ltf, null, 60, 60, lockedTrade(), () => true, rules,
  );
  assert.equal(expired.done[0].result, 'expired');
  assert.ok(expired.open);
  const fresh = expired.open;
  assert.ok(fresh.createdAt > expired.done[0].closedAt);
  assert.notEqual(fresh.id, expired.done.at(-1).id);
});

test('manages a trade that reached TP1 as a TP1 result at the duration limit', () => {
  const ltf = [
    { time: 0, open: 100, high: 101, low: 99, close: 100 },
    { time: 60, open: 100, high: 121, low: 99, close: 120 },
    { time: 120, open: 120, high: 121, low: 119, close: 120 },
  ];
  const { open, done } = replay(
    quietHigher, ltf, null, 3600, 60, lockedTrade(), () => true,
    { ...RULES, maxTradeBars: 2 },
  );

  assert.equal(open, null);
  assert.equal(done.at(-1).result, 'tp1');
  assert.equal(done.at(-1).tp1At, 60);
  assert.notEqual(done.at(-1).result, 'expired');
});

test('gives a same-candle stop priority over both targets', () => {
  const ltf = replayCandles(2, { open: 100, high: 131, low: 89, close: 100 });
  const { open, done } = replay(
    quietHigher, ltf, null, 3600, 60, lockedTrade(), () => true,
    { ...RULES, maxTradeBars: 1 },
  );
  assert.equal(open, null);
  assert.equal(done.at(-1).result, 'sl');
});

test('does not expire a trade on the forming candle', () => {
  const closed = replayCandles(1);
  const forming = { time: 60, open: 100, high: 101, low: 99, close: 100 };
  const { open, done } = replay(
    quietHigher, closed, forming, 3600, 60, lockedTrade(), () => true,
    { ...RULES, maxTradeBars: 1 },
  );
  assert.ok(open);
  assert.equal(open.barsHeld, 0);
  assert.deepEqual(done, []);
});

test('closed-candle confirmation is still required to create a setup', () => {
  const { candles, event, structureState, higher, htf, i, rules } = setup();
  structureState.events[0] = { ...event, to: i - 1 };
  assert.equal(findSetup(i, structureState, candles, htf, higher, htf.length - 1, new Set(), rules), null);
});
