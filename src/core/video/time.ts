/** Exact fraction with a safe-integer numerator and a positive safe-integer denominator. */
export interface Rational {
  readonly numerator: number;
  readonly denominator: number;
}

/** Seconds per tick, with both parts positive safe integers. One timeline tick is one frame. */
export type TimeBase = Rational;

function safeInteger(value: number, name: string): bigint {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a safe integer`);
  }
  return BigInt(value);
}

function positiveInteger(value: number, name: string): bigint {
  const integer = safeInteger(value, name);
  if (integer <= 0n) {
    throw new RangeError(`${name} must be positive`);
  }
  return integer;
}

function reduce(numerator: bigint, denominator: bigint): Rational {
  let divisor = numerator < 0n ? -numerator : numerator;
  let remainder = denominator;
  while (remainder !== 0n) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  const reducedNumerator = Number(numerator / divisor);
  const reducedDenominator = Number(denominator / divisor);
  if (!Number.isSafeInteger(reducedNumerator) || !Number.isSafeInteger(reducedDenominator)) {
    throw new RangeError('Converted timestamp is outside the safe integer range');
  }
  return { numerator: reducedNumerator, denominator: reducedDenominator };
}

/**
 * Convert a signed integer tick offset between time bases and add an optional origin in
 * destination ticks. Returns a reduced fraction of destination ticks, without rounding.
 * Throws RangeError for invalid input or an exact result outside the safe integer range.
 */
export function convertTicks(
  ticks: number,
  from: TimeBase,
  to: TimeBase,
  origin: Rational = { numerator: 0, denominator: 1 },
): Rational {
  return convertTimestamp({ numerator: ticks, denominator: 1 }, from, to, origin);
}

/** Convert fractional ticks without rounding or multiplying time bases as JavaScript numbers. */
export function convertTimestamp(
  ticks: Rational,
  from: TimeBase,
  to: TimeBase,
  origin: Rational = { numerator: 0, denominator: 1 },
): Rational {
  const offsetNumerator =
    safeInteger(ticks.numerator, 'Ticks') *
    positiveInteger(from.numerator, 'Source time base numerator') *
    positiveInteger(to.denominator, 'Destination time base denominator');
  const offsetDenominator =
    positiveInteger(ticks.denominator, 'Tick denominator') *
    positiveInteger(from.denominator, 'Source time base denominator') *
    positiveInteger(to.numerator, 'Destination time base numerator');
  const originNumerator = safeInteger(origin.numerator, 'Origin numerator');
  const originDenominator = positiveInteger(origin.denominator, 'Origin denominator');
  return reduce(
    offsetNumerator * originDenominator + originNumerator * offsetDenominator,
    offsetDenominator * originDenominator,
  );
}

/** Compare an exact timestamp to an integer tick in the same time base. */
export function compareToTick(timestamp: Rational, tick: number): -1 | 0 | 1 {
  const numerator = safeInteger(timestamp.numerator, 'Timestamp numerator');
  const denominator = positiveInteger(timestamp.denominator, 'Timestamp denominator');
  const difference = numerator - safeInteger(tick, 'Tick') * denominator;
  if (difference === 0n) return 0;
  return difference < 0n ? -1 : 1;
}
