import assert from 'node:assert/strict';
import test from 'node:test';
import {
  crossedLevel,
  drawingStorageKey,
  isManualDrawingValid,
  MAX_MANUAL_DRAWINGS,
  readManualDrawings,
  writeManualDrawings,
} from '../public/manual-drawings.js';

const level = (id, overrides = {}) => ({
  id, frame: 'ltf', type: 'level', time: 100, price: 10, alert: false, ...overrides,
});

test('validates saved levels, trendlines, and zones', () => {
  assert.equal(isManualDrawingValid(level('level')), true);
  assert.equal(isManualDrawingValid({
    id: 'trend', frame: 'htf', type: 'trendline',
    time1: 100, price1: 10, time2: 200, price2: 11,
  }), true);
  assert.equal(isManualDrawingValid({
    id: 'zone', frame: 'ltf', type: 'zone',
    time1: 100, price1: 11, time2: 200, price2: 10,
  }), true);
  assert.equal(isManualDrawingValid(level('bad', { alert: 'yes' })), false);
  assert.equal(isManualDrawingValid(level('bad', { price: Number.NaN })), false);
});

test('scopes drawing persistence to market and timeframe', () => {
  const first = drawingStorageKey('binance:BTCUSDT', '15m', '4h', 'ltf');
  assert.notEqual(first, drawingStorageKey('binance:ETHUSDT', '15m', '4h', 'ltf'));
  assert.notEqual(first, drawingStorageKey('binance:BTCUSDT', '1h', '4h', 'ltf'));

  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  writeManualDrawings(storage, first, [level('saved')]);
  assert.deepEqual(readManualDrawings(storage, first), [level('saved')]);
});

test('caps persisted drawings and rejects malformed records', () => {
  const storage = {
    getItem: () => JSON.stringify([level('bad', { price: -1 }), ...Array.from(
      { length: MAX_MANUAL_DRAWINGS + 2 }, (_, i) => level(`d${i}`),
    )]),
    setItem: () => {},
  };
  const drawings = readManualDrawings(storage, 'key');
  assert.equal(drawings.length, MAX_MANUAL_DRAWINGS);
  assert.equal(drawings[0].id, 'd2');
  assert.throws(() => writeManualDrawings(storage, 'key', [level('bad', { type: 'unknown' })]));
});

test('detects a close crossing a manual alert level once per direction change', () => {
  assert.equal(crossedLevel(9, 10, 10), true);
  assert.equal(crossedLevel(11, 10, 10), true);
  assert.equal(crossedLevel(10, 11, 10), false);
  assert.equal(crossedLevel(9, 9.5, 10), false);
  assert.equal(crossedLevel(9, Number.NaN, 10), false);
});
