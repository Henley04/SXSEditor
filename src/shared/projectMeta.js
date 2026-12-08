'use strict';
/**
 * Project metadata (BPM & time signature) parsing and normalization helpers.
 *
 * CommonJS so main process, workers, CLI, tests, and webpack-bundled renderers
 * share one authoritative definition without duplicating coercion rules.
 */

/**
 * Parse a BPM value into a positive finite number, or return null if invalid.
 * Accepts numbers and trimmed numeric strings (e.g. "88" from legacy or MCP-authored
 * projects), while rejecting booleans, empty strings, NaN, Infinity, and <= 0.
 *
 * @param {unknown} raw
 * @returns {number|null}
 */
function parsePositiveBpm(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * Normalize a BPM value into a positive finite number, falling back when invalid.
 *
 * @param {unknown} raw
 * @param {number} [fallback=120]
 * @returns {number}
 */
function normalizeBpm(raw, fallback = 120) {
  return parsePositiveBpm(raw) ?? fallback;
}

function parsePositiveIntegerPart(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * Parse a [numerator, denominator] time signature into positive integers,
 * or return null if invalid.
 *
 * @param {unknown} raw
 * @returns {[number, number]|null}
 */
function parseTimeSignature(raw) {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const num = parsePositiveIntegerPart(raw[0]);
  const den = parsePositiveIntegerPart(raw[1]);
  return (num !== null && den !== null) ? [num, den] : null;
}

/**
 * Normalize a time signature into a [numerator, denominator] array of positive integers.
 *
 * @param {unknown} raw
 * @param {[number, number]} [fallback=[4, 4]]
 * @returns {[number, number]}
 */
function normalizeTimeSignature(raw, fallback = [4, 4]) {
  return parseTimeSignature(raw) ?? [fallback[0], fallback[1]];
}

module.exports = {
  parsePositiveBpm,
  normalizeBpm,
  parseTimeSignature,
  normalizeTimeSignature,
};
