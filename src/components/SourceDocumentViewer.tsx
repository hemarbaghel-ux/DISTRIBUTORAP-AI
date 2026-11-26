import React, { useEffect, useState } from 'react';
import { Download, FileText, ShieldCheck, ZoomIn, ZoomOut } from 'lucide-react';
import { DocumentRecord, FieldEvidence } from '../types/ap.ts';
import { formatCurrency, formatQty } from '../lib/decimal.ts';

interface SourceDocumentViewerProps {
  document: DocumentRecord;
  activeEvidenceKey: string | null;
  activeEvidence: FieldEvidence | null;
  activeEvidenceLabel: string | null;
  authToken?: string | null;
}

export function SourceDocumentViewer({
  document: doc,
  activeEvidenceKey,
  activeEvidence,
  activeEvidenceLabel,
  authToken,
}: SourceDocumentViewerProps) {
  const [zoom, setZoom] = useState(100);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);
  const [viewMode, setViewMode] = useState<'original' | 'evidence_sheet'>('original');

  // Fetch authenticated original binary (PDF, PNG, JPG) from PostgreSQL org endpoint if present
  useEffect(() => {
    setImgError(false);
    setViewMode('original');

    if (doc.previewDataUrl) {
      setBlobUrl(doc.previewDataUrl);
      return;
    }
    if (!doc.sourceUrl || !authToken) {
      setBlobUrl(null);
      return;
    }

    let revoked = false;
    let objectUrl: string | null = null;

    fetch(doc.sourceUrl, {
      headers: { Authorization: `Bearer ${authToken}` },
    })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (!blob || revoked) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
      })
      .catch(() => {
        if (!revoked) setBlobUrl(null);
      });

    return () => {
      revoked = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [doc.id, doc.previewDataUrl, doc.sourceUrl, authToken]);

  const isRealPdf = doc.mimeType === 'application/pdf' && Boolean(blobUrl);
  const isRealImage = doc.mimeType.startsWith('image/') && Boolean(blobUrl) && !imgError;
  const hasRealBinary = isRealPdf || isRealImage;

  const bbox = activeEvidence?.boundingBox;
  // Always render preserved original AI extraction snapshot, never mutated by reviewer edits
  const ext = doc.originalSnapshot ?? doc.extraction;

  const docTypeHeading =
    doc.documentType === 'invoice'
      ? 'COMMERCIAL INVOICE'
      : doc.documentType === 'purchase_order'
        ? 'PURCHASE ORDER'
        : 'WAREHOUSE PACKING SLIP';

  const highlightClass = (key: string) =>
    activeEvidenceKey === key
      ? 'bg-blue-100/90 ring-2 ring-blue-600 rounded px-1 -mx-1 transition-colors'
      : 'transition-colors';

  const handleDownloadOriginal = () => {
    if (!blobUrl) return;
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = doc.originalFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <section
      aria-label="Original source document viewer"
      className="flex flex-col bg-white border border-slate-200 rounded-lg overflow-hidden"
    >
      {/* Viewer toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-200 bg-slate-50/70">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-slate-900 truncate">
            {doc.originalFilename}
          </p>
          <p className="text-[11px] text-slate-500 font-mono tabular-nums truncate">
            SHA-256: {doc.sha256Hash.slice(0, 16)}… · {(doc.fileSizeBytes / 1024).toFixed(1)} KB
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {hasRealBinary && (
            <div className="inline-flex items-center p-0.5 bg-slate-200/70 rounded text-[11px]">
              <button
                type="button"
                onClick={() => setViewMode('original')}
                className={`px-2 py-0.5 rounded font-medium ${
                  viewMode === 'original' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                }`}
              >
                {isRealPdf ? 'PDF' : 'Scan'}
              </button>
              <button
                type="button"
                onClick={() => setViewMode('evidence_sheet')}
                className={`px-2 py-0.5 rounded font-medium ${
                  viewMode === 'evidence_sheet'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600'
                }`}
              >
                Snapshot
              </button>
            </div>
          )}

          {blobUrl && (
            <button
              type="button"
              onClick={handleDownloadOriginal}
              aria-label={`Download original ${doc.originalFilename}`}
              className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 rounded transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
            </button>
          )}

          {(!isRealPdf || viewMode === 'evidence_sheet') && (
            <>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(75, z - 15))}
                aria-label="Zoom out document"
                className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 rounded transition-colors"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono tabular-nums text-slate-600 w-10 text-center">
                {zoom}%
              </span>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(145, z + 15))}
                aria-label="Zoom in document"
                className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 rounded transition-colors"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Document canvas */}
      <div className="relative bg-slate-100/90 overflow-auto max-h-[640px] p-4 flex justify-center">
        {viewMode === 'original' && isRealPdf && blobUrl ? (
          <div className="w-full h-[580px] bg-white border border-slate-200 shadow-sm overflow-hidden rounded-xs">
            <iframe
              src={blobUrl}
              title={`Original PDF viewer for ${doc.originalFilename}`}
              className="w-full h-full border-0"
            />
          </div>
        ) : viewMode === 'original' && isRealImage && blobUrl ? (
          <div
            className="relative inline-block bg-white shadow-sm border border-slate-200 origin-top transition-transform duration-150"
            style={{ width: `${zoom}%`, maxWidth: '100%' }}
          >
            <img
              src={blobUrl}
              alt={`Original scan of ${doc.originalFilename}`}
              referrerPolicy="no-referrer"
              onError={() => setImgError(true)}
              className="block w-full h-auto"
            />
            {bbox && (
              <div
                aria-label={`Highlighted evidence for ${activeEvidenceLabel ?? 'field'}`}
                className="pointer-events-none absolute border-2 border-blue-600 bg-blue-500/15 rounded-xs transition-all duration-150"
                style={{
                  left: `${bbox.x / 10}%`,
                  top: `${bbox.y / 10}%`,
                  width: `${bbox.width / 10}%`,
                  height: `${bbox.height / 10}%`,
                }}
              />
            )}
          </div>
        ) : (
          /* Immutable original AI snapshot sheet with field-level evidence highlighting */
          <div
            className="w-full bg-white border border-slate-200 shadow-sm p-6 text-slate-900 origin-top transition-transform duration-150"
            style={{
              transform: `scale(${zoom / 100})`,
              transformOrigin: 'top center',
            }}
          >
            <div className="flex items-start justify-between gap-4 pb-4 border-b-2 border-slate-900">
              <div className="space-y-1">
                <p className={`text-sm font-bold tracking-tight text-slate-900 ${highlightClass('vendorName')}`}>
                  {ext.vendorName ?? 'UNIDENTIFIED SUPPLIER'}
                </p>
                {ext.vendorAddress && (
                  <p className="text-[11px] text-slate-600">{ext.vendorAddress}</p>
                )}
                {ext.vendorTaxId && (
                  <p className={`text-[11px] font-mono text-slate-600 ${highlightClass('vendorTaxId')}`}>
                    Federal EIN: {ext.vendorTaxId}
                  </p>
                )}
              </div>
              <div className="text-right space-y-0.5 shrink-0">
                <p className="text-xs font-bold tracking-wide text-slate-900">
                  {docTypeHeading}
                </p>
                <p className={`text-xs font-mono font-semibold text-slate-900 ${highlightClass('documentNumber')}`}>
                  # {ext.documentNumber ?? 'MISSING'}
                </p>
                <p className={`text-[11px] font-mono text-slate-600 ${highlightClass('poReference')}`}>
                  PO Ref: {ext.poReference ?? 'NONE'}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4 py-3 text-[11px] border-b border-slate-200">
              <div>
                <p className="text-slate-500 font-medium">Bill / Ship To</p>
                <p className="font-semibold text-slate-900 mt-0.5">
                  Pacific Coast Industrial Supply
                </p>
                <p className="text-slate-600">Warehouse Dock 4 · Tacoma, WA 98421</p>
              </div>
              <div className="text-right font-mono tabular-nums space-y-0.5">
                <p className={highlightClass('documentDate')}>
                  Date: {ext.documentDate ?? '—'}
                </p>
                {doc.documentType !== 'packing_slip' && (
                  <p className={highlightClass('dueDate')}>
                    Due: {ext.dueDate ?? '—'}
                  </p>
                )}
                <p className="text-slate-500">Currency: {ext.currency}</p>
              </div>
            </div>

            <div className="mt-4">
              <table className="w-full text-[11px] border-collapse">
                <thead>
                  <tr className="border-b border-slate-300 text-slate-500">
                    <th className="py-1.5 text-left font-medium">SKU</th>
                    <th className="py-1.5 text-left font-medium">Description</th>
                    <th className="py-1.5 text-right font-medium">Qty</th>
                    <th className="py-1.5 text-right font-medium">UOM</th>
                    {doc.documentType !== 'packing_slip' && (
                      <>
                        <th className="py-1.5 text-right font-medium">Unit</th>
                        <th className="py-1.5 text-right font-medium">Amount</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {ext.lineItems.map((line) => {
                    const rowKey = `line-${line.lineNumber}`;
                    const active = activeEvidenceKey === rowKey;
                    return (
                      <tr
                        key={line.id}
                        className={active ? 'bg-blue-50 ring-1 ring-inset ring-blue-500' : ''}
                      >
                        <td className="py-2 pr-2 font-mono text-slate-700 whitespace-nowrap">
                          {line.vendorSku ?? '—'}
                        </td>
                        <td className="py-2 pr-2 text-slate-900">{line.description}</td>
                        <td className="py-2 px-1.5 text-right font-mono tabular-nums whitespace-nowrap">
                          {formatQty(line.quantity)}
                        </td>
                        <td className="py-2 px-1.5 text-right font-mono text-slate-600 whitespace-nowrap">
                          {line.rawUom ?? line.normalizedUom}
                        </td>
                        {doc.documentType !== 'packing_slip' && (
                          <>
                            <td className="py-2 px-1.5 text-right font-mono tabular-nums whitespace-nowrap">
                              {formatCurrency(line.unitPrice, ext.currency)}
                            </td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums font-medium whitespace-nowrap">
                              {formatCurrency(line.lineTotal, ext.currency)}
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {doc.documentType !== 'packing_slip' ? (
              <div className="mt-5 pt-3 border-t border-slate-200 flex justify-end">
                <dl className="w-56 space-y-1 text-xs font-mono tabular-nums">
                  <div className={`flex justify-between ${highlightClass('subtotal')}`}>
                    <dt className="text-slate-500 font-sans">Subtotal</dt>
                    <dd className="text-slate-900">
                      {formatCurrency(ext.subtotal, ext.currency)}
                    </dd>
                  </div>
                  <div className={`flex justify-between ${highlightClass('taxAmount')}`}>
                    <dt className="text-slate-500 font-sans">Tax</dt>
                    <dd className="text-slate-900">
                      {formatCurrency(ext.taxAmount, ext.currency)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-500 font-sans">Freight</dt>
                    <dd className="text-slate-900">
                      {formatCurrency(ext.shippingAmount, ext.currency)}
                    </dd>
                  </div>
                  <div
                    className={`flex justify-between pt-2 border-t border-slate-900 text-sm font-semibold ${highlightClass('totalAmount')}`}
                  >
                    <dt className="font-sans">Total Due</dt>
                    <dd>{formatCurrency(ext.totalAmount, ext.currency)}</dd>
                  </div>
                </dl>
              </div>
            ) : (
              <div className="mt-6 pt-3 border-t border-slate-200 flex items-center justify-between text-[11px] text-slate-600">
                <span>Receiving Dock Signature: Verified</span>
                <span className="font-mono font-semibold text-blue-800 border border-blue-800/40 px-2 py-0.5">
                  RECEIVED · DOCK 4
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Source evidence citation footer */}
      <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 text-xs">
        <div className="flex items-center justify-between gap-2 mb-1">
          <span className="font-semibold text-slate-800 flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5 text-blue-700" />
            Source Evidence Citation
            {activeEvidenceLabel ? ` · ${activeEvidenceLabel}` : ''}
          </span>
          {activeEvidence ? (
            <span className="font-mono tabular-nums text-[11px] text-slate-600">
              Page {activeEvidence.pageNumber} · {Math.round(activeEvidence.confidence * 100)}% confidence
            </span>
          ) : (
            <span className="text-[11px] text-slate-500 flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
              Original immutable scan preserved
            </span>
          )}
        </div>
        <p className="font-mono text-[11px] text-slate-700 bg-white border border-slate-200 rounded px-2.5 py-1.5 truncate">
          {activeEvidence?.rawExcerpt
            ? `"${activeEvidence.rawExcerpt}"`
            : 'Click or focus any extracted field or line item to highlight its source-document evidence.'}
        </p>
      </div>
    </section>
  );
}
