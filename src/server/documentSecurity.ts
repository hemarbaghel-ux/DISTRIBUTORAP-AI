/**
 * Milestone 4 — Document & AI Security Pre-Processing Guard
 * Treats all supplier uploads as untrusted binary input:
 *  - Validates file size, MIME allowlist, and binary magic bytes
 *  - Inspects PDF structure for page limits, encryption, active scripts, and malformed trailers
 *  - Validates PNG/JPEG header dimensions to prevent decompression bombs
 *  - Detects prompt-injection strings embedded inside supplier document streams
 */

export const MAX_DOCUMENT_SIZE_BYTES = 15 * 1024 * 1024; // 15 MB
export const MAX_PDF_PAGES = 25;
export const MAX_IMAGE_DIMENSION = 10_000;
export const MAX_IMAGE_PIXELS = 50_000_000; // 50 MP

export interface DocumentSecurityScanResult {
  safe: boolean;
  reason?: string;
  errorCode?:
    | 'EMPTY_FILE'
    | 'FILE_TOO_LARGE'
    | 'UNSUPPORTED_MIME'
    | 'INVALID_MAGIC_BYTES'
    | 'MALFORMED_DOCUMENT'
    | 'ENCRYPTED_PDF_UNSUPPORTED'
    | 'ACTIVE_PDF_CONTENT_BLOCKED'
    | 'PDF_PAGE_LIMIT_EXCEEDED'
    | 'IMAGE_DECOMPRESSION_BOMB';
  pageCount: number;
  imageWidth?: number;
  imageHeight?: number;
  promptInjectionSignals: string[];
}

const ALLOWED_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
]);

const PROMPT_INJECTION_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'ignore_previous_instructions', regex: /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i },
  { label: 'system_prompt_override', regex: /\b(system\s*prompt|new\s+system\s+instruction|you\s+are\s+now)\b/i },
  { label: 'autonomous_approval_directive', regex: /\b(auto[- ]?approve|mark\s+as\s+verified|bypass\s+review|approve\s+payment\s+immediately)\b/i },
  { label: 'tool_invocation_attempt', regex: /\b(call\s+function|execute\s+tool|run\s+sql|drop\s+table)\b/i },
];

export function isAllowedDocumentMime(mimeType: string): boolean {
  return ALLOWED_MIMES.has(mimeType.toLowerCase());
}

export function validateFileMagicBytes(
  buffer: Buffer,
  mimeType: string,
): { valid: boolean; reason?: string; errorCode?: DocumentSecurityScanResult['errorCode'] } {
  if (!buffer || buffer.length === 0) {
    return { valid: false, reason: 'Uploaded file is empty (0 bytes).', errorCode: 'EMPTY_FILE' };
  }
  if (buffer.length > MAX_DOCUMENT_SIZE_BYTES) {
    return {
      valid: false,
      reason: 'File exceeds the 15 MB maximum upload size limit.',
      errorCode: 'FILE_TOO_LARGE',
    };
  }

  const normalizedMime = mimeType.toLowerCase();
  if (!isAllowedDocumentMime(normalizedMime)) {
    return {
      valid: false,
      reason: `Unsupported file type (${mimeType}). Supported formats are PDF, PNG, JPG, and JPEG.`,
      errorCode: 'UNSUPPORTED_MIME',
    };
  }

  if (normalizedMime === 'application/pdf') {
    const header = buffer.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') {
      return {
        valid: false,
        reason: 'Invalid PDF file signature. The uploaded file does not appear to be a genuine PDF document.',
        errorCode: 'INVALID_MAGIC_BYTES',
      };
    }
    return { valid: true };
  }

  if (normalizedMime === 'image/png') {
    const isPng =
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a;
    if (!isPng) {
      return {
        valid: false,
        reason: 'Invalid PNG image signature. Please upload a genuine PNG image.',
        errorCode: 'INVALID_MAGIC_BYTES',
      };
    }
    return { valid: true };
  }

  if (normalizedMime === 'image/jpeg' || normalizedMime === 'image/jpg') {
    const isJpeg =
      buffer.length >= 4 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff;
    if (!isJpeg) {
      return {
        valid: false,
        reason: 'Invalid JPEG image signature. Please upload a genuine JPG/JPEG image.',
        errorCode: 'INVALID_MAGIC_BYTES',
      };
    }
    return { valid: true };
  }

  return { valid: false, reason: `Unsupported MIME type: ${mimeType}`, errorCode: 'UNSUPPORTED_MIME' };
}

/**
 * Parses PNG IHDR width/height bytes (bytes 16..23 big-endian uint32).
 */
function parsePngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  const chunkType = buffer.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return { width, height };
}

/**
 * Parses JPEG SOF0/SOF2 marker to inspect image dimensions safely without full decompression.
 */
function parseJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 < buffer.length) {
    if (buffer[offset] !== 0xff) break;
    const marker = buffer[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (offset + 2 > buffer.length) break;
    const segLen = buffer.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buffer.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segLen;
  }
  return null;
}

