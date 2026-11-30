import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  ExternalLink,
  Globe,
  Loader2,
  Plus,
  Save,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  DocumentRecord,
  ExtractionRecord,
  FieldEvidence,
  LineItemRecord,
  VendorVerificationRecord,
} from '../types/ap.ts';
import {
  normalizeSku,
  normalizeUom,
  validateAndReconcileExtraction,
} from '../lib/extractionValidator.ts';
import { formatCurrency } from '../lib/decimal.ts';
import { SourceDocumentViewer } from './SourceDocumentViewer.tsx';

interface ReviewWorkbenchViewProps {
  document: DocumentRecord;
  allDocuments: DocumentRecord[];
  authToken: string | null;
  isAuthenticated: boolean;
  organizationId: string;
  onSelectDocument: (docId: string) => void;
  onBackToQueue: () => void;
  onSaveAuditedExtraction: (
    docId: string,
    updatedExtraction: ExtractionRecord,
    reason: string,
  ) => Promise<void>;
  onRecordReviewDecision: (
    docId: string,
    decision: 'verified' | 'exception' | 'rejected',
    notes: string,
  ) => Promise<void>;
  onVendorVerified: (docId: string, record: VendorVerificationRecord) => void;
}

export function ReviewWorkbenchView({
  document: doc,
  allDocuments,
  authToken,
  isAuthenticated,
  organizationId,
  onSelectDocument,
  onBackToQueue,
  onSaveAuditedExtraction,
  onRecordReviewDecision,
  onVendorVerified,
}: ReviewWorkbenchViewProps) {
  const [draft, setDraft] = useState<ExtractionRecord>(doc.extraction);
  const [auditReason, setAuditReason] = useState('');
  const [activeEvidenceKey, setActiveEvidenceKey] = useState<string | null>(null);
  const [activeEvidence, setActiveEvidence] = useState<FieldEvidence | null>(null);
  const [activeEvidenceLabel, setActiveEvidenceLabel] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isDeciding, setIsDeciding] = useState(false);
  const [isSearchingVendor, setIsSearchingVendor] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; text: string } | null>(null);
  const [shadowGroundTruthJson, setShadowGroundTruthJson] = useState<string>('');
  const [shadowDocIdInput, setShadowDocIdInput] = useState<string>('');
  const [shadowEvalNote, setShadowEvalNote] = useState<string | null>(null);
  const [reviewStartedAt] = useState<number>(() => Date.now());

  useEffect(() => {
    setDraft(doc.extraction);
    setAuditReason('');
    setFeedback(null);
    setActiveEvidenceKey(null);
    setActiveEvidence(null);
    setActiveEvidenceLabel(null);
  }, [doc.id, doc.updatedAt]);

  // Live deterministic validation preview (exact decimal arithmetic)
  const liveValidation = useMemo(
    () => validateAndReconcileExtraction(doc.documentType, draft),
    [doc.documentType, draft],
  );

  const hasUnsavedChanges = useMemo(() => {
    return JSON.stringify(draft) !== JSON.stringify(doc.extraction);
  }, [draft, doc.extraction]);

  // Existing PO numbers in the organization for quick PO linking
  const orgPoNumbers = useMemo(() => {
    const nums = new Set<string>();
    for (const d of allDocuments) {
      if (d.documentType === 'purchase_order') {
        const ref = d.extraction.documentNumber ?? d.extraction.poReference;
        if (ref) nums.add(ref);
      }
    }
    return Array.from(nums);
  }, [allDocuments]);

  // Detect any fields where human-corrected values differ from the preserved original AI extraction
  const originalAiDiffs = useMemo(() => {
    const orig = doc.originalSnapshot;
    if (!orig) return [];
    const diffs: Array<{ label: string; aiValue: string; currentValue: string }> = [];
    const check = (label: string, a: string | null | undefined, b: string | null | undefined) => {
      if ((a ?? '') !== (b ?? '')) {
        diffs.push({ label, aiValue: a ?? '—', currentValue: b ?? '—' });
      }
    };
    check('Vendor Name', orig.vendorName, doc.extraction.vendorName);
    check('Vendor Tax ID', orig.vendorTaxId, doc.extraction.vendorTaxId);
    check('Document #', orig.documentNumber, doc.extraction.documentNumber);
    check('PO Reference', orig.poReference, doc.extraction.poReference);
    check('Subtotal', orig.subtotal, doc.extraction.subtotal);
    check('Tax', orig.taxAmount, doc.extraction.taxAmount);
    check('Freight', orig.shippingAmount, doc.extraction.shippingAmount);
    check('Discount', orig.discountAmount, doc.extraction.discountAmount);
    check('Grand Total', orig.totalAmount, doc.extraction.totalAmount);
    if (orig.lineItems.length !== doc.extraction.lineItems.length) {
      diffs.push({
        label: 'Line Count',
        aiValue: String(orig.lineItems.length),
        currentValue: String(doc.extraction.lineItems.length),
      });
    }
    return diffs;
  }, [doc.originalSnapshot, doc.extraction]);

  const focusFieldEvidence = (
    key: keyof ExtractionRecord['fieldEvidence'],
    label: string,
  ) => {
    setActiveEvidenceKey(key);
    setActiveEvidenceLabel(label);
    setActiveEvidence(doc.extraction.fieldEvidence[key] ?? null);
  };

  const focusLineEvidence = (line: LineItemRecord) => {
    setActiveEvidenceKey(`line-${line.lineNumber}`);
    setActiveEvidenceLabel(`Line ${line.lineNumber} (${line.normalizedSku ?? line.vendorSku ?? 'Item'})`);
    setActiveEvidence(line.evidence ?? null);
  };

  const updateHeaderField = <K extends keyof ExtractionRecord>(
    field: K,
    value: ExtractionRecord[K],
  ) => {
    setDraft((prev) => ({
      ...prev,
      [field]: value,
    }));
  };

  const updateLineField = (
    lineId: string,
    field: keyof LineItemRecord,
    value: string,
  ) => {
    setDraft((prev) => ({
      ...prev,
      lineItems: prev.lineItems.map((line) =>
        line.id === lineId ? { ...line, [field]: value } : line,
      ),
    }));
  };

  const handleAddLine = () => {
    const nextNum = draft.lineItems.length + 1;
    const newLine: LineItemRecord = {
      id: `li-manual-${Date.now()}`,
      lineNumber: nextNum,
      vendorSku: '',
      normalizedSku: null,
      description: '',
      quantity: '1',
      rawUom: 'EA',
      normalizedUom: 'EA',
      unitPrice: '0.00',
      lineTotal: '0.00',
      taxRate: null,
      taxAmount: null,
      evidence: {
        rawExcerpt: 'Manually added by AP reviewer',
        pageNumber: 1,
        confidence: 1,
      },
      mathStatus: 'exact',
      mathDelta: '0.00',
    };
    setDraft((prev) => ({ ...prev, lineItems: [...prev.lineItems, newLine] }));
  };

  const handleRemoveLine = (lineId: string) => {
    setDraft((prev) => ({
      ...prev,
      lineItems: prev.lineItems
        .filter((l) => l.id !== lineId)
        .map((l, idx) => ({ ...l, lineNumber: idx + 1 })),
    }));
  };

  const handleSave = async () => {
    setFeedback(null);
    if (auditReason.trim().length < 3) {
      setFeedback({
        type: 'error',
        text: 'Enter an audit reason (min 3 characters) explaining your financial modification before saving.',
      });
      return;
    }

    setIsSaving(true);
    try {
      await onSaveAuditedExtraction(doc.id, liveValidation.extraction, auditReason.trim());
      setAuditReason('');
      setFeedback({
        type: 'success',
        text: 'Audited changes saved (original AI extraction preserved) and three-way matching re-evaluated.',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save changes.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleDecision = async (decision: 'verified' | 'exception' | 'rejected') => {
    setFeedback(null);

    if (hasUnsavedChanges) {
      setFeedback({
        type: 'error',
        text: 'Save your pending financial field edits first so they are recorded in the audit log before changing review state.',
      });
      return;
    }

    const notes = auditReason.trim();
    const hasCritical = liveValidation.extraction.issues.some((i) => i.severity === 'critical');

    if (decision === 'verified' && (hasCritical || !liveValidation.mathVerified) && notes.length < 8) {
      setFeedback({
        type: 'error',
        text: 'This document still has unresolved math or missing-field exceptions. Correct them above, or enter an explicit human override justification (min 8 characters) to verify.',
      });
      return;
    }

    if ((decision === 'exception' || decision === 'rejected') && notes.length < 3) {
      setFeedback({
        type: 'error',
        text: 'Please provide a brief reason note before flagging an exception or rejecting this document.',
      });
      return;
    }

    setIsDeciding(true);
    try {
      await onRecordReviewDecision(
        doc.id,
        decision,
        notes || 'Human AP reviewer verified extracted figures against preserved source document.',
      );
      setAuditReason('');
      setFeedback({
        type: 'success',
        text:
          decision === 'verified'
            ? 'Document verified by human reviewer and unlocked for accounting export.'
            : decision === 'exception'
              ? 'Document flagged as an AP exception.'
              : 'Document marked rejected.',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to record review decision.',
      });
    } finally {
      setIsDeciding(false);
    }
  };

  const handleVerifyVendorSearch = async () => {
    if (!draft.vendorName?.trim()) {
      setFeedback({
        type: 'error',
        text: 'Enter a supplier / vendor name before running web verification.',
      });
      return;
    }

    setFeedback(null);
    setIsSearchingVendor(true);
    try {
      if (isAuthenticated && authToken) {
        const res = await fetch(
          `/api/orgs/${organizationId}/documents/${doc.id}/verify-vendor`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${authToken}`,
              'Content-Type': 'application/json',
            },
          },
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Vendor verification failed.');
        onVendorVerified(doc.id, data.vendorVerification as VendorVerificationRecord);
      } else {
        const res = await fetch('/api/ai/verify-vendor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            vendorName: draft.vendorName,
            vendorAddress: draft.vendorAddress,
            vendorTaxId: draft.vendorTaxId,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Vendor verification failed.');
        onVendorVerified(doc.id, {
          vendorName: data.vendorName,
          summary: data.summary,
          sources: data.sources ?? [],
          verifiedAt: data.verifiedAt,
          verifiedByEmail: 'demo.reviewer@pacificcoastsupply.com',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to complete supplier web check.',
      });
    } finally {
      setIsSearchingVendor(false);
    }
  };

  const confidenceLabel = (field: keyof ExtractionRecord['fieldEvidence']) => {
    const ev = doc.extraction.fieldEvidence[field];
    if (!ev) return null;
    const pct = Math.round(ev.confidence * 100);
    return (
      <span
        className={`font-mono tabular-nums text-[11px] ${
          ev.confidence < 0.85 ? 'text-amber-700 font-medium' : 'text-slate-400'
        }`}
      >
        {pct}%
      </span>
    );
  };

  return (
    <div className="space-y-4">
      {/* Workbench top strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-lg px-4 py-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBackToQueue}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Queue
          </button>
          <span className="text-slate-300" aria-hidden="true">
            /
          </span>
          <label htmlFor="workbench-doc-switcher" className="sr-only">
            Switch active review document
          </label>
          <select
            id="workbench-doc-switcher"
            value={doc.id}
            onChange={(e) => onSelectDocument(e.target.value)}
            className="h-8 pl-2.5 pr-8 text-xs font-mono font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 max-w-sm"
          >
            {allDocuments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.extraction.documentNumber ?? d.originalFilename} —{' '}
                {d.extraction.vendorName ?? 'Unknown'}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          {typeof liveValidation.extraction.averageConfidence === 'number' && (
            <>
              <span className="text-slate-500 whitespace-nowrap font-mono tabular-nums">
                AI Confidence:{' '}
                <strong className="text-slate-900 font-semibold">
                  {Math.round(liveValidation.extraction.averageConfidence * 100)}%
                </strong>
              </span>
              <span className="text-slate-300" aria-hidden="true">
                ·
              </span>
            </>
          )}
          <span className="text-slate-500 whitespace-nowrap">
            Math Check:{' '}
            <strong
              className={
                liveValidation.mathVerified ? 'text-emerald-700 font-semibold' : 'text-red-700 font-semibold'
              }
            >
              {liveValidation.mathVerified ? 'Exact Decimal Verified' : 'Discrepancy Detected'}
            </strong>
          </span>
          <span className="text-slate-300" aria-hidden="true">
            ·
          </span>
          <span className="inline-flex items-center gap-1.5 font-medium whitespace-nowrap">
            {doc.status === 'verified' ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                <span className="text-emerald-700">Human Verified</span>
              </>
            ) : doc.status === 'exception' ? (
              <>
                <AlertTriangle className="w-3.5 h-3.5 text-red-700" />
                <span className="text-red-700">Exception</span>
              </>
            ) : doc.status === 'rejected' ? (
              <>
                <XCircle className="w-3.5 h-3.5 text-slate-500" />
                <span className="text-slate-600">Rejected</span>
              </>
            ) : doc.status === 'pending_second_approval' ? (
              <>
                <ShieldCheck className="w-3.5 h-3.5 text-blue-700" />
                <span className="text-blue-700">Awaiting 2nd Approval</span>
              </>
            ) : (
              <>
                <Clock className="w-3.5 h-3.5 text-amber-700" />
                <span className="text-amber-700">Needs Human Review</span>
              </>
            )}
          </span>
        </div>
      </div>

      {/* Split pane: Source Document (Left) + Structured Extraction & Review (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        <div className="xl:col-span-5 xl:sticky xl:top-4">
          <SourceDocumentViewer
            document={doc}
            activeEvidenceKey={activeEvidenceKey}
            activeEvidence={activeEvidence}
            activeEvidenceLabel={activeEvidenceLabel}
            authToken={authToken}
          />
        </div>

        <div className="xl:col-span-7 space-y-5">
          {/* Preserved Original AI Extraction vs Human Corrections Audit Banner */}
          {originalAiDiffs.length > 0 && (
            <section
              aria-label="Human corrections compared to original AI extraction"
              className="bg-white border border-slate-200 rounded-lg overflow-hidden"
            >
              <div className="px-4 py-2.5 border-b border-slate-200 bg-blue-50/50 flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-blue-700" />
                  Human Corrections Audited ({originalAiDiffs.length} field{originalAiDiffs.length === 1 ? '' : 's'} edited)
                </h2>
                <span className="text-[11px] text-slate-600">
                  Original AI extraction archived immutably
                </span>
              </div>
              <div className="divide-y divide-slate-100 text-xs">
                {originalAiDiffs.map((diff) => (
                  <div
                    key={diff.label}
                    className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums"
                  >
                    <span className="font-sans font-medium text-slate-700">{diff.label}</span>
                    <span className="text-[11px]">
                      <span className="text-slate-500 line-through mr-2">AI: {diff.aiValue}</span>
                      <span className="text-blue-700 font-semibold">Corrected: {diff.currentValue}</span>
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
          {/* Deterministic Validation Issues Panel */}
          {liveValidation.extraction.issues.length > 0 && (
            <section
              aria-label="Deterministic validation exceptions"
              className="bg-white border border-slate-200 rounded-lg overflow-hidden"
            >
              <div className="px-4 py-2.5 border-b border-slate-200 bg-amber-50/60 flex items-center justify-between">
                <h2 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-700" />
                  Deterministic Review Flags ({liveValidation.extraction.issues.length})
                </h2>
                <span className="text-[11px] text-slate-600">
                  Evaluated with exact fixed-point decimal math
                </span>
              </div>
              <ul className="divide-y divide-slate-100 text-xs">
                {liveValidation.extraction.issues.map((issue) => (
                  <li key={issue.id} className="px-4 py-2.5 flex items-start justify-between gap-3">
                    <div className="space-y-0.5">
                      <p className="font-medium text-slate-900">
                        <span
                          className={
                            issue.severity === 'critical'
                              ? 'text-red-700 mr-1.5'
                              : 'text-amber-700 mr-1.5'
                          }
                        >
                          [{issue.severity === 'critical' ? 'Critical' : 'Review'}]
                        </span>
                        {issue.message}
                      </p>
                      {(issue.expectedValue || issue.extractedValue) && (
                        <p className="font-mono text-[11px] text-slate-600 tabular-nums">
                          Expected: {issue.expectedValue ?? '—'} · Extracted:{' '}
                          {issue.extractedValue ?? '—'}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Structured Header Fields */}
          <section
            aria-label="Structured document header fields"
            className="bg-white border border-slate-200 rounded-lg overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Extracted Header &amp; Financial Summary
                </h2>
                <p className="text-xs text-slate-500">
                  Focus any input to highlight its verbatim source-document evidence.
                </p>
              </div>
              <button
                type="button"
                onClick={handleVerifyVendorSearch}
                disabled={isSearchingVendor || !draft.vendorName?.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
              >
                {isSearchingVendor ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Globe className="w-3.5 h-3.5 text-blue-700" />
                )}
                {isSearchingVendor ? 'Checking Web Sources…' : 'Verify Supplier (Web Search)'}
              </button>
            </div>

            {/* Google Search Grounding Supplier Verification Panel */}
            {doc.vendorVerification && (
              <div className="px-4 py-3 bg-blue-50/40 border-b border-slate-200 text-xs space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900 flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-blue-700" />
                    Supplier Web Verification · {doc.vendorVerification.vendorName}
                  </span>
                  <span className="font-mono text-[11px] text-slate-500">
                    Grounded via Google Search
                  </span>
                </div>
                <p className="text-slate-700 leading-relaxed whitespace-pre-line">
                  {doc.vendorVerification.summary}
                </p>
                {doc.vendorVerification.sources.length > 0 && (
                  <div className="pt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span className="text-[11px] font-medium text-slate-500">Sources:</span>
                    {doc.vendorVerification.sources.map((src) => (
                      <a
                        key={src.uri}
                        href={src.uri}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline"
                      >
                        <span className="truncate max-w-[220px]">{src.title}</span>
                        <ExternalLink className="w-3 h-3 shrink-0" />
                      </a>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <div className="sm:col-span-2">
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="field-vendorName" className="text-xs font-medium text-slate-700">
                    Supplier / Vendor Name
                  </label>
                  {confidenceLabel('vendorName')}
                </div>
                <input
                  id="field-vendorName"
                  type="text"
                  value={draft.vendorName ?? ''}
                  onFocus={() => focusFieldEvidence('vendorName', 'Vendor Name')}
                  onChange={(e) => updateHeaderField('vendorName', e.target.value || null)}
                  className="w-full h-9 px-3 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="field-vendorTaxId" className="text-xs font-medium text-slate-700">
                    Vendor Tax ID / EIN
                  </label>
                  {confidenceLabel('vendorTaxId')}
                </div>
                <input
                  id="field-vendorTaxId"
                  type="text"
                  value={draft.vendorTaxId ?? ''}
                  onFocus={() => focusFieldEvidence('vendorTaxId', 'Vendor Tax ID')}
                  onChange={(e) => updateHeaderField('vendorTaxId', e.target.value || null)}
                  placeholder="Missing"
                  className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="field-documentNumber" className="text-xs font-medium text-slate-700">
                    Document #
                  </label>
                  {confidenceLabel('documentNumber')}
                </div>
                <input
                  id="field-documentNumber"
                  type="text"
                  value={draft.documentNumber ?? ''}
                  onFocus={() => focusFieldEvidence('documentNumber', 'Document Number')}
                  onChange={(e) => updateHeaderField('documentNumber', e.target.value || null)}
                  className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="field-poReference" className="text-xs font-medium text-slate-700">
                    PO Reference
                  </label>
                  {confidenceLabel('poReference')}
                </div>
                <input
                  id="field-poReference"
                  type="text"
                  list="org-po-suggestions"
                  value={draft.poReference ?? ''}
                  onFocus={() => focusFieldEvidence('poReference', 'PO Reference')}
                  onChange={(e) => updateHeaderField('poReference', e.target.value || null)}
                  placeholder="Unlinked — enter PO #"
                  className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
                {orgPoNumbers.length > 0 && (
                  <datalist id="org-po-suggestions">
                    {orgPoNumbers.map((poNum) => (
                      <option key={poNum} value={poNum} />
                    ))}
                  </datalist>
                )}
              </div>

              <div>
                <label htmlFor="field-currency" className="block text-xs font-medium text-slate-700 mb-1">
                  Currency
                </label>
                <select
                  id="field-currency"
                  value={draft.currency}
                  onChange={(e) => updateHeaderField('currency', e.target.value)}
                  className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="USD">USD</option>
                  <option value="CAD">CAD</option>
                  <option value="EUR">EUR</option>
                  <option value="GBP">GBP</option>
                </select>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="field-documentDate" className="text-xs font-medium text-slate-700">
                    Document Date
                  </label>
                  {confidenceLabel('documentDate')}
                </div>
                <input
                  id="field-documentDate"
                  type="text"
                  value={draft.documentDate ?? ''}
                  onFocus={() => focusFieldEvidence('documentDate', 'Document Date')}
                  onChange={(e) => updateHeaderField('documentDate', e.target.value || null)}
                  placeholder="YYYY-MM-DD"
                  className="w-full h-9 px-3 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="field-dueDate" className="text-xs font-medium text-slate-700">
                    Payment Due Date
                  </label>
                  {confidenceLabel('dueDate')}
                </div>
                <input
                  id="field-dueDate"
                  type="text"
                  value={draft.dueDate ?? ''}
                  onFocus={() => focusFieldEvidence('dueDate', 'Due Date')}
                  onChange={(e) => updateHeaderField('dueDate', e.target.value || null)}
                  placeholder="YYYY-MM-DD"
                  className="w-full h-9 px-3 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              {doc.documentType !== 'packing_slip' && (
                <>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="field-subtotal" className="text-xs font-medium text-slate-700">
                        Subtotal
                      </label>
                      {confidenceLabel('subtotal')}
                    </div>
                    <input
                      id="field-subtotal"
                      type="text"
                      value={draft.subtotal ?? ''}
                      onFocus={() => focusFieldEvidence('subtotal', 'Subtotal')}
                      onChange={(e) => updateHeaderField('subtotal', e.target.value || null)}
                      className="w-full h-9 px-3 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="field-taxAmount" className="text-xs font-medium text-slate-700">
                        Tax
                      </label>
                      {confidenceLabel('taxAmount')}
                    </div>
                    <input
                      id="field-taxAmount"
                      type="text"
                      value={draft.taxAmount ?? ''}
                      onFocus={() => focusFieldEvidence('taxAmount', 'Tax Amount')}
                      onChange={(e) => updateHeaderField('taxAmount', e.target.value || null)}
                      className="w-full h-9 px-3 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="field-shippingAmount" className="text-xs font-medium text-slate-700">
                        Freight / Shipping
                      </label>
                      {confidenceLabel('shippingAmount')}
                    </div>
                    <input
                      id="field-shippingAmount"
                      type="text"
                      value={draft.shippingAmount ?? ''}
                      onFocus={() => focusFieldEvidence('shippingAmount', 'Freight / Shipping')}
                      onChange={(e) => updateHeaderField('shippingAmount', e.target.value || null)}
                      className="w-full h-9 px-3 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="field-discountAmount" className="text-xs font-medium text-slate-700">
                        Discount
                      </label>
                      {confidenceLabel('discountAmount')}
                    </div>
                    <input
                      id="field-discountAmount"
                      type="text"
                      value={draft.discountAmount ?? ''}
                      onFocus={() => focusFieldEvidence('discountAmount', 'Discount')}
                      onChange={(e) => updateHeaderField('discountAmount', e.target.value || null)}
                      placeholder="0.00"
                      className="w-full h-9 px-3 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="field-totalAmount" className="text-xs font-semibold text-slate-900">
                        Grand Total
                      </label>
                      {confidenceLabel('totalAmount')}
                    </div>
                    <input
                      id="field-totalAmount"
                      type="text"
                      value={draft.totalAmount ?? ''}
                      onFocus={() => focusFieldEvidence('totalAmount', 'Grand Total')}
                      onChange={(e) => updateHeaderField('totalAmount', e.target.value || null)}
                      className="w-full h-9 px-3 text-xs font-mono font-semibold tabular-nums text-right bg-slate-50 border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>
                </>
              )}
            </div>
          </section>

          {/* Line Items & SKU/UOM Normalization Grid */}
          <section
            aria-label="Line items and SKU normalization"
            className="bg-white border border-slate-200 rounded-lg overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Line Items &amp; SKU / UOM Normalization ({liveValidation.extraction.lineItems.length})
                </h2>
                <p className="text-xs text-slate-500">
                  Click any row to inspect source-document evidence and exact arithmetic delta.
                </p>
              </div>
              <button
                type="button"
                onClick={handleAddLine}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Line
              </button>
            </div>

            <div className="divide-y divide-slate-200">
              {liveValidation.extraction.lineItems.map((line) => {
                const normSku = normalizeSku(line.vendorSku) ?? '—';
                const normUom = normalizeUom(line.rawUom ?? line.normalizedUom).normalized;
                const isSelected = activeEvidenceKey === `line-${line.lineNumber}`;

                return (
                  <div
                    key={line.id}
                    onClick={() => focusLineEvidence(line)}
                    className={`p-3.5 space-y-2.5 transition-colors ${
                      isSelected
                        ? 'bg-blue-50/50'
                        : line.mathStatus === 'mismatch'
                          ? 'bg-red-50/40'
                          : 'hover:bg-slate-50/60'
                    }`}
                  >
                    {/* Tier 1: Line #, SKU -> Norm, Description, Math Status, Delete */}
                    <div className="grid grid-cols-12 gap-2.5 items-end">
                      <div className="col-span-4 sm:col-span-3">
                        <div className="flex items-center justify-between mb-1">
                          <label
                            htmlFor={`li-sku-${line.id}`}
                            className="text-[11px] font-medium text-slate-600"
                          >
                            #{line.lineNumber} SKU
                          </label>
                          <span className="text-[10px] font-mono text-slate-500 truncate">
                            {normSku}
                          </span>
                        </div>
                        <input
                          id={`li-sku-${line.id}`}
                          type="text"
                          aria-label={`Line ${line.lineNumber} Vendor SKU`}
                          value={line.vendorSku ?? ''}
                          onChange={(e) => updateLineField(line.id, 'vendorSku', e.target.value)}
                          className="w-full h-8 px-2.5 text-xs font-mono bg-white border border-slate-200 rounded focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </div>

                      <div className="col-span-7 sm:col-span-8">
                        <label
                          htmlFor={`li-desc-${line.id}`}
                          className="block text-[11px] font-medium text-slate-600 mb-1"
                        >
                          Item Description
                        </label>
                        <input
                          id={`li-desc-${line.id}`}
                          type="text"
                          aria-label={`Line ${line.lineNumber} Description`}
                          value={line.description}
                          onChange={(e) => updateLineField(line.id, 'description', e.target.value)}
                          className="w-full h-8 px-2.5 text-xs bg-white border border-slate-200 rounded focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </div>

                      <div className="col-span-1 flex justify-end">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveLine(line.id);
                          }}
                          aria-label={`Remove line ${line.lineNumber}`}
                          className="h-8 w-8 inline-flex items-center justify-center text-slate-400 hover:text-red-700 hover:bg-red-50 rounded transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Tier 2: Quantity, UOM -> Std, Unit Price, Extended Total, Exact Math Verification */}
                    <div className="grid grid-cols-2 sm:grid-cols-12 gap-2.5 items-end">
                      <div className="sm:col-span-2">
                        <label
                          htmlFor={`li-qty-${line.id}`}
                          className="block text-[11px] font-medium text-slate-600 mb-1"
                        >
                          Quantity
                        </label>
                        <input
                          id={`li-qty-${line.id}`}
                          type="text"
                          aria-label={`Line ${line.lineNumber} Quantity`}
                          value={line.quantity}
                          onChange={(e) => updateLineField(line.id, 'quantity', e.target.value)}
                          className="w-full h-8 px-2.5 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </div>

                      <div className="sm:col-span-3">
                        <div className="flex items-center justify-between mb-1">
                          <label
                            htmlFor={`li-uom-${line.id}`}
                            className="text-[11px] font-medium text-slate-600"
                          >
                            UOM
                          </label>
                          <span className="text-[10px] font-mono text-slate-500">
                            Std: {normUom}
                          </span>
                        </div>
                        <input
                          id={`li-uom-${line.id}`}
                          type="text"
                          aria-label={`Line ${line.lineNumber} Raw UOM`}
                          value={line.rawUom ?? line.normalizedUom}
                          onChange={(e) => updateLineField(line.id, 'rawUom', e.target.value)}
                          className="w-full h-8 px-2.5 text-xs font-mono bg-white border border-slate-200 rounded focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </div>

                      {doc.documentType !== 'packing_slip' && (
                        <>
                          <div className="sm:col-span-2">
                            <label
                              htmlFor={`li-price-${line.id}`}
                              className="block text-[11px] font-medium text-slate-600 mb-1"
                            >
                              Unit Price
                            </label>
                            <input
                              id={`li-price-${line.id}`}
                              type="text"
                              aria-label={`Line ${line.lineNumber} Unit Price`}
                              value={line.unitPrice}
                              onChange={(e) =>
                                updateLineField(line.id, 'unitPrice', e.target.value)
                              }
                              className="w-full h-8 px-2.5 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded focus:outline-none focus:ring-2 focus:ring-blue-600"
                            />
                          </div>

                          <div className="sm:col-span-3">
                            <label
                              htmlFor={`li-total-${line.id}`}
                              className="block text-[11px] font-medium text-slate-600 mb-1"
                            >
                              Extended Total
                            </label>
                            <input
                              id={`li-total-${line.id}`}
                              type="text"
                              aria-label={`Line ${line.lineNumber} Extended Total`}
                              value={line.lineTotal}
                              onChange={(e) =>
                                updateLineField(line.id, 'lineTotal', e.target.value)
                              }
                              className={`w-full h-8 px-2.5 text-xs font-mono tabular-nums text-right bg-white border rounded focus:outline-none focus:ring-2 focus:ring-blue-600 ${
                                line.mathStatus === 'mismatch'
                                  ? 'border-red-400 text-red-800 font-semibold'
                                  : 'border-slate-200'
                              }`}
                            />
                          </div>

                          <div className="col-span-2 sm:col-span-2 h-8 flex items-center justify-end font-mono tabular-nums text-xs whitespace-nowrap">
                            {line.mathStatus === 'exact' ? (
                              <span className="text-emerald-700 font-medium">Exact</span>
                            ) : (
                              <span className="text-red-700 font-semibold">
                                Δ {formatCurrency(line.mathDelta, draft.currency)}
                              </span>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Human Review & Audited Governance Action Bar */}
          <section
            aria-label="Human review and audit controls"
            className="bg-white border border-slate-200 rounded-lg p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200">
              <p className="text-xs font-semibold text-slate-900">
                Human Approval &amp; Audit Control
              </p>
              <p className="text-[11px] text-slate-500">
                AI extractions cannot self-approve financial transactions.
              </p>
            </div>

            <div>
              <label
                htmlFor="audit-reason-input"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Audit Reason / Human Review Notes (required for edits, exceptions, or overrides)
              </label>
              <input
                id="audit-reason-input"
                type="text"
                value={auditReason}
                onChange={(e) => setAuditReason(e.target.value)}
                placeholder="e.g. Corrected Line 2 extended total from $462.00 to $450.00 per vendor credit memo"
                className="w-full h-9 px-3 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            {feedback && (
              <div
                role="alert"
                className={`p-3 rounded-md text-xs border ${
                  feedback.type === 'error'
                    ? 'bg-red-50 text-red-800 border-red-200'
                    : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                }`}
              >
                {feedback.text}
              </div>
            )}

            {doc.status === 'pending_second_approval' && doc.primaryApprovedByEmail && (
              <p className="text-xs text-blue-800 bg-blue-50 border border-blue-200 rounded-md px-3 py-2">
                Primary approval recorded by <span className="font-medium">{doc.primaryApprovedByEmail}</span>.
                A second distinct user with Controller or Admin role must co-sign before export.
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <button
                type="button"
                onClick={handleSave}
                disabled={isSaving || !hasUnsavedChanges}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                {isSaving ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Save className="w-3.5 h-3.5" />
                )}
                Save Audited Changes
              </button>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleDecision('exception')}
                  disabled={isDeciding}
                  className="px-3.5 py-2 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-md hover:bg-red-50 disabled:opacity-50 transition-colors whitespace-nowrap"
                >
                  Flag Exception
                </button>
                <button
                  type="button"
                  onClick={() => handleDecision('verified')}
                  disabled={isDeciding}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
                >
                  {isDeciding ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  {doc.status === 'pending_second_approval'
                    ? 'Co-Sign & Verify Document'
                    : 'Approve & Verify Document'}
                </button>
              </div>
            </div>

            <details className="mt-4 border border-slate-200 rounded-md bg-slate-50/70 p-3 text-xs">
              <summary className="cursor-pointer font-semibold text-slate-700 select-none">
                Shadow Pilot Evaluation &amp; Ground-Truth Comparison (Non-Posting)
              </summary>
              <div className="mt-3 space-y-3 text-slate-700">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 bg-white border border-slate-200 rounded p-2.5">
                  <div>
                    <div className="text-[11px] text-slate-500">Raw AI Snapshot</div>
                    <div className="font-medium truncate">
                      {doc.originalSnapshot ? `${doc.originalSnapshot.modelUsed} (${doc.originalSnapshot.lineItems.length} lines)` : 'Unavailable'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Human Edits (Disagreements)</div>
                    <div className="font-medium">{originalAiDiffs.length} header/line diff(s)</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Deterministic Outcome</div>
                    <div className="font-medium">
                      {liveValidation.recommendedStatus} ({liveValidation.mathVerified ? 'math OK' : 'math issue'})
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Session Review Time</div>
                    <div className="font-medium">{Math.max(1, Math.round((Date.now() - reviewStartedAt) / 1000))}s</div>
                  </div>
                </div>

                {isAuthenticated && authToken && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={shadowDocIdInput}
                        onChange={(e) => setShadowDocIdInput(e.target.value)}
                        placeholder="Shadow Doc ID (e.g. SDOC-xxxxxx)"
                        className="h-8 px-2.5 text-xs bg-white border border-slate-200 rounded w-56"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          if (!shadowDocIdInput.trim()) {
                            setShadowEvalNote('Enter a Shadow Doc ID from /shadow-pilot/ingest.');
                            return;
                          }
                          try {
                            const parsedOverride = shadowGroundTruthJson.trim()
                              ? JSON.parse(shadowGroundTruthJson)
                              : null;
                            const payloadGt = parsedOverride ?? {
                              vendorName: draft.vendorName,
                              vendorTaxId: draft.vendorTaxId,
                              documentNumber: draft.documentNumber,
                              poReference: draft.poReference,
                              documentDate: draft.documentDate,
                              dueDate: draft.dueDate,
                              currency: draft.currency,
                              subtotal: draft.subtotal,
                              taxAmount: draft.taxAmount,
                              shippingAmount: draft.shippingAmount,
                              discountAmount: draft.discountAmount,
                              totalAmount: draft.totalAmount,
                              mathVerified: liveValidation.mathVerified,
                              lineItems: draft.lineItems.map((l) => ({
                                lineNumber: l.lineNumber,
                                vendorSku: l.vendorSku ?? '',
                                normalizedSku: normalizeSku(l.normalizedSku ?? l.vendorSku) ?? '',
                                description: l.description,
                                quantity: l.quantity,
                                rawUom: l.rawUom ?? 'EA',
                                normalizedUom: normalizeUom(l.normalizedUom ?? l.rawUom).normalized,
                                unitPrice: l.unitPrice,
                                lineTotal: l.lineTotal,
                              })),
                              workload: {
                                reviewerEmail: 'reviewer@authorized-pilot',
                                reviewedAt: new Date().toISOString(),
                                humanReviewDurationMs: Math.max(1000, Date.now() - reviewStartedAt),
                                exceptionResolutionDurationMs: liveValidation.mathVerified ? 0 : Math.max(1000, Date.now() - reviewStartedAt),
                                notes: auditReason || 'Verified via ReviewWorkbenchView',
                              },
                            };
                            const resp = await fetch(
                              `/api/orgs/${organizationId}/shadow-pilot/documents/${encodeURIComponent(shadowDocIdInput.trim())}/ground-truth`,
                              {
                                method: 'PUT',
                                headers: {
                                  'Content-Type': 'application/json',
                                  Authorization: `Bearer ${authToken}`,
                                },
                                body: JSON.stringify({
                                  humanGroundTruth: payloadGt,
                                  correctedExtraction: draft,
                                }),
                              },
                            );
                            const json = await resp.json();
                            if (!resp.ok) throw new Error(json.error || 'Failed to save shadow ground truth.');
                            setShadowEvalNote(`Saved ground truth for ${shadowDocIdInput.trim()} (raw AI snapshot preserved).`);
                          } catch (err) {
                            setShadowEvalNote(err instanceof Error ? err.message : 'Failed to save shadow ground truth.');
                          }
                        }}
                        className="px-3 py-1.5 bg-slate-800 text-white rounded text-xs hover:bg-slate-700"
                      >
                        Record Shadow Ground Truth
                      </button>
                    </div>
                    <textarea
                      value={shadowGroundTruthJson}
                      onChange={(e) => setShadowGroundTruthJson(e.target.value)}
                      placeholder="Optional raw JSON override for human-verified ground truth (leave blank to establish from current verified reviewer fields)"
                      rows={2}
                      className="w-full p-2 text-[11px] font-mono bg-white border border-slate-200 rounded"
                    />
                    {shadowEvalNote && <div className="text-[11px] text-slate-600">{shadowEvalNote}</div>}
                  </div>
                )}
              </div>
            </details>
          </section>
        </div>
      </div>
    </div>
  );
}
