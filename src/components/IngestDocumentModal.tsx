import React, { useRef, useState } from 'react';
import { FileUp, Loader2, ShieldAlert, X } from 'lucide-react';
import { DocumentRecord, DocumentType } from '../types/ap.ts';

interface IngestDocumentModalProps {
  isOpen: boolean;
  organizationId: string;
  organizationName: string;
  isAuthenticated: boolean;
  authToken: string | null;
  onClose: () => void;
  onDocumentIngested: (doc: DocumentRecord) => void;
}

const SUPPORTED_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
]);

const MAX_BYTES = 15 * 1024 * 1024;
const CLIENT_EXTRACTION_TIMEOUT_MS = 95_000;

interface StructuredIngestError {
  title: string;
  message: string;
  retryable?: boolean;
  requestId?: string;
  attempts?: number;
}

function mapApiErrorToUi(
  status: number,
  data: {
    error?: string;
    code?: string;
    errorCategory?: string;
    retryable?: boolean;
    requestId?: string;
    attempts?: number;
  },
): StructuredIngestError {
  const category = data.errorCategory;
  const base = {
    retryable: data.retryable,
    requestId: data.requestId,
    attempts: data.attempts,
  };

  if (category === 'INVALID_DOCUMENT' || status === 400 || status === 413) {
    return {
      title: 'Invalid Document',
      message: data.error || 'The uploaded file failed document validation.',
      ...base,
    };
  }
  if (category === 'INVALID_CREDENTIALS') {
    return {
      title: 'Invalid API Credentials',
      message:
        data.error ||
        'Server Gemini credentials are missing or invalid. Please check server configuration.',
      ...base,
    };
  }
  if (category === 'MODEL_UNAVAILABLE' || category === 'MODEL_TIMEOUT' || status === 503 || status === 504) {
    return {
      title: 'Temporary Model Unavailability',
      message:
        data.error ||
        'The extraction model is temporarily unavailable or timed out. Please retry in a moment.',
      ...base,
    };
  }
  if (category === 'QUOTA_EXHAUSTED' || status === 429) {
    return {
      title: 'API Quota Exhausted',
      message: data.error || 'API rate limit or quota exceeded. Please retry shortly.',
      ...base,
    };
  }
  if (category === 'INVALID_MODEL_OUTPUT' || category === 'VALIDATION_FAILED') {
    return {
      title: 'Extraction Validation Failure',
      message: data.error || 'The model returned malformed or unvalidatable extraction output.',
      ...base,
    };
  }
  return {
    title: 'Internal Server Failure',
    message: data.error || 'Unexpected server error while processing document.',
    ...base,
  };
}

/**
 * Generates a genuine, minimal standards-compliant PDF 1.4 binary containing a realistic
 * wholesale supplier invoice so reviewers can test end-to-end PDF upload, magic-byte validation,
 * Gemini multimodal PDF extraction, and native PDF rendering in one click.
 */
function buildSampleWholesaleInvoicePdf(): File {
  const lines = [
    'NORTHWEST BEARING & POWER TRANSMISSION CO.',
    '2915 East Marginal Way S, Seattle, WA 98134 | EIN: 91-6044821',
    'COMMERCIAL INVOICE #: INV-2026-9308',
    'PO REFERENCE: PO-2026-4410 | DATE: 2026-11-24 | DUE: 2026-12-24 | CURRENCY: USD',
    '1. SKU NWB-6205-2RS | Sealed Ball Bearings 25mm | 30 BX | $28.40 | $852.00',
    '2. SKU NWB-BLT-B78 | Heavy Duty V-Belt B78 | 16 CS | $64.25 | $1,048.00',
    '3. SKU NWB-GR-400 | Synthetic Bearing Grease 14oz | 12 CS | $41.00 | $492.00',
    'SUBTOTAL: $2,392.00 | TAX (8.0%): $191.36 | FREIGHT: $58.50 | TOTAL DUE: $2,641.86',
  ];

  const escapePdf = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const textCommands = [
    'BT',
    '/F1 11 Tf',
    '42 740 Td',
    '18 TL',
    ...lines.map((line, i) => `${i === 0 ? '' : 'T* '}(${escapePdf(line)}) Tj`),
    'ET',
  ].join('\n');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${textCommands.length} >>\nstream\n${textCommands}\nendstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return new File([pdf], 'NorthwestBearing_INV-2026-9308.pdf', { type: 'application/pdf' });
}

