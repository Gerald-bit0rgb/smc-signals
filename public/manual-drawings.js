export const MAX_MANUAL_DRAWINGS = 100;

export function isManualDrawingValid(drawing) {
  if (!drawing || typeof drawing !== 'object' || Array.isArray(drawing)
    || typeof drawing.id !== 'string' || !drawing.id.trim() || drawing.id.length > 100
    || !['ltf', 'htf'].includes(drawing.frame)) return false;

  const positive = (value) => Number.isFinite(value) && value > 0;
  if (drawing.type === 'level') {
    return positive(drawing.time) && positive(drawing.price) && typeof drawing.alert === 'boolean';
  }
  if (drawing.type === 'trendline') {
    return positive(drawing.time1) && positive(drawing.time2)
      && positive(drawing.price1) && positive(drawing.price2)
      && drawing.time1 !== drawing.time2;
  }
  if (drawing.type === 'zone') {
    return positive(drawing.time1) && positive(drawing.time2)
      && positive(drawing.price1) && positive(drawing.price2)
      && drawing.time1 !== drawing.time2 && drawing.price1 !== drawing.price2;
  }
  return false;
}

export function drawingStorageKey(market, ltf, htf, frame) {
  return `smc.manual.${encodeURIComponent(market)}.${ltf}.${htf}.${frame}`;
}

export function readManualDrawings(storage, key) {
  const saved = storage.getItem(key);
  if (!saved) return [];
  let drawings;
  try {
    drawings = JSON.parse(saved);
  } catch {
    console.warn('Ignoring invalid saved chart drawings.');
    return [];
  }
  if (!Array.isArray(drawings)) {
    console.warn('Ignoring invalid saved chart drawings.');
    return [];
  }
  return drawings.filter(isManualDrawingValid).slice(-MAX_MANUAL_DRAWINGS);
}

export function writeManualDrawings(storage, key, drawings) {
  if (!Array.isArray(drawings) || drawings.some((drawing) => !isManualDrawingValid(drawing))) {
    throw new Error('Cannot save invalid chart drawings.');
  }
  storage.setItem(key, JSON.stringify(drawings.slice(-MAX_MANUAL_DRAWINGS)));
}

export function crossedLevel(previous, current, level) {
  if (![previous, current, level].every(Number.isFinite) || previous === current) return false;
  return (previous < level && current >= level) || (previous > level && current <= level);
}

export function snapManualPrice(price, pointY, candle, priceToY, magnet, threshold = 12) {
  if (magnet === 'off' || !Number.isFinite(price) || !Number.isFinite(pointY)
    || !candle || typeof priceToY !== 'function') return { price, point: null };
  const candidates = ['open', 'high', 'low', 'close']
    .map((point) => ({ point, price: candle[point] }))
    .filter((candidate) => Number.isFinite(candidate.price) && candidate.price > 0)
    .map((candidate) => ({ ...candidate, distance: Math.abs(priceToY(candidate.price) - pointY) }))
    .filter((candidate) => Number.isFinite(candidate.distance))
    .sort((a, b) => a.distance - b.distance);
  const nearest = candidates[0];
  if (!nearest || (magnet !== 'strong' && (magnet !== 'weak' || nearest.distance > threshold))) {
    return { price, point: null };
  }
  return { price: nearest.price, point: nearest.point };
}
