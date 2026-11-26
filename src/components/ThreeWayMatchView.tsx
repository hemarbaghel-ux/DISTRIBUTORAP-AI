import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileWarning,
  Loader2,
  Plus,
  RefreshCw,
  Scale,
  Trash2,
} from 'lucide-react';
import {
  DocumentRecord,
  MatchOutcome,
  ThreeWayMatchResult,
  UnitConversionRule,
} from '../types/ap.ts';
import {
  runOrganizationThreeWayMatches,
  ThreeWayToleranceConfig,
} from '../lib/threeWayMatch.ts';
import { formatCurrency, formatQty, tryParseDecimal } from '../lib/decimal.ts';

interface ThreeWayMatchViewProps {
  documents: DocumentRecord[];
  persistedResults?: ThreeWayMatchResult[] | null;
  unitConversions: UnitConversionRule[];
  isAuthenticated: boolean;
  onOpenDocument: (docId: string) => void;
  onRunMatching?: (tolerances: ThreeWayToleranceConfig) => Promise<void>;
  onAddUnitConversion?: (rule: {
    sku?: string | null;
    fromUom: string;
    toUom: string;
    multiplier: string;
  }) => Promise<void>;
  onDeleteUnitConversion?: (ruleId: string) => Promise<void>;
}

const OUTCOME_BADGE: Record<MatchOutcome, { label: string; colorClass: string; icon: 'ok' | 'warn' | 'err' }> = {
  MATCH: { label: 'MATCH', colorClass: 'text-emerald-700', icon: 'ok' },
  MATCH_WITH_TOLERANCE: { label: 'MATCH_WITH_TOLERANCE', colorClass: 'text-emerald-700', icon: 'ok' },
  QUANTITY_EXCEPTION: { label: 'QUANTITY_EXCEPTION', colorClass: 'text-red-700', icon: 'err' },
  PRICE_EXCEPTION: { label: 'PRICE_EXCEPTION', colorClass: 'text-red-700', icon: 'err' },
  VENDOR_EXCEPTION: { label: 'VENDOR_EXCEPTION', colorClass: 'text-red-700', icon: 'err' },
  UNLINKED_PO: { label: 'UNLINKED_PO', colorClass: 'text-amber-700', icon: 'warn' },
  MISSING_GOODS_RECEIPT: { label: 'MISSING_GOODS_RECEIPT', colorClass: 'text-amber-700', icon: 'warn' },
  DUPLICATE_INVOICE: { label: 'DUPLICATE_INVOICE', colorClass: 'text-red-700', icon: 'err' },
  INSUFFICIENT_EVIDENCE: { label: 'INSUFFICIENT_EVIDENCE', colorClass: 'text-red-700', icon: 'err' },
  MANUAL_REVIEW_REQUIRED: { label: 'MANUAL_REVIEW_REQUIRED', colorClass: 'text-amber-700', icon: 'warn' },
};

