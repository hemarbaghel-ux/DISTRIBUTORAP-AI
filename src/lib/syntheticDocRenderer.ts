import zlib from 'node:zlib';
import { DocumentType } from '../types/ap.ts';

export type SupplierLayoutStyle =
  | 'tabular_standard'
  | 'compact_wholesale'
  | 'remittance_boxed'
  | 'multipage_manifest';

export type ArtifactFormat = 'pdf' | 'png';

export interface RenderLineSpec {
  lineNumber: number;
  vendorSku: string;
  description: string;
  quantity: string;
  uom: string;
  unitPrice: string;
  lineTotal: string;
}

export interface RenderDocumentSpec {
  docId: string;
  documentType: DocumentType;
  layout: SupplierLayoutStyle;
  format: ArtifactFormat;
  pageCountTarget?: number;
  scannedNoiseLevel?: 'none' | 'light' | 'moderate';
  vendorName: string;
  vendorTaxId: string | null;
  vendorAddress: string | null;
  buyerName: string;
  buyerAddress: string;
  documentNumber: string | null;
  poReference: string | null;
  documentDate: string | null;
  dueDate: string | null;
  currency: string;
  subtotal: string;
  taxAmount: string;
  shippingAmount: string;
  discountAmount: string;
  totalAmount: string;
  notes?: string;
  lineItems: RenderLineSpec[];
}

function docTypeBanner(type: DocumentType): string {
  switch (type) {
    case 'invoice':
      return 'SUPPLIER INVOICE';
    case 'purchase_order':
      return 'PURCHASE ORDER';
    case 'packing_slip':
      return 'GOODS RECEIPT / PACKING SLIP';
  }
}

