import React, { useMemo, useState } from 'react';
import { CheckCircle2, Download, Lock, ShieldCheck } from 'lucide-react';
import { DocumentRecord, ExportBatchRecord } from '../types/ap.ts';
import {
  buildVerifiedAccountingCsv,
  buildVerifiedAccountingJson,
} from '../lib/exportFormatter.ts';
import { formatCurrency } from '../lib/decimal.ts';

interface AccountingExportViewProps {
  documents: DocumentRecord[];
  exportBatches?: ExportBatchRecord[];
  isAuthenticated?: boolean;
  onExportExecuted: (format: 'csv' | 'json', documentIds: string[]) => Promise<void>;
  onCreateExportBatch?: (
    format: 'csv' | 'json',
    documentIds: string[],
    idempotencyKey: string,
  ) => Promise<{ batch: ExportBatchRecord & { payloadText?: string }; replayed: boolean }>;
  onReconcileExportBatch?: (batchId: string, externalSystemRef: string) => Promise<void>;
}

export function AccountingExportView({
  documents,
  exportBatches = [],
  isAuthenticated = false,
  onExportExecuted,
  onCreateExportBatch,
  onReconcileExportBatch,
}: AccountingExportViewProps) {
  const verifiedDocs = useMemo(
    () => documents.filter((d) => d.status === 'verified'),
    [documents],
  );
  const blockedCount = documents.length - verifiedDocs.length;

  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    verifiedDocs.filter((d) => !d.exportedBatchCode).map((d) => d.id),
  );
  const [previewFormat, setPreviewFormat] = useState<'csv' | 'json'>('csv');
  const [exportNotice, setExportNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null,
  );
  const [isExporting, setIsExporting] = useState(false);
  const [reconcilingId, setReconcilingId] = useState<string | null>(null);

  const effectiveSelected = useMemo(() => {
    const validSet = new Set(verifiedDocs.map((d) => d.id));
    return selectedIds.filter((id) => validSet.has(id));
  }, [verifiedDocs, selectedIds]);

  const selectedDocs = useMemo(
    () => verifiedDocs.filter((d) => effectiveSelected.includes(d.id)),
    [verifiedDocs, effectiveSelected],
  );

  const previewContent = useMemo(() => {
    if (selectedDocs.length === 0) return '';
    return previewFormat === 'csv'
      ? buildVerifiedAccountingCsv(selectedDocs)
      : buildVerifiedAccountingJson(selectedDocs);
  }, [selectedDocs, previewFormat]);

  const toggleDoc = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const triggerDownload = (content: string, format: 'csv' | 'json', filenamePrefix: string) => {
    const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
    const filename = `${filenamePrefix}.${format}`;
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleDownload = async (format: 'csv' | 'json') => {
    if (selectedDocs.length === 0 || isExporting) return;
    setExportNotice(null);
    setIsExporting(true);

    try {
      const docIds = selectedDocs.map((d) => d.id);
      if (isAuthenticated && onCreateExportBatch) {
        const key = `ui-${format}-${Date.now()}-${docIds.join('-')}`.slice(0, 120);
        const { batch } = await onCreateExportBatch(format, docIds, key);
        const payload =
          batch.payloadText ??
          (format === 'csv'
            ? buildVerifiedAccountingCsv(selectedDocs)
            : buildVerifiedAccountingJson(selectedDocs));
        triggerDownload(payload, format, batch.batchCode);
        setSelectedIds((prev) => prev.filter((id) => !docIds.includes(id)));
        setExportNotice({
          type: 'success',
          text: `Created idempotent export batch ${batch.batchCode} (${batch.documentCount} verified document(s)) and downloaded ${format.toUpperCase()}.`,
        });
      } else {
        const content =
          format === 'csv'
            ? buildVerifiedAccountingCsv(selectedDocs)
            : buildVerifiedAccountingJson(selectedDocs);
        triggerDownload(
          content,
          format,
          `distributor-ap-verified-batch-${new Date().toISOString().slice(0, 10)}`,
        );
        await onExportExecuted(format, docIds);
        setExportNotice({
          type: 'success',
          text: `Exported ${selectedDocs.length} human-verified document(s) as ${format.toUpperCase()} and recorded an audit trail entry.`,
        });
      }
    } catch (err) {
      setExportNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to generate accounting export.',
      });
    } finally {
      setIsExporting(false);
    }
  };

  const handleMarkReconciled = async (batch: ExportBatchRecord) => {
    if (!onReconcileExportBatch) return;
    setReconcilingId(batch.id);
    setExportNotice(null);
    try {
      const ref = `ERP-POSTED-${batch.batchCode}`;
      await onReconcileExportBatch(batch.id, ref);
      setExportNotice({
        type: 'success',
        text: `Batch ${batch.batchCode} marked reconciled (${ref}).`,
      });
    } catch (err) {
      setExportNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to reconcile export batch.',
      });
    } finally {
      setReconcilingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Verified Accounting System Export
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Only human-verified documents are eligible for idempotent QuickBooks / NetSuite batch export.
              {blockedCount > 0 && ` ${blockedCount} unverified or exception document(s) are automatically excluded.`}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleDownload('csv')}
              disabled={selectedDocs.length === 0 || isExporting}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Download CSV ({selectedDocs.length})
            </button>
            <button
              type="button"
              onClick={() => handleDownload('json')}
              disabled={selectedDocs.length === 0 || isExporting}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Download JSON
            </button>
          </div>
        </div>

        {exportNotice && (
          <div
            role="status"
            className={`px-4 py-2.5 border-b text-xs ${
              exportNotice.type === 'error'
                ? 'bg-red-50 border-red-200 text-red-800'
                : 'bg-emerald-50 border-emerald-200 text-emerald-800'
            }`}
          >
            {exportNotice.text}
          </div>
        )}

        {verifiedDocs.length === 0 ? (
          <div className="py-12 px-6 text-center">
            <Lock className="w-5 h-5 text-slate-400 mx-auto" />
            <p className="mt-2 text-sm font-semibold text-slate-900">
              No human-verified documents ready for export
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Complete human review and verification in the Review Workbench to unlock records for export.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold text-slate-500">
                  <th className="py-2.5 px-4 w-10">
                    <span className="sr-only">Select</span>
                  </th>
                  <th className="py-2.5 px-4">Document #</th>
                  <th className="py-2.5 px-4">Supplier</th>
                  <th className="py-2.5 px-4">PO Reference</th>
                  <th className="py-2.5 px-4 text-right">Exact Total</th>
                  <th className="py-2.5 px-4">Verified By</th>
                  <th className="py-2.5 px-4">Export Batch</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {verifiedDocs.map((doc) => {
                  const checked = effectiveSelected.includes(doc.id);
                  const alreadyExported = Boolean(doc.exportedBatchCode);
                  return (
                    <tr key={doc.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-4">
                        <input
                          type="checkbox"
                          aria-label={`Select ${doc.extraction.documentNumber ?? doc.originalFilename} for export`}
                          checked={checked}
                          disabled={isAuthenticated && alreadyExported}
                          onChange={() => toggleDoc(doc.id)}
                          className="rounded border-slate-300 text-slate-900 focus:ring-blue-600 disabled:opacity-40"
                        />
                      </td>
                      <td className="py-2.5 px-4 font-mono font-medium text-slate-900">
                        {doc.extraction.documentNumber ?? doc.originalFilename}
                      </td>
                      <td className="py-2.5 px-4 text-slate-800">{doc.extraction.vendorName}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-600">
                        {doc.extraction.poReference ?? '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900">
                        {doc.documentType === 'packing_slip'
                          ? 'Qty Only'
                          : formatCurrency(doc.extraction.totalAmount, doc.extraction.currency)}
                      </td>
                      <td className="py-2.5 px-4 text-slate-600">
                        <span className="inline-flex items-center gap-1.5">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                          {doc.extraction.reviewedByEmail ?? 'AP Reviewer'}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 font-mono text-[11px] text-slate-600">
                        {doc.exportedBatchCode ? (
                          <span className="text-emerald-700 font-medium">{doc.exportedBatchCode}</span>
                        ) : (
                          <span className="text-slate-400">Ready</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Persisted Export Batch History & Reconciliation */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-slate-700" />
              Export Batch History &amp; Reconciliation
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Idempotent batch ledger preventing duplicate accounting entries across retries.
            </p>
          </div>
          <span className="font-mono tabular-nums text-[11px] text-slate-500">
            {exportBatches.length} batch{exportBatches.length === 1 ? '' : 'es'}
          </span>
        </div>

        {exportBatches.length === 0 ? (
          <div className="px-4 py-6 text-xs text-slate-500">
            {isAuthenticated
              ? 'No export batches created in this organization yet. Select verified documents above to generate an idempotent batch.'
              : 'Sign in with Google to persist idempotent export batches and reconciliation status in Cloud SQL PostgreSQL.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold text-slate-500">
                  <th className="py-2 px-4">Batch Code</th>
                  <th className="py-2 px-4">Format</th>
                  <th className="py-2 px-4 text-right">Docs</th>
                  <th className="py-2 px-4 text-right">Exact Total</th>
                  <th className="py-2 px-4">Exported By</th>
                  <th className="py-2 px-4">Status</th>
                  <th className="py-2 px-4 text-right">Reconciliation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {exportBatches.map((batch) => (
                  <tr key={batch.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-4 font-mono font-medium text-slate-900">
                      {batch.batchCode}
                    </td>
                    <td className="py-2.5 px-4 font-mono uppercase text-slate-600">
                      {batch.format}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-800">
                      {batch.documentCount}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900">
                      {formatCurrency(batch.totalAmount, 'USD')}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600">{batch.exportedByEmail}</td>
                    <td className="py-2.5 px-4">
                      {batch.status === 'reconciled' ? (
                        <span className="text-emerald-700 font-medium">Reconciled</span>
                      ) : batch.status === 'failed' ? (
                        <span className="text-red-700 font-medium">Failed</span>
                      ) : (
                        <span className="text-blue-700 font-medium">Exported</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      {batch.status === 'completed' && onReconcileExportBatch ? (
                        <button
                          type="button"
                          disabled={reconcilingId === batch.id}
                          onClick={() => handleMarkReconciled(batch)}
                          className="text-xs font-medium text-blue-700 hover:underline disabled:opacity-50"
                        >
                          {reconcilingId === batch.id ? 'Reconciling…' : 'Mark Reconciled'}
                        </button>
                      ) : (
                        <span className="font-mono text-[11px] text-slate-500">
                          {batch.externalSystemRef ?? '—'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Payload preview */}
      {selectedDocs.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-900">
              Export Payload Preview (Formula-Injection Safe)
            </h3>
            <div className="inline-flex items-center gap-1 p-0.5 bg-slate-100 rounded-md">
              <button
                type="button"
                onClick={() => setPreviewFormat('csv')}
                className={`px-2.5 py-1 text-xs font-medium rounded ${
                  previewFormat === 'csv'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                CSV
              </button>
              <button
                type="button"
                onClick={() => setPreviewFormat('json')}
                className={`px-2.5 py-1 text-xs font-medium rounded ${
                  previewFormat === 'json'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                JSON
              </button>
            </div>
          </div>
          <pre className="p-4 text-[11px] font-mono text-slate-800 bg-slate-50/70 overflow-x-auto max-h-80">
            {previewContent}
          </pre>
        </section>
      )}
    </div>
  );
}