export function IngestDocumentModal({
  isOpen,
  organizationId,
  organizationName,
  isAuthenticated,
  authToken,
  onClose,
  onDocumentIngested,
}: IngestDocumentModalProps) {
  const [documentType, setDocumentType] = useState<DocumentType>('invoice');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [errorDetails, setErrorDetails] = useState<StructuredIngestError | null>(null);
  const [processingStage, setProcessingStage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);

  if (!isOpen) return null;

  const setSimpleError = (title: string, message: string) => {
    setErrorDetails({ title, message });
  };

  const validateSelectedFile = (file: File): string | null => {
    if (file.size === 0) {
      return 'Selected file is empty (0 bytes).';
    }
    if (file.size > MAX_BYTES) {
      return 'File exceeds the 15 MB ingestion size limit.';
    }
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    const mimeOk = file.type ? SUPPORTED_MIMES.has(file.type.toLowerCase()) : false;
    const extOk = ['pdf', 'png', 'jpg', 'jpeg'].includes(ext);
    if (!mimeOk && !extOk) {
      return `Unsupported format (${file.type || ext || 'unknown'}). Upload PDF, PNG, JPG, or JPEG files only.`;
    }
    return null;
  };

  const handleLoadSamplePdf = () => {
    const samplePdf = buildSampleWholesaleInvoicePdf();
    setDocumentType('invoice');
    setSelectedFile(samplePdf);
    setErrorDetails(null);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    if (!file) {
      setSelectedFile(null);
      return;
    }
    const err = validateSelectedFile(file);
    if (err) {
      setSelectedFile(null);
      setSimpleError('Invalid Document', err);
      return;
    }
    setSelectedFile(file);
    setErrorDetails(null);
  };

  const handleClose = () => {
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorDetails(null);

    if (!selectedFile) {
      setSimpleError('Invalid Document', 'Please select a PDF, PNG, JPG, or JPEG file first.');
      return;
    }

    const validationErr = validateSelectedFile(selectedFile);
    if (validationErr) {
      setSimpleError('Invalid Document', validationErr);
      return;
    }

    setIsSubmitting(true);
    setProcessingStage('Validating file signature & preserving immutable original…');
    const controller = new AbortController();
    activeAbortRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), CLIENT_EXTRACTION_TIMEOUT_MS);

    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('documentType', documentType);

      if (isAuthenticated && authToken) {
        setProcessingStage('Extracting structured fields via Gemini & running 3-way match…');
        const res = await fetch(`/api/orgs/${organizationId}/documents/ingest`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${authToken}` },
          body: formData,
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setErrorDetails(mapApiErrorToUi(res.status, data));
          setProcessingStage(null);
          return;
        }
        onDocumentIngested(data.document as DocumentRecord);
      } else {
        setProcessingStage('Extracting structured fields via Gemini API…');
        const objectPreviewUrl = URL.createObjectURL(selectedFile);
        const res = await fetch('/api/ai/analyze-document', {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          URL.revokeObjectURL(objectPreviewUrl);
          setErrorDetails(mapApiErrorToUi(res.status, data));
          setProcessingStage(null);
          return;
        }

        const now = new Date().toISOString();
        const localDoc: DocumentRecord = {
          id: `doc-upload-${Date.now()}`,
          organizationId,
          documentType: data.documentType,
          originalFilename: data.originalFilename,
          mimeType: data.mimeType,
          fileSizeBytes: data.fileSizeBytes,
          sha256Hash: data.sha256Hash,
          status: data.status,
          processingStatus: 'completed',
          uploadedByEmail: 'demo.reviewer@pacificcoastsupply.com',
          createdAt: now,
          updatedAt: now,
          previewDataUrl: objectPreviewUrl,
          originalSnapshot: structuredClone(data.extraction),
          extraction: data.extraction,
        };
        onDocumentIngested(localDoc);
      }

      setSelectedFile(null);
      setProcessingStage(null);
      onClose();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setErrorDetails({
          title: 'Temporary Model Unavailability',
          message:
            'The extraction request timed out or was cancelled before the server finished. Please retry.',
          retryable: true,
        });
      } else {
        setSimpleError(
          'Internal Server Failure',
          err instanceof Error ? err.message : 'Unexpected ingestion error.',
        );
      }
      setProcessingStage(null);
    } finally {
      window.clearTimeout(timeoutId);
      activeAbortRef.current = null;
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ingest-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
    >
      <div className="w-full max-w-lg bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div>
            <h2 id="ingest-modal-title" className="text-base font-semibold text-slate-900">
              Ingest Accounts Payable Document
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Organization: {organizationName}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close ingest document modal"
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded hover:bg-slate-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div>
            <label
              htmlFor="ingest-doc-type"
              className="block text-xs font-medium text-slate-700 mb-1.5"
            >
              Document Classification
            </label>
            <select
              id="ingest-doc-type"
              value={documentType}
              onChange={(e) => setDocumentType(e.target.value as DocumentType)}
              className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="invoice">Supplier Invoice</option>
              <option value="purchase_order">Purchase Order (PO)</option>
              <option value="packing_slip">Packing Slip / Goods Receipt</option>
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="ingest-file-input"
                className="text-xs font-medium text-slate-700"
              >
                Source File (PDF, PNG, JPG, JPEG · Max 15 MB)
              </label>
              <button
                type="button"
                onClick={handleLoadSamplePdf}
                className="text-xs font-medium text-blue-700 hover:text-blue-900 hover:underline"
              >
                Load Sample Invoice PDF
              </button>
            </div>

            <div className="border border-dashed border-slate-300 rounded-lg p-5 bg-slate-50/60 text-center">
              <input
                ref={fileInputRef}
                id="ingest-file-input"
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                onChange={handleFileChange}
                className="sr-only"
              />
              <FileUp className="w-6 h-6 text-slate-400 mx-auto" />
              {selectedFile ? (
                <div className="mt-2">
                  <p className="text-sm font-medium text-slate-900">{selectedFile.name}</p>
                  <p className="text-xs font-mono text-slate-500 mt-0.5">
                    {selectedFile.type || 'application/octet-stream'} ·{' '}
                    {(selectedFile.size / 1024).toFixed(1)} KB
                  </p>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="mt-2 text-xs font-medium text-blue-700 hover:underline"
                  >
                    Choose a different file
                  </button>
                </div>
              ) : (
                <div className="mt-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-3.5 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors"
                  >
                    Select Source File
                  </button>
                  <p className="mt-2 text-xs text-slate-500">
                    Magic-byte verified, SHA-256 hashed, and stored privately under your organization.
                  </p>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-start gap-2.5 p-3 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-600">
            <ShieldAlert className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
            <p>
              Gemini extracts structured financial fields and verbatim evidence, the original AI
              output is archived immutably, and our deterministic engine runs exact-decimal
              three-way matching. Human review is always required before approval.
            </p>
          </div>

          {processingStage && (
            <div className="flex items-center gap-2 p-3 text-xs text-blue-800 bg-blue-50 border border-blue-200 rounded-md">
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>{processingStage}</span>
            </div>
          )}

          {errorDetails && (
            <div
              role="alert"
              className="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md space-y-1"
            >
              <p className="font-semibold">{errorDetails.title}</p>
              <p>{errorDetails.message}</p>
              {(errorDetails.requestId || errorDetails.attempts !== undefined || errorDetails.retryable !== undefined) && (
                <p className="text-[11px] font-mono text-red-700/90">
                  {[
                    errorDetails.retryable !== undefined
                      ? errorDetails.retryable
                        ? 'Retryable'
                        : 'Non-retryable'
                      : null,
                    errorDetails.attempts !== undefined ? `Attempts: ${errorDetails.attempts}` : null,
                    errorDetails.requestId ? `Req: ${errorDetails.requestId.slice(0, 8)}` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-200">
            <button
              type="button"
              onClick={handleClose}
              className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors"
            >
              {isSubmitting ? 'Cancel Request' : 'Cancel'}
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-60 transition-colors"
            >
              {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {isSubmitting ? 'Processing Document…' : 'Ingest & Extract'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
