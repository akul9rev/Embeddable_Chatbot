'use strict';

/**
 * Canonical AND-Constraint Intersection Algebra (v4.10)
 *
 * Guarantees for every semantic field (`price`, `stock`, `rating`, `discount`):
 *   - Commutative:  intersect(A, B) === intersect(B, A)
 *   - Associative:  intersect(intersect(A, B), C) === intersect(A, intersect(B, C))
 *   - Idempotent:   intersect(A, A) === A
 *   - Strongest lower bound wins; on tie, EXCLUSIVE (`>`) dominates INCLUSIVE (`>=`)
 *   - Strongest upper bound wins; on tie, EXCLUSIVE (`<`) dominates INCLUSIVE (`<=`)
 *   - Equality (`= v`) intersects BOTH lower (`>= v`) and upper (`<= v`), so it is
 *     automatically validated against every other bound!
 *   - Contradiction detected whenever `min > max` OR `min === max && (!minInclusive || !maxInclusive)`.
 *   - Never mixes different semantic fields or OR expressions.
 */

function emptyBound(field) {
  return {
    field,
    min: null,
    minInclusive: true,
    max: null,
    maxInclusive: true,
    exact: null,
    contradictory: false,
    reason: null,
    currency: null
  };
}

function normalizeBoundState(state) {
  const out = { ...state };
  if (out.min !== null && out.max !== null) {
    if (out.min > out.max) {
      out.contradictory = true;
      out.reason = 'min_greater_than_max';
      out.exact = null;
    } else if (out.min === out.max) {
      if (!out.minInclusive || !out.maxInclusive) {
        out.contradictory = true;
        out.reason = 'exclusive_equal_bounds';
        out.exact = null;
      } else {
        out.contradictory = false;
        out.reason = null;
        out.exact = out.min;
      }
    } else {
      out.contradictory = false;
      out.reason = null;
      out.exact = null;
    }
  } else {
    out.contradictory = false;
    out.reason = null;
    out.exact = null;
  }
  return out;
}

function applyLower(state, value, inclusive) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return state;
  const v = Number(value);
  const inc = Boolean(inclusive);
  if (state.min === null || v > state.min) {
    return normalizeBoundState({ ...state, min: v, minInclusive: inc });
  }
  if (v === state.min) {
    // Exclusive (`false`) strictly dominates inclusive (`true`)
    return normalizeBoundState({ ...state, minInclusive: state.minInclusive && inc });
  }
  return state;
}

function applyUpper(state, value, inclusive) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return state;
  const v = Number(value);
  const inc = Boolean(inclusive);
  if (state.max === null || v < state.max) {
    return normalizeBoundState({ ...state, max: v, maxInclusive: inc });
  }
  if (v === state.max) {
    // Exclusive (`false`) strictly dominates inclusive (`true`)
    return normalizeBoundState({ ...state, maxInclusive: state.maxInclusive && inc });
  }
  return state;
}

/**
 * Intersects a single typed constraint (`>`, `>=`, `<`, `<=`, `=`, `between`)
 * into a field's canonical bound state.
 */
function intersectSingleConstraint(state, c) {
  if (!c || typeof c !== 'object') return state;
  let next = state || emptyBound(c.field || 'unknown');
  if (c.currency && !next.currency) {
    next = { ...next, currency: String(c.currency).toUpperCase() };
  }
  const op = String(c.op || '').toLowerCase();
  if (op === 'between') {
    const a = Number(c.min);
    const b = Number(c.max);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      next = applyLower(next, lo, c.minInclusive !== false);
      next = applyUpper(next, hi, c.maxInclusive !== false);
    }
    return next;
  }
  if (op === '=' || op === '==' || op === 'eq') {
    next = applyLower(next, c.value, true);
    next = applyUpper(next, c.value, true);
    return next;
  }
  if (op === '>') return applyLower(next, c.value, false);
  if (op === '>=') return applyLower(next, c.value, true);
  if (op === '<') return applyUpper(next, c.value, false);
  if (op === '<=') return applyUpper(next, c.value, true);
  return next;
}

