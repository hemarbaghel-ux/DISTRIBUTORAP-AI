import { DocumentRecord } from '../types/ap.ts';

function sanitizeCsvCell(val: string | null | undefined): string {
  const s = (val ?? '').toString();
  // Neutralize spreadsheet formula injection characters (=, +, -, @, tab, cr)
  const neutralized = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

/**
 * Generates accounting-ready CSV export strictly for human-verified documents.
 */
export function buildVerifiedAccountingCsv(documents: DocumentRecord[]): string {
  const verified = documents.filter((d) => d.status === 'verified');
  const headers = [
    'OrganizationID',
    'DocumentID',
    'DocumentType',
    'DocumentNumber',
    'POReference',
    'VendorName',
    'VendorTaxID',
    'DocumentDate',
    'DueDate',
    'Currency',
    'LineNumber',
    'NormalizedSKU',
    'Description',
    'Quantity',
    'NormalizedUOM',
    'UnitPrice',
    'LineTotal',
    'HeaderSubtotal',
    'TaxAmount',
    'ShippingAmount',
    'GrandTotal',
    'VerifiedBy',
    'VerifiedAt',
    'SourceSHA256',
  ];

  const rows: string[] = [headers.join(',')];

  for (const doc of verified) {
    const ext = doc.extraction;
    for (const line of ext.lineItems) {
      const cols = [
        doc.organizationId,
        doc.id,
        doc.documentType,
        ext.documentNumber,
        ext.poReference,
        ext.vendorName,
        ext.vendorTaxId,
        ext.documentDate,
        ext.dueDate,
        ext.currency,
        String(line.lineNumber),
        line.normalizedSku ?? line.vendorSku,
        line.description,
        line.quantity,
        line.normalizedUom,
        line.unitPrice,
        line.lineTotal,
        ext.subtotal,
        ext.taxAmount,
        ext.shippingAmount,
        ext.totalAmount,
        ext.reviewedByEmail ?? '',
        ext.reviewedAt ?? '',
        doc.sha256Hash,
      ].map(sanitizeCsvCell);
      rows.push(cols.join(','));
    }
  }

  return rows.join('\n');
}

export function buildVerifiedAccountingJson(documents: DocumentRecord[]): string {
  const verified = documents.filter((d) => d.status === 'verified');
  const payload = {
    schemaVersion: 'distributor-ap-export-v1',
    exportedAt: new Date().toISOString(),
    documentCount: verified.length,
    documents: verified.map((doc) => ({
      id: doc.id,
      organizationId: doc.organizationId,
      documentType: doc.documentType,
      sha256Hash: doc.sha256Hash,
      vendorName: doc.extraction.vendorName,
      vendorTaxId: doc.extraction.vendorTaxId,
      documentNumber: doc.extraction.documentNumber,
      poReference: doc.extraction.poReference,
      documentDate: doc.extraction.documentDate,
      dueDate: doc.extraction.dueDate,
      currency: doc.extraction.currency,
      subtotal: doc.extraction.subtotal,
      taxAmount: doc.extraction.taxAmount,
      shippingAmount: doc.extraction.shippingAmount,
      discountAmount: doc.extraction.discountAmount,
      totalAmount: doc.extraction.totalAmount,
      reviewedByEmail: doc.extraction.reviewedByEmail,
      reviewedAt: doc.extraction.reviewedAt,
      lineItems: doc.extraction.lineItems.map((l) => ({
        lineNumber: l.lineNumber,
        normalizedSku: l.normalizedSku,
        vendorSku: l.vendorSku,
        description: l.description,
        quantity: l.quantity,
        normalizedUom: l.normalizedUom,
        unitPrice: l.unitPrice,
        lineTotal: l.lineTotal,
      })),
    })),
  };
  return JSON.stringify(payload, null, 2);
}
