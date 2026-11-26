import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileUp,
  Loader2,
  Search,
  XCircle,
} from 'lucide-react';
import { DashboardMetrics, DocumentRecord, DocumentStatus, DocumentType } from '../types/ap.ts';
import { formatCurrency, sumDecimals, tryParseDecimal } from '../lib/decimal.ts';

interface DocumentQueueViewProps {
  documents: DocumentRecord[];
  dashboardMetrics?: DashboardMetrics | null;
  openExceptionsCount?: number;
  onSelectDocument: (docId: string) => void;
  onOpenIngestModal: () => void;
  onOpenExceptions?: () => void;
}

const STATUS_LABELS: Record<DocumentStatus, string> = {
  ingested: 'Ingested',
  processing: 'Processing',
  needs_review: 'Needs Review',
  pending_second_approval: '2nd Approval',
  exception: 'Exception',
  verified: 'Verified',
  rejected: 'Rejected',
};

const DOC_TYPE_LABELS: Record<DocumentType, string> = {
  invoice: 'Invoice',
  purchase_order: 'Purchase Order',
  packing_slip: 'Goods Receipt',
};

export function DocumentQueueView({
  documents,
  dashboardMetrics,
  openExceptionsCount,
  onSelectDocument,
  onOpenIngestModal,
  onOpenExceptions,
}: DocumentQueueViewProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | 'needs_review' | 'exception' | 'verified'>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | DocumentType>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const metrics = useMemo(() => {
    if (dashboardMetrics) {
      return {
        total: dashboardMetrics.totalDocuments,
        needsReview: dashboardMetrics.pendingReview,
        exceptions: Math.max(dashboardMetrics.exceptionDocuments, dashboardMetrics.openExceptions),
        verifiedAmount: formatCurrency(dashboardMetrics.verifiedInvoicePayables, 'USD'),
      };
    }

    const needsReview = documents.filter(
      (d) =>
        d.status === 'needs_review' ||
        d.status === 'pending_second_approval' ||
        d.status === 'processing' ||
        d.status === 'ingested',
    ).length;
    const docExceptions = documents.filter((d) => d.status === 'exception').length;
    const verifiedInvoices = documents.filter(
      (d) => d.status === 'verified' && d.documentType === 'invoice',
    );
    const verifiedSum = sumDecimals(
      verifiedInvoices
        .map((d) => tryParseDecimal(d.extraction.totalAmount))
        .filter((v): v is bigint => v !== null),
    );
    return {
      total: documents.length,
      needsReview,
      exceptions:
        typeof openExceptionsCount === 'number'
          ? Math.max(docExceptions, openExceptionsCount)
          : docExceptions,
      verifiedAmount: formatCurrency(verifiedSum, 'USD'),
    };
  }, [documents, dashboardMetrics, openExceptionsCount]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return documents.filter((doc) => {
      if (statusFilter !== 'all') {
        if (statusFilter === 'needs_review') {
          if (doc.status !== 'needs_review' && doc.status !== 'pending_second_approval') return false;
        } else if (doc.status !== statusFilter) {
          return false;
        }
      }
      if (typeFilter !== 'all' && doc.documentType !== typeFilter) return false;
      if (!q) return true;
      const haystack = [
        doc.extraction.documentNumber,
        doc.extraction.vendorName,
        doc.extraction.poReference,
        doc.originalFilename,
        doc.sha256Hash,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [documents, statusFilter, typeFilter, searchQuery]);

  const renderStatus = (status: DocumentStatus) => {
    if (status === 'verified') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          {STATUS_LABELS[status]}
        </span>
      );
    }
    if (status === 'exception') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 whitespace-nowrap">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          {STATUS_LABELS[status]}
        </span>
      );
    }
    if (status === 'rejected') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 whitespace-nowrap">
          <XCircle className="w-3.5 h-3.5 shrink-0" />
          {STATUS_LABELS[status]}
        </span>
      );
    }
    if (status === 'processing') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 whitespace-nowrap">
          <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
          {STATUS_LABELS[status]}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" />
        {STATUS_LABELS[status]}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Flat single-elevation KPI summary strip wired to live PostgreSQL metrics */}
      <section
        aria-label="Accounts payable queue metrics"
        className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200"
      >
        <div className="p-4">
          <p className="text-xs font-medium text-slate-500">Total Ingested Documents</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
            {metrics.total}
          </p>
          <p className="mt-1 text-xs text-slate-500">Invoices, POs &amp; goods receipts</p>
        </div>
        <div className="p-4">
          <p className="text-xs font-medium text-slate-500">Pending Human Review</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-amber-700">
            {metrics.needsReview}
          </p>
          <p className="mt-1 text-xs text-slate-500">Awaiting AP verification</p>
        </div>
        <div className="p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-slate-500">Math &amp; Match Exceptions</p>
            {onOpenExceptions && metrics.exceptions > 0 && (
              <button
                type="button"
                onClick={onOpenExceptions}
                className="text-[11px] font-medium text-blue-700 hover:underline"
              >
                View Queue
              </button>
            )}
          </div>
          <p className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-red-700">
            {metrics.exceptions}
          </p>
          <p className="mt-1 text-xs text-slate-500">Blocked from auto-export</p>
        </div>
        <div className="p-4">
          <p className="text-xs font-medium text-slate-500">Verified Invoice Payables</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-emerald-700">
            {metrics.verifiedAmount}
          </p>
          <p className="mt-1 text-xs text-slate-500">Exact-decimal reconciled</p>
        </div>
      </section>

      {/* Filter & Search Toolbar */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 px-4 py-3 border-b border-slate-200">
          <div
            role="group"
            aria-label="Filter documents by review status"
            className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-md self-start"
          >
            {(
              [
                ['all', 'All'],
                ['needs_review', 'Needs Review'],
                ['exception', 'Exceptions'],
                ['verified', 'Verified'],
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
            <label htmlFor="queue-type-filter" className="sr-only">
              Document Type
            </label>
            <select
              id="queue-type-filter"
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as 'all' | DocumentType)}
              className="h-9 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All Document Types</option>
              <option value="invoice">Supplier Invoices</option>
              <option value="purchase_order">Purchase Orders</option>
              <option value="packing_slip">Goods Receipts / Packing Slips</option>
            </select>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <label htmlFor="queue-search-input" className="sr-only">
                Search documents by vendor, document number, or PO
              </label>
              <input
                id="queue-search-input"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search vendor, invoice #, PO…"
                className="h-9 pl-8 pr-3 w-64 max-w-full text-xs bg-white border border-slate-200 rounded-md placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>
        </div>

        {/* High-density table */}
        {filtered.length === 0 ? (
          <div className="py-14 px-6 text-center">
            <p className="text-sm font-semibold text-slate-900">
              {documents.length === 0
                ? 'No documents ingested in this organization yet'
                : 'No matching documents in this queue'}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {documents.length === 0
                ? 'Upload a PDF, PNG, or JPEG supplier invoice, purchase order, or goods receipt to start AI extraction and three-way matching.'
                : 'Adjust your status filter, document type, or search query to view records.'}
            </p>
            <div className="mt-4 flex items-center justify-center gap-3">
              {documents.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setStatusFilter('all');
                    setTypeFilter('all');
                    setSearchQuery('');
                  }}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors"
                >
                  Reset Filters
                </button>
              )}
              <button
                type="button"
                onClick={onOpenIngestModal}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors"
              >
                <FileUp className="w-3.5 h-3.5" />
                Ingest Document
              </button>
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold text-slate-500">
                  <th className="py-2.5 px-4">Document #</th>
                  <th className="py-2.5 px-4">Type</th>
                  <th className="py-2.5 px-4">Supplier / Vendor</th>
                  <th className="py-2.5 px-4">PO Reference</th>
                  <th className="py-2.5 px-4 text-right">Exact Total</th>
                  <th className="py-2.5 px-4">Issues</th>
                  <th className="py-2.5 px-4">Review State</th>
                  <th className="py-2.5 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filtered.map((doc) => {
                  const criticalCount = doc.extraction.issues.filter(
                    (i) => i.severity === 'critical',
                  ).length;
                  const warnCount = doc.extraction.issues.filter(
                    (i) => i.severity === 'warning',
                  ).length;

                  return (
                    <tr
                      key={doc.id}
                      className="hover:bg-slate-50/90 transition-colors"
                    >
                      <td className="py-3 px-4 font-mono font-medium text-slate-900 whitespace-nowrap">
                        {doc.extraction.documentNumber ?? (
                          <span className="text-red-700">Missing #</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-slate-600 whitespace-nowrap">
                        {DOC_TYPE_LABELS[doc.documentType]}
                      </td>
                      <td className="py-3 px-4 max-w-[240px] truncate text-slate-900 font-medium">
                        {doc.extraction.vendorName ?? (
                          <span className="text-red-700 font-normal">Missing Vendor</span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-600 whitespace-nowrap">
                        {doc.extraction.poReference ?? (
                          <span className="text-amber-700 font-sans">Unlinked</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-medium text-slate-900 whitespace-nowrap">
                        {doc.documentType === 'packing_slip'
                          ? 'Qty Only'
                          : formatCurrency(doc.extraction.totalAmount, doc.extraction.currency)}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap text-slate-600">
                        {criticalCount === 0 && warnCount === 0 ? (
                          <span className="text-slate-400">None</span>
                        ) : (
                          <span className="font-mono tabular-nums">
                            {criticalCount > 0 && (
                              <span className="text-red-700 font-medium">
                                {criticalCount} critical
                              </span>
                            )}
                            {criticalCount > 0 && warnCount > 0 && ' · '}
                            {warnCount > 0 && (
                              <span className="text-amber-700">{warnCount} warn</span>
                            )}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {renderStatus(doc.status)}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onSelectDocument(doc.id)}
                          aria-label={`Review ${doc.extraction.documentNumber ?? doc.originalFilename}`}
                          className="text-xs font-medium text-blue-700 hover:text-blue-900 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded px-1.5 py-1"
                        >
                          Open Review
                        </button>
                      </td>
                    </tr>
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