/**
 * Intersects an array of typed constraints grouped independently by `field`.
 * Returns `{ byField: { [field]: canonicalBound }, contradictions: [...] }`.
 */
function intersectConstraintsByField(constraints = []) {
  const byField = {};
  for (const c of constraints) {
    if (!c || !c.field) continue;
    const f = String(c.field);
    if (!byField[f]) byField[f] = emptyBound(f);
    byField[f] = intersectSingleConstraint(byField[f], c);
  }
  const contradictions = Object.values(byField).filter(b => b.contradictory);
  return { byField, contradictions };
}

/**
 * Evaluates whether a numeric value satisfies a canonical field bound
 * (used by independent reference verification / property-based tests).
 */
function matchesCanonicalBound(value, bound) {
  if (!bound) return true;
  if (bound.contradictory) return false;
  if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) return false;
  const v = Number(value);
  if (bound.min !== null) {
    if (bound.minInclusive ? v < bound.min : v <= bound.min) return false;
  }
  if (bound.max !== null) {
    if (bound.maxInclusive ? v > bound.max : v >= bound.max) return false;
  }
  return true;
}

/**
 * Formats a canonical bound preserving EXACT inclusive vs exclusive boundary wording:
 *   - stock > 2 AND stock < 4       -> "with stock above 2 and below 4"
 *   - stock >= 2 AND stock <= 4     -> "with stock at least 2 and at most 4"
 *   - stock = 3                     -> "with stock equal to 3"
 *   - price > 100 AND price < 300   -> "priced above ₹100 and below ₹300"
 *   - price >= 100 AND price <= 300 -> "priced between ₹100 and ₹300"
 */
function formatBoundLabel(field, bound, opts = {}) {
  if (!bound || (bound.min === null && bound.max === null)) return '';
  const fmtVal = opts.formatValue || (v => String(v));
  const fmtUnit = opts.formatUnit || ((v, s) => `${v} ${Math.abs(Number(v)) === 1 ? s : `${s}s`}`);

  if (field === 'stock') {
    if (bound.exact !== null) return `with stock equal to ${bound.exact}`;
    if (bound.min !== null && bound.max !== null) {
      const loTxt = bound.minInclusive ? `at least ${bound.min}` : `above ${bound.min}`;
      const hiTxt = bound.maxInclusive ? `at most ${bound.max}` : `below ${bound.max}`;
      return `with stock ${loTxt} and ${hiTxt}`;
    }
    if (bound.min !== null) {
      return bound.minInclusive
        ? `with at least ${fmtUnit(bound.min, 'unit')} in stock`
        : `with more than ${fmtUnit(bound.min, 'unit')} in stock`;
    }
    return bound.maxInclusive
      ? `with at most ${fmtUnit(bound.max, 'unit')} in stock`
      : `with fewer than ${fmtUnit(bound.max, 'unit')} in stock`;
  }

  if (field === 'price') {
    if (bound.exact !== null) return `priced equal to ${fmtVal(bound.exact)}`;
    if (bound.min !== null && bound.max !== null) {
      if (bound.minInclusive && bound.maxInclusive) {
        return `priced between ${fmtVal(bound.min)} and ${fmtVal(bound.max)}`;
      }
      const loTxt = bound.minInclusive ? `at least ${fmtVal(bound.min)}` : `above ${fmtVal(bound.min)}`;
      const hiTxt = bound.maxInclusive ? `at most ${fmtVal(bound.max)}` : `below ${fmtVal(bound.max)}`;
      return `priced ${loTxt} and ${hiTxt}`;
    }
    if (bound.min !== null) {
      return bound.minInclusive ? `at or above ${fmtVal(bound.min)}` : `over ${fmtVal(bound.min)}`;
    }
    return bound.maxInclusive ? `at or below ${fmtVal(bound.max)}` : `under ${fmtVal(bound.max)}`;
  }

  return '';
}

module.exports = {
  emptyBound,
  intersectSingleConstraint,
  intersectConstraintsByField,
  matchesCanonicalBound,
  formatBoundLabel
};
