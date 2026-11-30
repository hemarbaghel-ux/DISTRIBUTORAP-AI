import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createApp } from '../server/createApp.ts';
import {
  classifyGeminiError,
  GeminiExtractionError,
  HardenedExtractionOutcome,
  parseRetryAfterMs,
  withTimeoutAndRetry,
} from '../server/geminiService.ts';
import { logEvent, redactSecretsInText } from '../server/logger.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';

const VALID_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page >>\n(INV-TEST-2026-001)\nendobj\n%%EOF\n',
  'latin1',
);

function makeValidOutcome(invoiceNum = 'INV-TEST-2026-001', attempts = 1): HardenedExtractionOutcome {
  const validated = validateAndReconcileExtraction('invoice', {
    modelUsed: 'gemini-4-hydrogen',
    vendorName: 'Northstar Industrial Supply',
    vendorTaxId: null,
    vendorAddress: '1400 Northstar Industrial Pkwy, Columbus, OH 43215',
    documentNumber: invoiceNum,
    poReference: 'PO-TEST-1001',
    documentDate: '2026-11-20',
    dueDate: '2026-12-20',
    currency: 'USD',
    subtotal: '250.00',
    taxAmount: '20.00',
    shippingAmount: '5.00',
    discountAmount: '0.00',
    totalAmount: '275.00',
    fieldEvidence: {},
    issues: [],
    mathVerified: false,
    lineItems: [
      {
        id: 'li-1',
        lineNumber: 1,
        vendorSku: 'VALVE-100',
        normalizedSku: 'VALVE-100',
        description: 'Industrial Ball Valve',
        quantity: '10',
        rawUom: 'EA',
        normalizedUom: 'EA',
        unitPrice: '25.00',
        lineTotal: '250.00',
        evidence: { rawExcerpt: 'VALVE-100 10 EA 25.00 250.00', pageNumber: 1, confidence: 0.99 },
        mathStatus: 'exact',
        mathDelta: '0.00',
      },
    ],
  });

  return {
    ...validated,
    usage: {
      model: 'gemini-4-hydrogen',
      promptTokens: 5752,
      outputTokens: 1178,
      thoughtsTokens: 941,
      cachedTokens: 0,
      toolUsePromptTokens: 0,
      totalTokens: 7871,
      latencyMs: 25,
      attempts,
      fallbackUsed: false,
    },
  };
}

async function withServer(
  app: ReturnType<typeof createApp>,
  fn: (baseUrl: string, port: number) => Promise<void>,
) {
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as { port: number }).port;
  try {
    await fn(`http://127.0.0.1:${port}`, port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function postPdf(baseUrl: string, pdf: Buffer, filename = 'Northstar_INV-TEST-2026-001.pdf') {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), filename);
  form.append('documentType', 'invoice');
  const res = await fetch(`${baseUrl}/api/ai/analyze-document`, { method: 'POST', body: form });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test('logger preserves numerical token metrics while redacting API keys and credential tokens', () => {
  const originalConsoleLog = console.log;
  const captured: string[] = [];
  console.log = (line: string) => captured.push(line);
  try {
    assert.equal(redactSecretsInText('key=AIzaSyDVqIlcfHGV3NxuZxRRJhkiHaVJwBmjIL0'), 'key=[REDACTED_API_KEY]');
    assert.equal(redactSecretsInText('Bearer secret-jwt-value'), 'Bearer [REDACTED]');

    logEvent('info', 'gemini_extraction_completed', {
      metadata: {
        promptTokens: 5752,
        outputTokens: 1178,
        thoughtsTokens: 941,
        cachedTokens: 0,
        totalTokens: 7871,
        apiKey: 'AIzaSyDVqIlcfHGV3NxuZxRRJhkiHaVJwBmjIL0',
      },
    });
    assert.equal(captured.length, 1);
    const parsed = JSON.parse(captured[0]) as { metadata: Record<string, unknown> };
    assert.equal(parsed.metadata.promptTokens, 5752);
    assert.equal(parsed.metadata.outputTokens, 1178);
    assert.equal(parsed.metadata.thoughtsTokens, 941);
    assert.equal(parsed.metadata.cachedTokens, 0);
    assert.equal(parsed.metadata.totalTokens, 7871);
    assert.equal(parsed.metadata.apiKey, '[REDACTED]');
  } finally {
    console.log = originalConsoleLog;
  }
});

test('withTimeoutAndRetry recovers after temporary 503 and respects Retry-After header', async () => {
  let attempts = 0;
  const err503 = Object.assign(new Error('503 Service Unavailable'), {
    status: 503,
    headers: new Headers({ 'retry-after-ms': '20' }),
  });
  assert.equal(parseRetryAfterMs(err503), 20);

  const res = await withTimeoutAndRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) throw err503;
      return 'recovered';
    },
    { timeoutMs: 500, totalTimeoutMs: 2000, maxRetries: 2, baseDelayMs: 10 },
  );
  assert.equal(res.result, 'recovered');
  assert.equal(res.attempts, 2);
});