function escapePdfText(text: string): string {
  return text
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function padRight(val: string, len: number): string {
  return val.length >= len ? val.slice(0, len) : val + ' '.repeat(len - val.length);
}

function padLeft(val: string, len: number): string {
  return val.length >= len ? val.slice(0, len) : ' '.repeat(len - val.length) + val;
}

function buildHeaderLines(spec: RenderDocumentSpec, pageNum: number, totalPages: number): string[] {
  const banner = docTypeBanner(spec.documentType);
  const lines: string[] = [];

  if (spec.layout === 'compact_wholesale') {
    lines.push(`${banner} [WHOLESALE B2B]                 Page ${pageNum} of ${totalPages}`);
    lines.push(`Supplier: ${spec.vendorName} | Tax ID: ${spec.vendorTaxId ?? 'N/A'}`);
    if (spec.vendorAddress) lines.push(`From: ${spec.vendorAddress}`);
    lines.push(`Bill/Ship To: ${spec.buyerName} (${spec.buyerAddress})`);
    lines.push(
      `Doc#: ${spec.documentNumber ?? 'UNASSIGNED'}   PO Ref: ${spec.poReference ?? 'NONE'}   Date: ${spec.documentDate ?? 'N/A'}   Due: ${spec.dueDate ?? 'N/A'}   Curr: ${spec.currency}`,
    );
  } else if (spec.layout === 'remittance_boxed') {
    lines.push(`==============================================================================`);
    lines.push(`  Supplier: ${spec.vendorName}   [${banner} | Page ${pageNum}/${totalPages}]`);
    if (spec.vendorAddress) lines.push(`  Address : ${spec.vendorAddress}`);
    lines.push(`  Tax ID: ${padRight(spec.vendorTaxId ?? 'N/A', 28)} Doc No: ${spec.documentNumber ?? 'N/A'}   Curr: ${spec.currency}`);
    lines.push(`  Customer: ${padRight(spec.buyerName, 34)} PO Reference: ${spec.poReference ?? 'MISSING'}`);
    lines.push(`  Issue Date: ${padRight(spec.documentDate ?? 'N/A', 32)} Due Date: ${spec.dueDate ?? 'N/A'}`);
    lines.push(`==============================================================================`);
  } else {
    lines.push(`${banner}                                          Page ${pageNum} of ${totalPages}`);
    lines.push(`------------------------------------------------------------------------------`);
    lines.push(`VENDOR : ${spec.vendorName}`);
    if (spec.vendorTaxId) lines.push(`TAX ID : ${spec.vendorTaxId}`);
    if (spec.vendorAddress) lines.push(`ADDRESS: ${spec.vendorAddress}`);
    lines.push(`BUYER  : ${spec.buyerName} - ${spec.buyerAddress}`);
    lines.push(`DOC #  : ${spec.documentNumber ?? 'N/A'}    |    PO REF: ${spec.poReference ?? 'NONE'}`);
    lines.push(
      `DATE   : ${spec.documentDate ?? 'N/A'}    |    DUE   : ${spec.dueDate ?? 'N/A'}    |    CURR: ${spec.currency}`,
    );
    lines.push(`------------------------------------------------------------------------------`);
  }

  return lines;
}

function buildTotalsLines(spec: RenderDocumentSpec): string[] {
  const isSlip = spec.documentType === 'packing_slip';
  const lines: string[] = [];
  lines.push(`------------------------------------------------------------------------------`);
  if (spec.notes) {
    lines.push(`Notes: ${spec.notes}`);
  }
  if (!isSlip) {
    lines.push(`                                        Subtotal (${spec.currency}): ${padLeft(spec.subtotal, 12)}`);
    lines.push(`                                        Tax      (${spec.currency}): ${padLeft(spec.taxAmount, 12)}`);
    lines.push(`                                        Freight  (${spec.currency}): ${padLeft(spec.shippingAmount, 12)}`);
    lines.push(`                                        Discount (${spec.currency}): ${padLeft(spec.discountAmount, 12)}`);
    lines.push(`                                        TOTAL    (${spec.currency}): ${padLeft(spec.totalAmount, 12)}`);
  } else {
    lines.push(`Received By Warehouse Clerk (Verified Dock Count). Quantities reflect actual delivery.`);
  }
  lines.push(`==============================================================================`);
  return lines;
}

function formatItemTableRow(spec: RenderDocumentSpec, item: RenderLineSpec): string {
  const showPrices = spec.documentType !== 'packing_slip';
  const skuCol = item.vendorSku.length >= 18 ? `${item.vendorSku} ` : padRight(item.vendorSku, 18);
  const descCol = padRight(item.description, 24);
  const qtyCol = padLeft(item.quantity, 7);
  const uomCol = padRight(item.uom, 4);
  if (!showPrices) {
    return `${padLeft(String(item.lineNumber), 2)}  ${skuCol} ${descCol} ${qtyCol} ${uomCol} [RECEIVED]`;
  }
  const priceCol = padLeft(item.unitPrice, 9);
  const totalCol = padLeft(item.lineTotal, 10);
  return `${padLeft(String(item.lineNumber), 2)} ${skuCol} ${descCol} ${qtyCol} ${uomCol} ${priceCol} ${totalCol}`;
}

function paginateLines(spec: RenderDocumentSpec): string[][] {
  const minPages = Math.max(1, spec.pageCountTarget ?? 1);
  const maxItemsPerPage = minPages > 1 ? Math.max(2, Math.ceil(spec.lineItems.length / minPages)) : 28;

  const chunks: RenderLineSpec[][] = [];
  for (let i = 0; i < spec.lineItems.length; i += maxItemsPerPage) {
    chunks.push(spec.lineItems.slice(i, i + maxItemsPerPage));
  }
  if (chunks.length === 0) {
    chunks.push([]);
  }
  while (chunks.length < minPages) {
    chunks.push([]);
  }

  const totalPages = chunks.length;
  const tableHeader =
    spec.documentType === 'packing_slip'
      ? `#   SKU            Description                Qty     UOM   Status`
      : `#  SKU            Description                Qty     UOM  UnitPrice  LineTotal`;

  return chunks.map((chunk, idx) => {
    const pageNum = idx + 1;
    const rows: string[] = [];
    rows.push(...buildHeaderLines(spec, pageNum, totalPages));
    rows.push(tableHeader);
    rows.push(`------------------------------------------------------------------------------`);
    if (chunk.length === 0) {
      rows.push(
        pageNum === totalPages
          ? `--- Summary & Financial Reconciliation Page ---`
          : `--- Continued on next page ---`,
      );
    } else {
      for (const item of chunk) {
        rows.push(formatItemTableRow(spec, item));
      }
    }
    if (pageNum === totalPages) {
      rows.push(...buildTotalsLines(spec));
    } else {
      rows.push(``);
      rows.push(`Continued on Page ${pageNum + 1} of ${totalPages}...`);
    }
    return rows;
  });
}

/**
 * Generates a valid, clean multi-page PDF 1.4 document in pure Node.js without external libraries.
 * Passes `scanUploadedDocumentSecurity` (%PDF-, obj, %%EOF, /Count N) and reads cleanly via Gemini PDF ingestion.
 */
export function renderSyntheticPdf(spec: RenderDocumentSpec): Buffer {
  const pages = paginateLines(spec);

  // Object layout:
  // 1: Catalog
  // 2: Pages
  // 3: Font (Courier monospace for crisp column alignment)
  // 4: FontBold (Courier-Bold)
  // For each page i (0..P-1):
  //   pageObj = 5 + i * 2
  //   contentObj = 6 + i * 2
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  for (let i = 0; i < pages.length; i++) {
    pageObjNums.push(5 + i * 2);
  }

  objects[1] = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;
  objects[2] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`;
  objects[3] = `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n`;
  objects[4] = `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>\nendobj\n`;

  pages.forEach((pageLines, i) => {
    const pageObj = 5 + i * 2;
    const contentObj = 6 + i * 2;

    const commands: string[] = ['BT'];
    let y = 752;
    pageLines.forEach((line, lineIdx) => {
      const fontRef = lineIdx === 0 ? '/F2 10 Tf' : '/F1 9.5 Tf';
      commands.push(fontRef);
      commands.push(`1 0 0 1 36 ${y} Tm`);
      commands.push(`(${escapePdfText(line)}) Tj`);
      y -= 14;
    });
    commands.push('ET');
    const streamData = commands.join('\n');

    objects[pageObj] =
      `${pageObj} 0 obj\n` +
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> ` +
      `/Contents ${contentObj} 0 R >>\n` +
      `endobj\n`;

    objects[contentObj] =
      `${contentObj} 0 obj\n` +
      `<< /Length ${Buffer.byteLength(streamData, 'latin1')} >>\n` +
      `stream\n${streamData}\nendstream\nendobj\n`;
  });

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [0];
  let currentOffset = parts[0].length;

  for (let objId = 1; objId < objects.length; objId++) {
    offsets[objId] = currentOffset;
    const buf = Buffer.from(objects[objId], 'latin1');
    parts.push(buf);
    currentOffset += buf.length;
  }

  const xrefOffset = currentOffset;
  const xrefLines = [`xref\n0 ${objects.length}\n`, `0000000000 65535 f \n`];
  for (let objId = 1; objId < objects.length; objId++) {
    xrefLines.push(`${String(offsets[objId]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer =
    `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;

  parts.push(Buffer.from(xrefLines.join('') + trailer, 'latin1'));
  return Buffer.concat(parts);
}

// --- Pure Node PNG Bitmap Renderer for Realistic Scanned Documents ---

// Minimal crisp 5x7 pixel font for printable ASCII (encoded row-by-row, 5 bits per row)
const FONT_5X7: Record<string, number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '!': [4, 4, 4, 4, 4, 0, 4],
  '"': [10, 10, 10, 0, 0, 0, 0],
  '#': [10, 31, 10, 10, 31, 10, 0],
  '$': [4, 15, 20, 14, 5, 30, 4],
  '%': [24, 25, 2, 4, 8, 19, 3],
  '&': [12, 18, 20, 8, 21, 18, 13],
  "'": [4, 4, 8, 0, 0, 0, 0],
  '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
  '*': [0, 4, 21, 14, 21, 4, 0],
  '+': [0, 4, 4, 31, 4, 4, 0],
  ',': [0, 0, 0, 0, 0, 4, 8],
  '-': [0, 0, 0, 31, 0, 0, 0],
  '.': [0, 0, 0, 0, 0, 12, 12],
  '/': [1, 2, 2, 4, 8, 8, 16],
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 6, 8, 16, 31],
  '3': [30, 1, 1, 14, 1, 1, 30],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [6, 8, 16, 30, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 2, 12],
  ':': [0, 12, 12, 0, 12, 12, 0],
  ';': [0, 12, 12, 0, 4, 4, 8],
  '=': [0, 0, 31, 0, 31, 0, 0],
  '?': [14, 17, 1, 2, 4, 0, 4],
  '@': [14, 17, 23, 21, 23, 16, 14],
  'A': [14, 17, 17, 31, 17, 17, 17],
  'B': [30, 17, 17, 30, 17, 17, 30],
  'C': [14, 17, 16, 16, 16, 17, 14],
  'D': [28, 18, 17, 17, 17, 18, 28],
  'E': [31, 16, 16, 30, 16, 16, 31],
  'F': [31, 16, 16, 30, 16, 16, 16],
  'G': [14, 17, 16, 23, 17, 17, 15],
  'H': [17, 17, 17, 31, 17, 17, 17],
  'I': [14, 4, 4, 4, 4, 4, 14],
  'J': [7, 2, 2, 2, 2, 18, 12],
  'K': [17, 18, 20, 24, 20, 18, 17],
  'L': [16, 16, 16, 16, 16, 16, 31],
  'M': [17, 27, 21, 21, 17, 17, 17],
  'N': [17, 25, 21, 19, 17, 17, 17],
  'O': [14, 17, 17, 17, 17, 17, 14],
  'P': [30, 17, 17, 30, 16, 16, 16],
  'Q': [14, 17, 17, 17, 21, 18, 13],
  'R': [30, 17, 17, 30, 20, 18, 17],
  'S': [15, 16, 16, 14, 1, 1, 30],
  'T': [31, 4, 4, 4, 4, 4, 4],
  'U': [17, 17, 17, 17, 17, 17, 14],
  'V': [17, 17, 17, 17, 17, 10, 4],
  'W': [17, 17, 17, 21, 21, 27, 17],
  'X': [17, 17, 10, 4, 10, 17, 17],
  'Y': [17, 17, 10, 4, 4, 4, 4],
  'Z': [31, 1, 2, 4, 8, 16, 31],
  '[': [14, 8, 8, 8, 8, 8, 14],
  ']': [14, 2, 2, 2, 2, 2, 14],
  '_': [0, 0, 0, 0, 0, 0, 31],
  '|': [4, 4, 4, 4, 4, 4, 4],
};

