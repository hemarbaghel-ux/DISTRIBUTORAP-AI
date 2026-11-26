import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Loader2,
  Search,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import {
  ApExceptionRecord,
  ExceptionReviewStatus,
  MatchOutcome,
} from '../types/ap.ts';
import { formatCurrency, sumDecimals, tryParseDecimal } from '../lib/decimal.ts';

interface ExceptionDashboardViewProps {
  exceptions: ApExceptionRecord[];
  onOpenDocument: (docId: string) => void;
  onResolveException: (
    exceptionId: string,
    reviewStatus: ExceptionReviewStatus,
    resolutionNotes: string,
  ) => Promise<void>;
}

const OUTCOME_LABELS: Record<MatchOutcome, string> = {
  MATCH: 'Match',
  MATCH_WITH_TOLERANCE: 'Match w/ Tolerance',
  QUANTITY_EXCEPTION: 'Quantity Exception',
  PRICE_EXCEPTION: 'Price Exception',
  VENDOR_EXCEPTION: 'Vendor Exception',
  UNLINKED_PO: 'Unlinked PO',
  MISSING_GOODS_RECEIPT: 'Missing Goods Receipt',
  DUPLICATE_INVOICE: 'Duplicate Invoice',
  INSUFFICIENT_EVIDENCE: 'Insufficient Evidence',
  MANUAL_REVIEW_REQUIRED: 'Manual Review Required',
};

const REVIEW_STATUS_LABELS: Record<ExceptionReviewStatus, string> = {
  open: 'Open',
  in_review: 'In Review',
  resolved: 'Resolved',
  overridden: 'Overridden',
  rejected: 'Rejected',
};