test('withTimeoutAndRetry never retries permanent 400 or 401 credential errors', async () => {
  let attempts401 = 0;
  await assert.rejects(
    withTimeoutAndRetry(
      async () => {
        attempts401 += 1;
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      },
      { timeoutMs: 500, maxRetries: 3, baseDelayMs: 10 },
    ),
  );
  assert.equal(attempts401, 1);

  let attempts400 = 0;
  await assert.rejects(
    withTimeoutAndRetry(
      async () => {
        attempts400 += 1;
        throw Object.assign(new Error('Bad Request even mentioning 503 timeout'), { status: 400 });
      },
      { timeoutMs: 500, maxRetries: 3, baseDelayMs: 10 },
    ),
  );
  assert.equal(attempts400, 1);
});

test('HTTP endpoint classifies persistent 503, 429 rate limit, invalid key, timeout, invalid output, and missing PDF', async () => {
  // 1. Missing PDF -> 400 INVALID_DOCUMENT
  const appMissing = createApp({ extractDocumentFn: async () => makeValidOutcome() });
  await withServer(appMissing, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/ai/analyze-document`, { method: 'POST' });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 400);
    assert.equal(body.code, 'FILE_REQUIRED');
    assert.equal(body.errorCategory, 'INVALID_DOCUMENT');
    assert.equal(body.retryable, false);
    assert.ok(typeof body.requestId === 'string');
  });

  // 2. Persistent 503 -> 503 MODEL_UNAVAILABLE (retryable: true)
  const app503 = createApp({
    extractDocumentFn: async () => {
      throw new GeminiExtractionError({
        ...classifyGeminiError(Object.assign(new Error('503 high demand'), { status: 503 })),
        attempts: 3,
        latencyMs: 1500,
        model: 'gemini-4-hydrogen',
      });
    },
  });
  await withServer(app503, async (baseUrl) => {
    const { status, body } = await postPdf(baseUrl, VALID_PDF);
    assert.equal(status, 503);
    assert.equal(body.errorCategory, 'MODEL_UNAVAILABLE');
    assert.equal(body.upstreamStatus, 503);
    assert.equal(body.retryable, true);
    assert.equal(body.attempts, 3);
  });

  // 3. Rate limit 429 -> 429 QUOTA_EXHAUSTED (retryable: true)
  const app429 = createApp({
    extractDocumentFn: async () => {
      throw new GeminiExtractionError({
        ...classifyGeminiError(Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 })),
        attempts: 3,
        latencyMs: 900,
        model: 'gemini-4-hydrogen',
      });
    },
  });
  await withServer(app429, async (baseUrl) => {
    const { status, body } = await postPdf(baseUrl, VALID_PDF);
    assert.equal(status, 429);
    assert.equal(body.errorCategory, 'QUOTA_EXHAUSTED');
    assert.equal(body.upstreamStatus, 429);
    assert.equal(body.retryable, true);
  });

  // 4. Invalid API key -> 502 INVALID_CREDENTIALS (retryable: false, sanitized)
  const appBadKey = createApp({
    extractDocumentFn: async () => {
      throw new GeminiExtractionError({
        ...classifyGeminiError(
          Object.assign(new Error('API_KEY_INVALID for AIzaFakeSecretKey123456789012345'), { status: 400 }),
        ),
        attempts: 1,
        latencyMs: 120,
        model: 'gemini-4-hydrogen',
      });
    },
  });
  await withServer(appBadKey, async (baseUrl) => {
    const { status, body } = await postPdf(baseUrl, VALID_PDF);
    assert.equal(status, 502);
    assert.equal(body.errorCategory, 'INVALID_CREDENTIALS');
    assert.equal(body.retryable, false);
    assert.equal(body.attempts, 1);
    assert.ok(!JSON.stringify(body).includes('AIzaFakeSecretKey'));
  });

  // 5. Timeout -> 504 MODEL_TIMEOUT (retryable: true)
  const appTimeout = createApp({
    extractDocumentFn: async () => {
      throw new GeminiExtractionError({
        ...classifyGeminiError(new Error('AI_MODEL_TIMEOUT: Model request exceeded 35000ms timeout.')),
        attempts: 3,
        latencyMs: 75000,
        model: 'gemini-4-hydrogen',
      });
    },
  });
  await withServer(appTimeout, async (baseUrl) => {
    const { status, body } = await postPdf(baseUrl, VALID_PDF);
    assert.equal(status, 504);
    assert.equal(body.errorCategory, 'MODEL_TIMEOUT');
    assert.equal(body.retryable, true);
  });

  // 6. Invalid structured response -> 502 INVALID_MODEL_OUTPUT
  const appBadJson = createApp({
    extractDocumentFn: async () => {
      throw new GeminiExtractionError({
        ...classifyGeminiError(new Error('Failed to parse structured JSON from extraction model.')),
        attempts: 1,
        latencyMs: 400,
        model: 'gemini-4-hydrogen',
      });
    },
  });
  await withServer(appBadJson, async (baseUrl) => {
    const { status, body } = await postPdf(baseUrl, VALID_PDF);
    assert.equal(status, 502);
    assert.equal(body.errorCategory, 'INVALID_MODEL_OUTPUT');
    assert.equal(body.retryable, true);
  });
});

test('HTTP endpoint propagates client disconnect abortSignal and handles concurrent extraction requests cleanly', async () => {
  let abortedObserved = false;
  let startedSignalResolve!: () => void;
  const startedSignal = new Promise<void>((r) => {
    startedSignalResolve = r;
  });

  const appDisconnect = createApp({
    extractDocumentFn: async (_buf, _mime, _name, _type, opts) => {
      startedSignalResolve();
      await new Promise<void>((resolve) => {
        if (opts?.abortSignal?.aborted) {
          abortedObserved = true;
          resolve();
          return;
        }
        opts?.abortSignal?.addEventListener('abort', () => {
          abortedObserved = true;
          resolve();
        });
      });
      throw new DOMException('Request was aborted.', 'AbortError');
    },
  });

  await withServer(appDisconnect, async (_baseUrl, port) => {
    const boundary = '----TestBoundary123';
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
      ),
      VALID_PDF,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const sock = net.connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => sock.once('connect', resolve));
    sock.write(
      `POST /api/ai/analyze-document HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${body.length}\r\n\r\n`,
    );
    sock.write(body);
    await startedSignal;
    sock.destroy();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(abortedObserved, true, 'AbortSignal must fire when HTTP client disconnects');
  });

  // Concurrent requests + duplicate submissions
  let callCount = 0;
  const appConcurrent = createApp({
    extractDocumentFn: async () => {
      callCount += 1;
      const idx = callCount;
      await new Promise((r) => setTimeout(r, 20));
      return makeValidOutcome(`INV-CONC-${idx}`);
    },
  });
  await withServer(appConcurrent, async (baseUrl) => {
    const responses = await Promise.all([
      postPdf(baseUrl, VALID_PDF, 'dup-1.pdf'),
      postPdf(baseUrl, VALID_PDF, 'dup-2.pdf'),
      postPdf(baseUrl, VALID_PDF, 'dup-3.pdf'),
    ]);
    assert.equal(responses.length, 3);
    for (const r of responses) {
      assert.equal(r.status, 200);
      assert.ok((r.body.usage as { totalTokens: number }).totalTokens === 7871);
    }
  });
});