function getGlyph(ch: string): number[] {
  const upper = ch.toUpperCase();
  return FONT_5X7[ch] ?? FONT_5X7[upper] ?? FONT_5X7[' '];
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const crcVal = crc32(Buffer.concat([typeBuf, data]));
  crcBuf.writeUInt32BE(crcVal, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Deterministic 32-bit PRNG for repeatable simulated scanner speckle.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a valid, realistic grayscale scanned PNG image (readable by OCR / Gemini Vision)
 * in pure Node.js without external image libraries.
 */
export function renderSyntheticScannedPng(spec: RenderDocumentSpec): Buffer {
  const pages = paginateLines(spec);
  // Combine all lines on a single tall crisp sheet if <= 45 lines so single scanned image shows full context
  const lines = pages.flat().slice(0, 48);
  const width = 1080;
  const lineStepY = 24;
  const height = Math.max(820, 110 + lines.length * lineStepY);
  const stride = width + 1; // 1 filter byte per scanline + 8-bit grayscale pixels
  const raw = Buffer.alloc(stride * height, 248); // off-white paper tone

  const noiseLevel = spec.scannedNoiseLevel ?? 'light';
  const rand = mulberry32(
    spec.docId.split('').reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 17),
  );

  // Subtle paper grain & scanned border frame
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter type 0 (None)
    for (let x = 0; x < width; x++) {
      let shade = 248;
      if (x < 18 || x > width - 19 || y < 18 || y > height - 19) {
        shade = 215; // scanner edge shadow
      } else if (noiseLevel !== 'none') {
        const threshold = noiseLevel === 'moderate' ? 0.014 : 0.004;
        if (rand() < threshold) {
          shade = 192 + Math.floor(rand() * 38);
        }
      }
      raw[y * stride + 1 + x] = shade;
    }
  }

  // Subtle header divider bar & ink rendering (2x scaled 5x7 glyph font)
  const scale = 2;
  const charAdvance = 6 * scale; // 12px per char
  const startX = 44;
  let cursorY = 48;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const text = lines[lineIdx];
    const inkShade = lineIdx === 0 ? 12 : 24; // slightly darker banner text
    const maxChars = Math.min(text.length, Math.floor((width - startX * 2) / charAdvance));

    for (let ci = 0; ci < maxChars; ci++) {
      const glyph = getGlyph(text[ci]);
      const baseX = startX + ci * charAdvance;
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col++) {
          if ((bits & (1 << (4 - col))) !== 0) {
            for (let sy = 0; sy < scale; sy++) {
              for (let sx = 0; sx < scale; sx++) {
                const px = baseX + col * scale + sx;
                const py = cursorY + row * scale + sy;
                if (px >= 0 && px < width && py >= 0 && py < height) {
                  raw[py * stride + 1 + px] = inkShade;
                }
              }
            }
          }
        }
      }
    }
    cursorY += lineStepY;
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 0; // color type 0 = Grayscale
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const compressed = zlib.deflateSync(raw, { level: 6 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function renderSyntheticArtifact(spec: RenderDocumentSpec): {
  buffer: Buffer;
  mimeType: 'application/pdf' | 'image/png';
  filename: string;
} {
  if (spec.format === 'png') {
    return {
      buffer: renderSyntheticScannedPng(spec),
      mimeType: 'image/png',
      filename: `${spec.docId}.png`,
    };
  }
  return {
    buffer: renderSyntheticPdf(spec),
    mimeType: 'application/pdf',
    filename: `${spec.docId}.pdf`,
  };
}
