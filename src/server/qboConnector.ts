import { DocumentRecord } from '../types/ap.ts';

export interface QboSandboxConfig {
  configured: boolean;
  environment: 'sandbox' | 'production';
  missingVars: string[];
}

export interface QboBillPayload {
  DocNumber: string;
  TxnDate: string;
  DueDate?: string;
  CurrencyRef: { value: string };
  PrivateNote: string;
  VendorRef: { name: string };
  Line: Array<{
    DetailType: 'AccountBasedExpenseLineDetail';
    Amount: number;
    Description: string;
    AccountBasedExpenseLineDetail: {
      AccountRef: { name: string };
    };
  }>;
}

/**
 * Reports whether QuickBooks Online sandbox OAuth credentials are genuinely configured.
 * Never simulates or fakes a QuickBooks Online API transaction.
 */
export function getQboSandboxConfig(): QboSandboxConfig {
  const missingVars: string[] = [];
  if (!process.env.QBO_CLIENT_ID) missingVars.push('QBO_CLIENT_ID');
  if (!process.env.QBO_CLIENT_SECRET) missingVars.push('QBO_CLIENT_SECRET');
  if (!process.env.QBO_REDIRECT_URI) missingVars.push('QBO_REDIRECT_URI');

  return {
    configured: missingVars.length === 0,
    environment: process.env.QBO_ENVIRONMENT === 'production' ? 'production' : 'sandbox',
    missingVars,
  };
}

/**
 * Deterministically maps a human-verified invoice into an official QuickBooks Online Bill payload
 * (unpaid AP bill only — never initiates a payment).
 */
export function mapVerifiedDocumentToQboBillPayload(
  doc: DocumentRecord,
  batchCode: string,
): QboBillPayload {
  if (doc.status !== 'verified') {
    throw new Error('Only human-verified documents may be mapped to QuickBooks Online Bill payloads.');
  }
  const ext = doc.extraction;
  return {
    DocNumber: (ext.documentNumber ?? `DOC-${doc.id}`).slice(0, 21),
    TxnDate: ext.documentDate ?? new Date().toISOString().slice(0, 10),
    ...(ext.dueDate ? { DueDate: ext.dueDate } : {}),
    CurrencyRef: { value: ext.currency || 'USD' },
    PrivateNote: `DistributorAP verified export batch ${batchCode} | Org ${doc.organizationId} | Doc ${doc.id} | SHA256 ${doc.sha256Hash.slice(0, 16)}`,
    VendorRef: { name: ext.vendorName ?? 'Unassigned Vendor' },
    Line: ext.lineItems.map((line) => ({
      DetailType: 'AccountBasedExpenseLineDetail',
      Amount: Number(line.lineTotal),
      Description: `${line.normalizedSku ?? line.vendorSku ?? ''} ${line.description} (${line.quantity} ${line.normalizedUom})`.trim(),
      AccountBasedExpenseLineDetail: {
        AccountRef: { name: 'Cost of Goods Sold - Wholesale Inventory' },
      },
    })),
  };
}