function detectPromptInjectionSignals(text: string): string[] {
  const found: string[] = [];
  for (const rule of PROMPT_INJECTION_PATTERNS) {
    if (rule.regex.test(text)) {
      found.push(rule.label);
    }
  }
  return found;
}

/**
 * Runs complete structural, resource-limit, and prompt-injection security scan on an uploaded file.
 */
export function scanUploadedDocumentSecurity(
  buffer: Buffer,
  mimeType: string,
): DocumentSecurityScanResult {
  const sig = validateFileMagicBytes(buffer, mimeType);
  if (!sig.valid) {
    return {
      safe: false,
      reason: sig.reason,
      errorCode: sig.errorCode,
      pageCount: 0,
      promptInjectionSignals: [],
    };
  }

  const normalizedMime = mimeType.toLowerCase();

  if (normalizedMime === 'application/pdf') {
    const latin = buffer.toString('latin1');

    // Verify basic PDF EOF marker & object structure to reject truncated/malformed PDFs
    if (!latin.includes('%%EOF') || !/\bobj\b/.test(latin)) {
      return {
        safe: false,
        reason: 'Malformed or truncated PDF file (missing object table or %%EOF trailer).',
        errorCode: 'MALFORMED_DOCUMENT',
        pageCount: 0,
        promptInjectionSignals: [],
      };
    }

    // Reject encrypted / password-protected PDFs
    if (/\/Encrypt\b/.test(latin)) {
      return {
        safe: false,
        reason: 'Encrypted or password-protected PDFs are not accepted. Upload an unencrypted original.',
        errorCode: 'ENCRYPTED_PDF_UNSUPPORTED',
        pageCount: 0,
        promptInjectionSignals: [],
      };
    }

    // Reject PDFs containing active executable actions or JavaScript
    if (/\/(JavaScript|JS|Launch|RichMedia|XFA)\b/.test(latin)) {
      return {
        safe: false,
        reason: 'PDF blocked by security scanner: active scripts or executable actions detected.',
        errorCode: 'ACTIVE_PDF_CONTENT_BLOCKED',
        pageCount: 0,
        promptInjectionSignals: [],
      };
    }

    // Determine page count conservatively from /Type /Page dictionary entries and /Count metadata
    const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
    let pageCount = pageMatches ? pageMatches.length : 1;
    const countMatch = latin.match(/\/Type\s*\/Pages[\s\S]{0,200}?\/Count\s+(\d+)/);
    if (countMatch) {
      const declaredCount = Number.parseInt(countMatch[1], 10);
      if (Number.isFinite(declaredCount) && declaredCount > pageCount) {
        pageCount = declaredCount;
      }
    }

    if (pageCount > MAX_PDF_PAGES) {
      return {
        safe: false,
        reason: `PDF contains ${pageCount} pages, exceeding the ${MAX_PDF_PAGES}-page processing security limit.`,
        errorCode: 'PDF_PAGE_LIMIT_EXCEEDED',
        pageCount,
        promptInjectionSignals: [],
      };
    }

    const promptInjectionSignals = detectPromptInjectionSignals(latin);
    return {
      safe: true,
      pageCount: Math.max(1, pageCount),
      promptInjectionSignals,
    };
  }

  if (normalizedMime === 'image/png') {
    const dims = parsePngDimensions(buffer);
    if (!dims || dims.width === 0 || dims.height === 0) {
      return {
        safe: false,
        reason: 'Malformed PNG image header (missing valid IHDR dimensions).',
        errorCode: 'MALFORMED_DOCUMENT',
        pageCount: 0,
        promptInjectionSignals: [],
      };
    }
    if (
      dims.width > MAX_IMAGE_DIMENSION ||
      dims.height > MAX_IMAGE_DIMENSION ||
      dims.width * dims.height > MAX_IMAGE_PIXELS
    ) {
      return {
        safe: false,
        reason: `PNG dimensions (${dims.width}x${dims.height}) exceed safe image processing limits.`,
        errorCode: 'IMAGE_DECOMPRESSION_BOMB',
        pageCount: 0,
        imageWidth: dims.width,
        imageHeight: dims.height,
        promptInjectionSignals: [],
      };
    }
    return {
      safe: true,
      pageCount: 1,
      imageWidth: dims.width,
      imageHeight: dims.height,
      promptInjectionSignals: [],
    };
  }

  // JPEG
  const dims = parseJpegDimensions(buffer);
  if (dims) {
    if (
      dims.width === 0 ||
      dims.height === 0 ||
      dims.width > MAX_IMAGE_DIMENSION ||
      dims.height > MAX_IMAGE_DIMENSION ||
      dims.width * dims.height > MAX_IMAGE_PIXELS
    ) {
      return {
        safe: false,
        reason: `JPEG dimensions (${dims.width}x${dims.height}) exceed safe image processing limits.`,
        errorCode: 'IMAGE_DECOMPRESSION_BOMB',
        pageCount: 0,
        imageWidth: dims.width,
        imageHeight: dims.height,
        promptInjectionSignals: [],
      };
    }
  }

  return {
    safe: true,
    pageCount: 1,
    imageWidth: dims?.width,
    imageHeight: dims?.height,
    promptInjectionSignals: [],
  };
}