export function ThreeWayMatchView({
  documents,
  persistedResults,
  unitConversions,
  isAuthenticated,
  onOpenDocument,
  onRunMatching,
  onAddUnitConversion,
  onDeleteUnitConversion,
}: ThreeWayMatchViewProps) {
  const [priceTolerance, setPriceTolerance] = useState('0.00');
  const [qtyTolerance, setQtyTolerance] = useState('0');
  const [taxTolerance, setTaxTolerance] = useState('0.02');
  const [freightTolerance, setFreightTolerance] = useState('0.00');
  const [isRunning, setIsRunning] = useState(false);

  const [showUomPanel, setShowUomPanel] = useState(false);
  const [newSku, setNewSku] = useState('');
  const [newFromUom, setNewFromUom] = useState('CS');
  const [newToUom, setNewToUom] = useState('EA');
  const [newMultiplier, setNewMultiplier] = useState('12');
  const [uomError, setUomError] = useState<string | null>(null);

  const tolerances: ThreeWayToleranceConfig = useMemo(
    () => ({
      unitPriceTolerance: tryParseDecimal(priceTolerance) !== null ? priceTolerance : '0.00',
      quantityTolerance: tryParseDecimal(qtyTolerance) !== null ? qtyTolerance : '0',
      taxTolerance: tryParseDecimal(taxTolerance) !== null ? taxTolerance : '0.02',
      freightTolerance: tryParseDecimal(freightTolerance) !== null ? freightTolerance : '0.00',
    }),
    [priceTolerance, qtyTolerance, taxTolerance, freightTolerance],
  );

  // Live deterministic calculation (always in sync with current tolerances & unit conversions)
  const liveComputed = useMemo(
    () =>
      runOrganizationThreeWayMatches(documents, {
        tolerances,
        unitConversions,
      }),
    [documents, tolerances, unitConversions],
  );

  const matchResults =
    isAuthenticated &&
    persistedResults &&
    persistedResults.length > 0 &&
    priceTolerance === '0.00' &&
    qtyTolerance === '0' &&
    taxTolerance === '0.02' &&
    freightTolerance === '0.00'
      ? persistedResults
      : liveComputed;

  const handleRunServerMatch = async () => {
    if (!onRunMatching) return;
    setIsRunning(true);
    try {
      await onRunMatching(tolerances);
    } finally {
      setIsRunning(false);
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setUomError(null);
    const mult = tryParseDecimal(newMultiplier);
    if (!mult || mult <= 0n) {
      setUomError('Multiplier must be a positive decimal number (e.g. 12).');
      return;
    }
    if (!onAddUnitConversion) return;
    try {
      await onAddUnitConversion({
        sku: newSku.trim() || null,
        fromUom: newFromUom.trim(),
        toUom: newToUom.trim(),
        multiplier: newMultiplier.trim(),
      });
      setNewSku('');
    } catch (err) {
      setUomError(err instanceof Error ? err.message : 'Failed to save unit conversion rule.');
    }
  };

  return (
    <div className="space-y-6">
      {/* Deterministic tolerance & UOM conversion controls */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Deterministic Three-Way Matching Engine
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Compares Supplier Invoice vs. Purchase Order vs. Aggregated Goods Receipts in exact BigInt decimal math.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <div className="flex items-center gap-1.5">
              <label htmlFor="tol-price" className="text-xs font-medium text-slate-600 whitespace-nowrap">
                Price ($)
              </label>
              <input
                id="tol-price"
                type="text"
                value={priceTolerance}
                onChange={(e) => setPriceTolerance(e.target.value)}
                className="w-16 h-8 px-2 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <label htmlFor="tol-qty" className="text-xs font-medium text-slate-600 whitespace-nowrap">
                Qty
              </label>
              <input
                id="tol-qty"
                type="text"
                value={qtyTolerance}
                onChange={(e) => setQtyTolerance(e.target.value)}
                className="w-14 h-8 px-2 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <label htmlFor="tol-tax" className="text-xs font-medium text-slate-600 whitespace-nowrap">
                Tax ($)
              </label>
              <input
                id="tol-tax"
                type="text"
                value={taxTolerance}
                onChange={(e) => setTaxTolerance(e.target.value)}
                className="w-16 h-8 px-2 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <label htmlFor="tol-freight" className="text-xs font-medium text-slate-600 whitespace-nowrap">
                Freight ($)
              </label>
              <input
                id="tol-freight"
                type="text"
                value={freightTolerance}
                onChange={(e) => setFreightTolerance(e.target.value)}
                className="w-16 h-8 px-2 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <button
              type="button"
              onClick={() => setShowUomPanel((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 h-8 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 whitespace-nowrap"
            >
              <Scale className="w-3.5 h-3.5" />
              UOM Rules ({unitConversions.length})
            </button>

            {isAuthenticated && onRunMatching && (
              <button
                type="button"
                onClick={handleRunServerMatch}
                disabled={isRunning}
                className="inline-flex items-center gap-1.5 px-3 h-8 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
              >
                {isRunning ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                Persist Match Run
              </button>
            )}
          </div>
        </div>

        {/* Organization UOM Conversion Rules Panel */}
        {showUomPanel && (
          <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/70 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-900">
                Organization Unit-of-Measure Conversions (e.g. 1 CS = 12 EA)
              </p>
              <span className="text-[11px] text-slate-500">
                Applied deterministically during Invoice / PO / Receipt comparisons
              </span>
            </div>

            <form onSubmit={handleAddRule} className="flex flex-wrap items-end gap-2">
              <div>
                <label htmlFor="uom-sku" className="block text-[11px] text-slate-600 mb-1">
                  SKU Scope (optional)
                </label>
                <input
                  id="uom-sku"
                  type="text"
                  value={newSku}
                  onChange={(e) => setNewSku(e.target.value)}
                  placeholder="Org-wide if blank"
                  className="w-36 h-8 px-2.5 text-xs font-mono bg-white border border-slate-200 rounded-md"
                />
              </div>
              <div>
                <label htmlFor="uom-from" className="block text-[11px] text-slate-600 mb-1">
                  From UOM (1)
                </label>
                <input
                  id="uom-from"
                  type="text"
                  value={newFromUom}
                  onChange={(e) => setNewFromUom(e.target.value)}
                  className="w-20 h-8 px-2.5 text-xs font-mono bg-white border border-slate-200 rounded-md"
                />
              </div>
              <div>
                <label htmlFor="uom-mult" className="block text-[11px] text-slate-600 mb-1">
                  Equals Qty
                </label>
                <input
                  id="uom-mult"
                  type="text"
                  value={newMultiplier}
                  onChange={(e) => setNewMultiplier(e.target.value)}
                  className="w-20 h-8 px-2.5 text-xs font-mono text-right bg-white border border-slate-200 rounded-md"
                />
              </div>
              <div>
                <label htmlFor="uom-to" className="block text-[11px] text-slate-600 mb-1">
                  To UOM
                </label>
                <input
                  id="uom-to"
                  type="text"
                  value={newToUom}
                  onChange={(e) => setNewToUom(e.target.value)}
                  className="w-20 h-8 px-2.5 text-xs font-mono bg-white border border-slate-200 rounded-md"
                />
              </div>
              <button
                type="submit"
                className="inline-flex items-center gap-1 px-3 h-8 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Rule
              </button>
            </form>

            {uomError && (
              <p role="alert" className="text-xs text-red-700">
                {uomError}
              </p>
            )}

            {unitConversions.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {unitConversions.map((r) => (
                  <div
                    key={r.id}
                    className="inline-flex items-center gap-2 px-2.5 py-1 bg-white border border-slate-200 rounded text-xs font-mono text-slate-800"
                  >
                    <span>
                      {r.sku ? `[${r.sku}] ` : ''}1 {r.fromUom} = {formatQty(r.multiplier)} {r.toUom}
                    </span>
                    {onDeleteUnitConversion && (
                      <button
                        type="button"
                        onClick={() => onDeleteUnitConversion(r.id)}
                        aria-label={`Delete UOM rule 1 ${r.fromUom} to ${r.toUom}`}
                        className="text-slate-400 hover:text-red-700"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {matchResults.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg py-12 px-6 text-center">
          <p className="text-sm font-semibold text-slate-900">
            No supplier invoices available for matching
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Ingest supplier invoices alongside matching purchase orders and goods receipts to evaluate variances.
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          {matchResults.map((match) => {
            const badge = OUTCOME_BADGE[match.outcome] ?? OUTCOME_BADGE.MANUAL_REVIEW_REQUIRED;
            return (
              <section
                key={match.invoiceDocId}
                className="bg-white border border-slate-200 rounded-lg overflow-hidden"
              >
                <div className="px-4 py-3 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="font-semibold text-slate-900">{match.vendorName}</span>
                    <span className="text-slate-300" aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={() => onOpenDocument(match.invoiceDocId)}
                      className="font-mono font-medium text-blue-700 hover:underline"
                    >
                      Invoice {match.invoiceNumber}
                    </button>
                    <span className="text-slate-300" aria-hidden="true">·</span>
                    {match.poDocId ? (
                      <button
                        type="button"
                        onClick={() => onOpenDocument(match.poDocId!)}
                        className="font-mono text-blue-700 hover:underline"
                      >
                        PO {match.poReference}
                      </button>
                    ) : (
                      <span className="font-mono text-amber-700">PO Missing ({match.poReference})</span>
                    )}
                    <span className="text-slate-300" aria-hidden="true">·</span>
                    {match.packingSlipDocIds && match.packingSlipDocIds.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => onOpenDocument(match.packingSlipDocIds[0])}
                        className="font-mono text-blue-700 hover:underline"
                      >
                        {match.packingSlipDocIds.length === 1
                          ? 'Goods Receipt Linked'
                          : `${match.packingSlipDocIds.length} Goods Receipts Aggregated`}
                      </button>
                    ) : (
                      <span className="text-amber-700">Goods Receipt Missing</span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-xs">
                    <span className="font-mono tabular-nums text-slate-700">
                      Net Variance:{' '}
                      <strong
                        className={
                          match.totalVariance === '0.00' ? 'text-emerald-700' : 'text-red-700'
                        }
                      >
                        {formatCurrency(match.totalVariance)}
                      </strong>
                    </span>
                    <span
                      className={`inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold whitespace-nowrap ${badge.colorClass}`}
                    >
                      {badge.icon === 'ok' ? (
                        <CheckCircle2 className="w-3.5 h-3.5" />
                      ) : badge.icon === 'warn' ? (
                        <FileWarning className="w-3.5 h-3.5" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5" />
                      )}
                      {badge.label}
                    </span>
                  </div>
                </div>

                {/* Explanation & Tax/Freight Variance Strip */}
                <div className="px-4 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2 text-xs">
                  <p className="text-slate-700">{match.explanation}</p>
                  {(match.taxVariance !== '0.00' ||
                    match.freightVariance !== '0.00' ||
                    match.discountVariance !== '0.00') && (
                    <div className="flex items-center gap-3 font-mono text-[11px] text-slate-600 tabular-nums">
                      <span>Tax Δ: {formatCurrency(match.taxVariance)}</span>
                      <span>Freight Δ: {formatCurrency(match.freightVariance)}</span>
                      {match.discountVariance !== '0.00' && (
                        <span>Discount Δ: {formatCurrency(match.discountVariance)}</span>
                      )}
                    </div>
                  )}
                </div>

                {match.exceptions.length > 1 && (
                  <div className="px-4 py-2.5 bg-red-50/40 border-b border-slate-200">
                    <ul className="space-y-1 text-xs text-red-800">
                      {match.exceptions.map((ex, i) => (
                        <li key={i}>• {ex}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500">
                        <th className="py-2 px-4">SKU / Match</th>
                        <th className="py-2 px-4">Description</th>
                        <th className="py-2 px-3">UOM</th>
                        <th className="py-2 px-3 text-right">PO Qty</th>
                        <th className="py-2 px-3 text-right">Rec Qty</th>
                        <th className="py-2 px-3 text-right">Inv Qty</th>
                        <th className="py-2 px-3 text-right">PO Price</th>
                        <th className="py-2 px-3 text-right">Inv Price</th>
                        <th className="py-2 px-3 text-right">Ext Variance</th>
                        <th className="py-2 px-4 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {match.lines.map((line, idx) => (
                        <tr key={`${line.sku}-${idx}`} className="hover:bg-slate-50/70">
                          <td className="py-2.5 px-4 font-mono text-slate-900 whitespace-nowrap">
                            <div>{line.sku}</div>
                            {line.matchMethod === 'description_candidate' && (
                              <span className="text-[10px] text-amber-700 font-sans">
                                Candidate PO SKU: {line.matchedPoSku ?? '—'} (
                                {Math.round((line.descriptionSimilarity ?? 0) * 100)}%)
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-slate-700 max-w-[220px]">
                            <div className="truncate">{line.description}</div>
                            {line.uomConversionApplied && (
                              <span className="text-[10px] font-mono text-blue-700">
                                UOM: {line.uomConversionApplied}
                              </span>
                            )}
                            {line.backorderQty && (
                              <span className="block text-[10px] font-mono text-slate-500">
                                Backorder remaining: {line.backorderQty} {line.uom}
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-600">{line.uom}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                            {formatQty(line.poQty)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                            {formatQty(line.receivedQty)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-medium text-slate-900">
                            {formatQty(line.invoicedQty)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                            {formatCurrency(line.poUnitPrice)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-medium text-slate-900">
                            {formatCurrency(line.invoicedUnitPrice)}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono tabular-nums font-medium ${
                              line.amountVariance === '0.00' ? 'text-emerald-700' : 'text-red-700'
                            }`}
                          >
                            {formatCurrency(line.amountVariance)}
                          </td>
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
                            {line.status === 'matched' || line.status === 'partial_receipt' ? (
                              <span className="text-emerald-700 font-medium">
                                {line.status === 'partial_receipt' ? 'Partial Match' : 'Matched'}
                              </span>
                            ) : line.status === 'matched_with_tolerance' ? (
                              <span className="text-emerald-700 font-medium">Within Tol</span>
                            ) : line.status === 'qty_variance' ? (
                              <span className="text-red-700 font-medium">Qty Variance</span>
                            ) : line.status === 'price_variance' ? (
                              <span className="text-red-700 font-medium">Price Variance</span>
                            ) : line.status === 'uom_mismatch' ? (
                              <span className="text-red-700 font-medium">UOM Mismatch</span>
                            ) : line.status === 'sku_candidate_review' ? (
                              <span className="text-amber-700 font-medium">SKU Review</span>
                            ) : (
                              <span className="text-amber-700 font-medium">
                                {line.status === 'missing_po_line' ? 'No PO Line' : 'No Receipt'}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
