import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDecimal,
  divDecimal,
  formatCurrency,
  formatDecimal,
  mulDecimal,
  parseDecimal,
  roundToCents,
  subDecimal,
  sumDecimals,
} from './decimal';

test('exact decimal addition avoids IEEE-754 float error (0.1 + 0.2 === 0.30)', () => {
  const a = parseDecimal('0.1');
  const b = parseDecimal('0.2');
  const sum = addDecimal(a, b);
  assert.equal(formatDecimal(sum, 2), '0.30');
  assert.equal(sum, parseDecimal('0.30'));
});

test('exact decimal multiplication and banker rounding', () => {
  // 24 * 18.75 = 450.00
  const line = mulDecimal(parseDecimal('24'), parseDecimal('18.75'));
  assert.equal(formatDecimal(line, 2), '450.00');

  // Fractional unit price: 3 * 0.005 = 0.015 -> half-even rounds to 0.02
  const halfUpToEven = roundToCents(mulDecimal(parseDecimal('3'), parseDecimal('0.005')));
  assert.equal(formatDecimal(halfUpToEven, 2), '0.02');

  // 5 * 0.005 = 0.025 -> half-even rounds to 0.02
  const halfDownToEven = roundToCents(mulDecimal(parseDecimal('5'), parseDecimal('0.005')));
  assert.equal(formatDecimal(halfDownToEven, 2), '0.02');
});

test('exact decimal division handles UOM price conversion and guards divide-by-zero', () => {
  // $60.00 per case / 12 EA per case = $5.0000 per EA
  const perEach = divDecimal(parseDecimal('60.00'), parseDecimal('12'));
  assert.equal(formatDecimal(perEach, 2), '5.00');

  // 100 / 3 = 33.3333 at scale 4
  const repeating = divDecimal(parseDecimal('100'), parseDecimal('3'));
  assert.equal(formatDecimal(repeating, 4), '33.3333');

  assert.throws(() => divDecimal(parseDecimal('10'), parseDecimal('0')));
});

test('exact subtraction detects $0.01 penny discrepancy', () => {
  const expected = parseDecimal('4825.50');
  const billed = parseDecimal('4825.51');
  const delta = subDecimal(billed, expected);
  assert.equal(formatDecimal(delta, 2), '0.01');
});

test('currency formatting and sumDecimals handle large wholesale totals accurately', () => {
  const values = [parseDecimal('$12,450.75'), parseDecimal('3,199.25'), parseDecimal('0.01')];
  const total = sumDecimals(values);
  assert.equal(formatCurrency(total, 'USD'), '$15,650.01');
});

test('parseDecimal rejects malformed numeric strings', () => {
  assert.throws(() => parseDecimal('12.34.56'));
  assert.throws(() => parseDecimal('NaN'));
  assert.throws(() => parseDecimal(''));
});