export function ExceptionDashboardView({
  exceptions,
  onOpenDocument,
  onResolveException,
}: ExceptionDashboardViewProps) {
  const [categoryFilter, setCategoryFilter] = useState<'all' | MatchOutcome>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | ExceptionReviewStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [notesById, setNotesById] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; text: string } | null>(null);

  const summary = useMemo(() => {
    const open = exceptions.filter((e) => e.reviewStatus === 'open').length;
    const inReview = exceptions.filter((e) => e.reviewStatus === 'in_review').length;
    const closed = exceptions.filter(
      (e) =>
        e.reviewStatus === 'resolved' ||
        e.reviewStatus === 'overridden' ||
        e.reviewStatus === 'rejected',
    ).length;

    const openExposure = sumDecimals(
      exceptions
        .filter((e) => e.reviewStatus === 'open' || e.reviewStatus === 'in_review')
        .map((e) => tryParseDecimal(e.amountAffected))
        .filter((v): v is bigint => v !== null),
    );

    return {
      open,
      inReview,
      closed,
      openExposure: formatCurrency(openExposure, 'USD'),
    };
  }, [exceptions]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return exceptions.filter((ex) => {
      if (categoryFilter !== 'all' && ex.category !== categoryFilter) return false;
      if (statusFilter !== 'all' && ex.reviewStatus !== statusFilter) return false;
      if (!q) return true;
      return [
        ex.documentNumber,
        ex.supplierName,
        ex.poReference,
        ex.category,
        ex.explanation,
        ex.expectedValue,
        ex.actualValue,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [exceptions, categoryFilter, statusFilter, searchQuery]);

  const handleAction = async (ex: ApExceptionRecord, nextStatus: ExceptionReviewStatus) => {
    setFeedback(null);
    const notes = (notesById[ex.id] ?? '').trim();
    if (notes.length < 4) {
      setFeedback({
        type: 'error',
        text: 'Enter resolution notes (at least 4 characters) explaining your human AP decision before saving.',
      });
      return;
    }

    setSubmittingId(ex.id);
    try {
      await onResolveException(ex.id, nextStatus, notes);
      setNotesById((prev) => ({ ...prev, [ex.id]: '' }));
      setFeedback({
        type: 'success',
        text: `Exception on ${ex.documentNumber} updated to "${REVIEW_STATUS_LABELS[nextStatus]}" and logged in the audit trail.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to update exception status.',
      });
    } finally {
      setSubmittingId(null);
    }
  };

  const renderReviewStatus = (status: ExceptionReviewStatus) => {
    if (status === 'resolved' || status === 'overridden') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          {REVIEW_STATUS_LABELS[status]}
        </span>
      );
    }
    if (status === 'rejected') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 whitespace-nowrap">
          <XCircle className="w-3.5 h-3.5 shrink-0" />
          {REVIEW_STATUS_LABELS[status]}
        </span>
      );
    }
    if (status === 'in_review') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 whitespace-nowrap">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          {REVIEW_STATUS_LABELS[status]}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 whitespace-nowrap">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        {REVIEW_STATUS_LABELS[status]}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Flat single-elevation KPI strip matching DocumentQueueView */}
      <section
        aria-label="Accounts payable exception summary"
        className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200"
      >
        <div className="p-4">
          <p className="text-xs font-medium text-slate-500">Open Exceptions</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-red-700">
            {summary.open}
          </p>
          <p className="mt-1 text-xs text-slate-500">Require human resolution</p>
        </div>
        <div className="p-4">
          <p className="text-xs font-medium text-slate-500">In AP Review</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-blue-700">
            {summary.inReview}
          </p>
          <p className="mt-1 text-xs text-slate-500">Assigned / awaiting supplier</p>
        </div>
        <div className="p-4">
          <p className="text-xs font-medium text-slate-500">Resolved &amp; Audited</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-emerald-700">
            {summary.closed}
          </p>
          <p className="mt-1 text-xs text-slate-500">Logged in approvals &amp; audit trail</p>
        </div>
        <div className="p-4">
          <p className="text-xs font-medium text-slate-500">Open Dollar Exposure</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
            {summary.openExposure}
          </p>
          <p className="mt-1 text-xs text-slate-500">Exact decimal amount affected</p>
        </div>
      </section>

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

      {/* Exception Queue Table */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 px-4 py-3 border-b border-slate-200">
          <div
            role="group"
            aria-label="Filter exceptions by review status"
            className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-md self-start"
          >
            {(
              [
                ['all', 'All'],
                ['open', 'Open'],
                ['in_review', 'In Review'],
                ['resolved', 'Resolved'],
                ['overridden', 'Overridden'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  statusFilter === key
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <label htmlFor="exception-category-filter" className="sr-only">
              Filter by exception category
            </label>
            <select
              id="exception-category-filter"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as 'all' | MatchOutcome)}
              className="h-9 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All Exception Categories</option>
              <option value="QUANTITY_EXCEPTION">Quantity Exception</option>
              <option value="PRICE_EXCEPTION">Price Exception</option>
              <option value="VENDOR_EXCEPTION">Vendor Exception</option>
              <option value="UNLINKED_PO">Unlinked PO</option>
              <option value="MISSING_GOODS_RECEIPT">Missing Goods Receipt</option>
              <option value="DUPLICATE_INVOICE">Duplicate Invoice</option>
              <option value="INSUFFICIENT_EVIDENCE">Insufficient Evidence</option>
              <option value="MANUAL_REVIEW_REQUIRED">Manual Review Required</option>
            </select>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <label htmlFor="exception-search-input" className="sr-only">
                Search exceptions by document, supplier, or PO
              </label>
              <input
                id="exception-search-input"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search invoice #, supplier, PO…"
                className="h-9 pl-8 pr-3 w-60 max-w-full text-xs bg-white border border-slate-200 rounded-md placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="py-14 px-6 text-center">
            <ShieldAlert className="w-5 h-5 text-slate-400 mx-auto" />
            <p className="mt-2 text-sm font-semibold text-slate-900">
              {exceptions.length === 0
                ? 'No accounts payable exceptions detected'
                : 'No exceptions match your active filters'}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {exceptions.length === 0
                ? 'Exceptions from deterministic three-way matching and document validation appear here for human resolution.'
                : 'Reset category, review status, or search filters to inspect all exception records.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold text-slate-500">
                  <th className="py-2.5 px-4">Document #</th>
                  <th className="py-2.5 px-4">Supplier</th>
                  <th className="py-2.5 px-3">PO Ref</th>
                  <th className="py-2.5 px-3">Exception Category</th>
                  <th className="py-2.5 px-3 text-right">Amount Affected</th>
                  <th className="py-2.5 px-3">Expected vs. Actual</th>
                  <th className="py-2.5 px-3">Review Status</th>
                  <th className="py-2.5 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((ex) => {
                  const isExpanded = expandedId === ex.id;
                  return (
                    <React.Fragment key={ex.id}>
                      <tr className="hover:bg-slate-50/90 transition-colors">
                        <td className="py-3 px-4 font-mono font-medium text-slate-900 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => onOpenDocument(ex.documentId)}
                            className="text-blue-700 hover:underline inline-flex items-center gap-1"
                          >
                            {ex.documentNumber}
                            <ExternalLink className="w-3 h-3" />
                          </button>
                        </td>
                        <td className="py-3 px-4 max-w-[180px] truncate text-slate-900 font-medium">
                          {ex.supplierName}
                        </td>
                        <td className="py-3 px-3 font-mono text-slate-600 whitespace-nowrap">
                          {ex.poReference}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          <span
                            className={`font-mono text-[11px] font-semibold ${
                              ex.severity === 'critical' ? 'text-red-700' : 'text-amber-700'
                            }`}
                          >
                            {OUTCOME_LABELS[ex.category] ?? ex.category}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                          {formatCurrency(ex.amountAffected)}
                        </td>
                        <td className="py-3 px-3 max-w-[260px]">
                          <p className="text-[11px] text-slate-600 truncate">
                            <span className="font-medium text-slate-500">Exp:</span> {ex.expectedValue}
                          </p>
                          <p className="text-[11px] text-slate-900 truncate">
                            <span className="font-medium text-slate-500">Act:</span> {ex.actualValue}
                          </p>
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          {renderReviewStatus(ex.reviewStatus)}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => setExpandedId(isExpanded ? null : ex.id)}
                            aria-expanded={isExpanded}
                            aria-label={`Inspect and resolve exception for ${ex.documentNumber}`}
                            className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-900 hover:underline"
                          >
                            {isExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" />
                            )}
                            {isExpanded ? 'Close' : 'Resolve'}
                          </button>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-slate-50/80">
                          <td colSpan={8} className="px-4 py-4 border-t border-slate-200">
                            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                              <div className="lg:col-span-6 space-y-2">
                                <p className="text-xs font-semibold text-slate-900">
                                  Deterministic Explanation &amp; Evidence
                                </p>
                                <p className="text-xs text-slate-700 leading-relaxed">
                                  {ex.explanation}
                                </p>
                                <div className="grid grid-cols-2 gap-2 pt-1 text-[11px]">
                                  <div className="p-2 bg-white border border-slate-200 rounded">
                                    <span className="text-slate-500 block">Expected Value</span>
                                    <span className="font-mono text-slate-900">{ex.expectedValue}</span>
                                  </div>
                                  <div className="p-2 bg-white border border-slate-200 rounded">
                                    <span className="text-slate-500 block">Actual Value</span>
                                    <span className="font-mono text-red-700">{ex.actualValue}</span>
                                  </div>
                                </div>
                                {ex.evidence && Object.keys(ex.evidence).length > 0 && (
                                  <pre className="p-2.5 bg-white border border-slate-200 rounded font-mono text-[11px] text-slate-700 overflow-x-auto max-h-36">
                                    {JSON.stringify(ex.evidence, null, 2)}
                                  </pre>
                                )}
                              </div>

                              <div className="lg:col-span-6 space-y-3 bg-white border border-slate-200 rounded-md p-3.5">
                                <div className="flex items-center justify-between">
                                  <p className="text-xs font-semibold text-slate-900">
                                    Human AP Resolution Action
                                  </p>
                                  <button
                                    type="button"
                                    onClick={() => onOpenDocument(ex.documentId)}
                                    className="text-[11px] font-medium text-blue-700 hover:underline"
                                  >
                                    Open in Review Workbench
                                  </button>
                                </div>

                                {ex.resolvedByEmail && ex.resolutionNotes && (
                                  <div className="p-2.5 bg-emerald-50/60 border border-emerald-200 rounded text-[11px] text-emerald-900">
                                    <p className="font-semibold">
                                      Last decision ({REVIEW_STATUS_LABELS[ex.reviewStatus]}) by{' '}
                                      {ex.resolvedByEmail}
                                    </p>
                                    <p className="mt-0.5">{ex.resolutionNotes}</p>
                                  </div>
                                )}

                                <div>
                                  <label
                                    htmlFor={`res-notes-${ex.id}`}
                                    className="block text-[11px] font-medium text-slate-700 mb-1"
                                  >
                                    Audit Resolution Notes (required)
                                  </label>
                                  <input
                                    id={`res-notes-${ex.id}`}
                                    type="text"
                                    value={notesById[ex.id] ?? ''}
                                    onChange={(e) =>
                                      setNotesById((prev) => ({ ...prev, [ex.id]: e.target.value }))
                                    }
                                    placeholder="e.g. Vendor credit memo CM-4402 received; variance reconciled"
                                    className="w-full h-9 px-3 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                                  />
                                </div>

                                <div className="flex flex-wrap items-center gap-2 pt-1">
                                  <button
                                    type="button"
                                    disabled={submittingId === ex.id}
                                    onClick={() => handleAction(ex, 'in_review')}
                                    className="px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-200 rounded-md hover:bg-blue-50 disabled:opacity-50"
                                  >
                                    Mark In Review
                                  </button>
                                  <button
                                    type="button"
                                    disabled={submittingId === ex.id}
                                    onClick={() => handleAction(ex, 'resolved')}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50"
                                  >
                                    {submittingId === ex.id && (
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                    )}
                                    Mark Resolved
                                  </button>
                                  <button
                                    type="button"
                                    disabled={submittingId === ex.id}
                                    onClick={() => handleAction(ex, 'overridden')}
                                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50"
                                  >
                                    Override &amp; Accept
                                  </button>
                                  <button
                                    type="button"
                                    disabled={submittingId === ex.id}
                                    onClick={() => handleAction(ex, 'rejected')}
                                    className="px-3 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-md hover:bg-red-50 disabled:opacity-50"
                                  >
                                    Reject Invoice
                                  </button>
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
