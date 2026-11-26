/**
 * Exact fixed-point decimal arithmetic engine backed by BigInt.
 * Internal scale is 4 decimal places (10,000 units per 1.0000) so unit prices
 * and fractional quantities never suffer IEEE-754 binary floating-point drift.
 */

const SCALE = 4;
const SCALE_FACTOR = 10000n;

export type ExactDecimal = bigint;

/**
 * Parses a decimal string into a fixed-point BigInt (scale 4).
 * Uses half-even (banker's) rounding if input has more than 4 fractional digits.
 * Throws if the string is not a valid finite decimal number.
 */
export function parseDecimal(raw: string | number | null | undefined): ExactDecimal {
  if (raw === null || raw === undefined) {
    throw new Error('Decimal value is required');
  }

  const cleaned = String(raw)
    .trim()
    .replace(/[$,\s]/g, '');

  if (!cleaned) {
    throw new Error('Decimal value is empty');
  }

  const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!match) {
    throw new Error(`Invalid decimal format: "${raw}"`);
  }

  const negative = match[1] === '-';
  const intPart = match[2];
  const fracPart = match[3] ?? '';

  let scaled: bigint;
  if (fracPart.length <= SCALE) {
    const paddedFrac = fracPart.padEnd(SCALE, '0');
    scaled = BigInt(intPart) * SCALE_FACTOR + BigInt(paddedFrac);
  } else {
    const keepFrac = fracPart.slice(0, SCALE);
    const remainder = fracPart.slice(SCALE);
    scaled = BigInt(intPart) * SCALE_FACTOR + BigInt(keepFrac);
    scaled = applyBankersRounding(scaled, remainder);
  }

  return negative ? -scaled : scaled;
}

export function tryParseDecimal(raw: string | number | null | undefined): ExactDecimal | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  try {
    return parseDecimal(raw);
  } catch {
    return null;
  }
}

function applyBankersRounding(base: bigint, remainderDigits: string): bigint {
  const firstRem = Number(remainderDigits[0] ?? '0');
  const restNonZero = /[1-9]/.test(remainderDigits.slice(1));

  if (firstRem > 5 || (firstRem === 5 && restNonZero)) {
    return base + 1n;
  }
  if (firstRem === 5 && !restNonZero) {
    return base % 2n === 0n ? base : base + 1n;
  }
  return base;
}

export function addDecimal(a: ExactDecimal, b: ExactDecimal): ExactDecimal {
  return a + b;
}

export function subDecimal(a: ExactDecimal, b: ExactDecimal): ExactDecimal {
  return a - b;
}

export function absDecimal(a: ExactDecimal): ExactDecimal {
  return a < 0n ? -a : a;
}

/**
 * Exact multiplication of two scale-4 fixed-point values, rounded with banker's
 * half-even rounding back to scale 4.
 */
export function mulDecimal(a: ExactDecimal, b: ExactDecimal): ExactDecimal {
  const product = a * b;
  const negative = product < 0n;
  const absProduct = negative ? -product : product;

  const quotient = absProduct / SCALE_FACTOR;
  const rem = absProduct % SCALE_FACTOR;
  const half = SCALE_FACTOR / 2n;

  let rounded = quotient;
  if (rem > half) {
    rounded = quotient + 1n;
  } else if (rem === half) {
    rounded = quotient % 2n === 0n ? quotient : quotient + 1n;
  }

  return negative ? -rounded : rounded;
}

/**
 * Exact division of two scale-4 fixed-point values (a / b), rounded with
 * banker's half-even rounding back to scale 4. Throws on division by zero.
 */
export function divDecimal(a: ExactDecimal, b: ExactDecimal): ExactDecimal {
  if (b === 0n) {
    throw new Error('Division by zero in exact decimal arithmetic');
  }
  const negative = (a < 0n) !== (b < 0n);
  const absA = a < 0n ? -a : a;
  const absB = b < 0n ? -b : b;

  const numerator = absA * SCALE_FACTOR;
  const quotient = numerator / absB;
  const rem = numerator % absB;
  const twiceRem = rem * 2n;

  let rounded = quotient;
  if (twiceRem > absB) {
    rounded = quotient + 1n;
  } else if (twiceRem === absB) {
    rounded = quotient % 2n === 0n ? quotient : quotient + 1n;
  }

  return negative ? -rounded : rounded;
}

/**
 * Rounds a scale-4 fixed-point value to 2 decimal places (currency cents) using
 * half-even banker's rounding, returning a scale-4 BigInt with trailing 00.
 */
export function roundToCents(value: ExactDecimal): ExactDecimal {
  const negative = value < 0n;
  const absVal = negative ? -value : value;
  const divisor = 100n;
  const quotient = absVal / divisor;
  const rem = absVal % divisor;
  const half = 50n;

  let rounded = quotient;
  if (rem > half) {
    rounded = quotient + 1n;
  } else if (rem === half) {
    rounded = quotient % 2n === 0n ? quotient : quotient + 1n;
  }

  const res = rounded * divisor;
  return negative ? -res : res;
}

export function sumDecimals(values: ExactDecimal[]): ExactDecimal {
  return values.reduce((acc, v) => acc + v, 0n);
}

export function compareDecimal(a: ExactDecimal, b: ExactDecimal): -1 | 0 | 1 {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Formats a scale-4 BigInt to a canonical fixed-point string (2 or 4 decimals).
 */
export function formatDecimal(value: ExactDecimal, decimals: 2 | 4 = 2): string {
  const working = decimals === 2 ? roundToCents(value) : value;
  const negative = working < 0n;
  const absVal = negative ? -working : working;

  const intPart = absVal / SCALE_FACTOR;
  const fracFull = (absVal % SCALE_FACTOR).toString().padStart(SCALE, '0');
  const fracPart = decimals === 2 ? fracFull.slice(0, 2) : fracFull;

  return `${negative ? '-' : ''}${intPart.toString()}.${fracPart}`;
}

export function formatCurrency(
  raw: string | ExactDecimal | null | undefined,
  currency = 'USD',
): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  const dec = typeof raw === 'bigint' ? raw : tryParseDecimal(raw);
  if (dec === null) return String(raw);

  const formatted = formatDecimal(dec, 2);
  const negative = formatted.startsWith('-');
  const unsigned = negative ? formatted.slice(1) : formatted;
  const [intStr, fracStr] = unsigned.split('.');
  const withCommas = intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

  const symbol = currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : currency === 'CAD' ? 'CA$' : '$';
  return `${negative ? '-' : ''}${symbol}${withCommas}.${fracStr}`;
}

export function formatQty(raw: string | ExactDecimal | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  const dec = typeof raw === 'bigint' ? raw : tryParseDecimal(raw);
  if (dec === null) return String(raw);
  const full = formatDecimal(dec, 4);
  return full.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}
