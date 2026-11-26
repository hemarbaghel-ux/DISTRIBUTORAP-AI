import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readImmutableDocument,
  validateFileMagicBytes,
} from '../server/storageService';
import { buildVerifiedAccountingCsv } from './exportFormatter';
import { DocumentRecord } from '../types/ap';

test('validateFileMagicBytes accepts genuine PDF, PNG, and JPEG file headers', () => {
  const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'latin1');
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

  assert.equal(validateFileMagicBytes(pdfBuf, 'application/pdf').valid, true);
  assert.equal(validateFileMagicBytes(pngBuf, 'image/png').valid, true);
  assert.equal(validateFileMagicBytes(jpgBuf, 'image/jpeg').valid, true);
});

test('validateFileMagicBytes rejects spoofed MIME types, unsupported files, and empty payloads', () => {
  const textPayload = Buffer.from('MZ fake executable or plain text');
  const pdfPayload = Buffer.from('%PDF-1.7\nbody');

  // Empty file
  assert.equal(validateFileMagicBytes(Buffer.alloc(0), 'application/pdf').valid, false);
  // Spoofed PDF (plain text claiming to be application/pdf)
  assert.equal(validateFileMagicBytes(textPayload, 'application/pdf').valid, false);
  // Spoofed PNG (PDF bytes claiming to be image/png)
  assert.equal(validateFileMagicBytes(pdfPayload, 'image/png').valid, false);
  // Unsupported MIME type
  assert.equal(validateFileMagicBytes(textPayload, 'application/x-msdownload').valid, false);
  assert.equal(validateFileMagicBytes(textPayload, 'image/webp').valid, false);
});

test('readImmutableDocument blocks path traversal outside org private storage directory', async () => {
  await assert.rejects(
    async () => {
      await readImmutableDocument('../../etc/passwd');
    },
    /Access denied|Invalid storage key/,
  );

  await assert.rejects(
    async () => {
      await readImmutableDocument('org-1/../../package.json');
    },
    /Access denied|Invalid storage key/,
  );
});

test('CSV accounting export neutralizes spreadsheet formula injection and excludes unverified documents', () => {
  const baseDoc: DocumentRecord = {
    id: 'doc-sec-1',
    organizationId: 'org-1',
    documentType: 'invoice',
    originalFilename: 'inv.pdf',
    mimeType: 'application/pdf',
    fileSizeBytes: 512,
    sha256Hash: 'abc',
    status: 'verified',
    uploadedByEmail: 'ap@distributor.com',
    createdAt: '2026-11-20T00:00:00Z',
    updatedAt: '2026-11-20T00:00:00Z',
    extraction: {
      modelUsed: 'gemini-4-hydrogen',
      vendorName: '=CMD("calc")',
      vendorTaxId: '94-1234567',
      vendorAddress: null,
      documentNumber: 'INV-SEC-1',
      poReference: 'PO-1',
      documentDate: '2026-11-20',
      dueDate: '2026-12-20',
      currency: 'USD',
      subtotal: '100.00',
      taxAmount: '0.00',
      shippingAmount: '0.00',
      discountAmount: '0.00',
      totalAmount: '100.00',
      fieldEvidence: {},
      issues: [],
      mathVerified: true,
      reviewedByEmail: 'controller@distributor.com',
      reviewedAt: '2026-11-20T01:00:00Z',
      lineItems: [
        {
          id: 'li-1',
          lineNumber: 1,
          vendorSku: '+1+1',
          normalizedSku: '+1+1',
          description: '@HYPERLINK("http://evil")',
          quantity: '1',
          rawUom: 'EA',
          normalizedUom: 'EA',
          unitPrice: '100.00',
          lineTotal: '100.00',
          evidence: { rawExcerpt: 'test', pageNumber: 1, confidence: 1 },
          mathStatus: 'exact',
          mathDelta: '0.00',
        },
      ],
    },
  };

  const unverifiedDoc: DocumentRecord = {
    ...baseDoc,
    id: 'doc-unverified',
    status: 'needs_review',
  };

  const csv = buildVerifiedAccountingCsv([baseDoc, unverifiedDoc]);
  assert.ok(!csv.includes('doc-unverified'), 'Unverified documents must never enter accounting CSV');
  assert.ok(csv.includes("'=CMD"), 'Leading = must be neutralized with leading apostrophe');
  assert.ok(csv.includes("'+1+1"), 'Leading + must be neutralized');
  assert.ok(csv.includes("'@HYPERLINK"), 'Leading @ must be neutralized');
});
