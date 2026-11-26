import { UnitConversionRule } from '../types/ap.ts';
import {
  divDecimal,
  ExactDecimal,
  formatDecimal,
  mulDecimal,
  tryParseDecimal,
} from './decimal.ts';
import { normalizeSku, normalizeUom } from './extractionValidator.ts';

export interface UomConversionResult {
  ok: boolean;
  convertedQty: ExactDecimal | null;
  convertedUnitPrice: ExactDecimal | null;
  appliedRuleDescription: string | null;
  reason?: string;
}

/**
 * Deterministically converts a quantity and optional unit price from `fromUom`
 * to `toUom` using organization `unit_conversions` rules in exact BigInt decimal math.
 *
 * Rule semantics: 1 rule.fromUom = rule.multiplier * rule.toUom
 * Example: 1 CS = 12 EA -> multiplier = "12"
 *  - Converting 2 CS -> EA: qty = 2 * 12 = 24 EA; unitPrice = $60/CS / 12 = $5/EA
 *  - Converting 24 EA -> CS: qty = 24 / 12 = 2 CS; unitPrice = $5/EA * 12 = $60/CS
 */
export function convertUomAmount(params: {
  quantity: ExactDecimal;
  unitPrice?: ExactDecimal | null;
  fromUom: string;
  toUom: string;
  sku?: string | null;
  rules: UnitConversionRule[];
}): UomConversionResult {
  const srcUom = normalizeUom(params.fromUom).normalized;
  const dstUom = normalizeUom(params.toUom).normalized;

  if (srcUom === dstUom) {
    return {
      ok: true,
      convertedQty: params.quantity,
      convertedUnitPrice: params.unitPrice ?? null,
      appliedRuleDescription: null,
    };
  }

  const normSku = normalizeSku(params.sku);

  // Prefer SKU-specific rules over organization-wide rules
  const orderedRules = [...params.rules].sort((a, b) => {
    const aSku = normalizeSku(a.sku);
    const bSku = normalizeSku(b.sku);
    const aMatchesSku = normSku && aSku === normSku ? 1 : 0;
    const bMatchesSku = normSku && bSku === normSku ? 1 : 0;
    return bMatchesSku - aMatchesSku;
  });

  for (const rule of orderedRules) {
    const ruleSku = normalizeSku(rule.sku);
    if (ruleSku && (!normSku || ruleSku !== normSku)) {
      continue;
    }

    const rFrom = normalizeUom(rule.fromUom).normalized;
    const rTo = normalizeUom(rule.toUom).normalized;
    const mult = tryParseDecimal(rule.multiplier);
    if (mult === null || mult <= 0n) continue;

    // Direct conversion: 1 srcUom = mult * dstUom
    if (rFrom === srcUom && rTo === dstUom) {
      const convertedQty = mulDecimal(params.quantity, mult);
      const convertedUnitPrice =
        params.unitPrice !== null && params.unitPrice !== undefined
          ? divDecimal(params.unitPrice, mult)
          : null;
      return {
        ok: true,
        convertedQty,
        convertedUnitPrice,
        appliedRuleDescription: `1 ${srcUom} = ${formatDecimal(mult, 4).replace(/\.?0+$/, '')} ${dstUom}`,
      };
    }

    // Inverse conversion: 1 dstUom = mult * srcUom => qty / mult, price * mult
    if (rFrom === dstUom && rTo === srcUom) {
      const convertedQty = divDecimal(params.quantity, mult);
      const convertedUnitPrice =
        params.unitPrice !== null && params.unitPrice !== undefined
          ? mulDecimal(params.unitPrice, mult)
          : null;
      return {
        ok: true,
        convertedQty,
        convertedUnitPrice,
        appliedRuleDescription: `1 ${dstUom} = ${formatDecimal(mult, 4).replace(/\.?0+$/, '')} ${srcUom} (inverse)`,
      };
    }
  }

  return {
    ok: false,
    convertedQty: null,
    convertedUnitPrice: null,
    appliedRuleDescription: null,
    reason: `No unit conversion rule found to convert "${srcUom}" to "${dstUom}"${normSku ? ` for SKU ${normSku}` : ''}.`,
  };
}
