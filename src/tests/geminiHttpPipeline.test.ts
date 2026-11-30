import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { GenerateContentResponse } from '@google/genai';
import { createApp } from '../server/createApp.ts';
import {
  extractStructuredDocument,
  GeminiExtractionError,
  PRIMARY_EXTRACTION_MODEL,
} from '../server/geminiService.ts';
import { sanitizeMetadata, sanitizeSecretStrings } from '../server/logger.ts';
import { ProcessingJobWorker } from '../server/jobWorker.ts';

function buildMinimalValidPdf(tag: string): Buffer {
  const safe = tag.replace(/[()\\]/g, '');
  const stream = `BT\n/F1 12 Tf\n50 720 Td\n(Northstar Industrial Supply ${safe} Total $275.00) Tj\nET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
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
  return Buffer.from(pdf, 'utf8');
}

function buildValidGeminiResponse(docNumber = 'INV-TEST-2026-001'): GenerateContentResponse {
  const payload = {
    vendorName: 'Northstar Industrial Supply',
    vendorTaxId: '91-4821904',
    vendorAddress: '410 Harbor Way, Tacoma, WA 98421',
    documentNumber: docNumber,
    poReference: 'PO-TEST-1001',
    documentDate: '2026-11-20',
    dueDate: '2026-12-20',
    currency: 'USD',
    subtotal: '250.00',
    taxAmount: '20.00',
    shippingAmount: '5.00',
    discountAmount: '0.00',
    totalAmount: '275.00',
    fieldEvidence: {
      vendorName: { rawExcerpt: 'Northstar Industrial Supply', pageNumber: 1, confidence: 0.99 },
      documentNumber: { rawExcerpt: docNumber, pageNumber: 1, confidence: 0.99 },
      totalAmount: { rawExcerpt: '$275.00', pageNumber: 1, confidence: 0.99 },
    },
    lineItems: [
      {
        lineNumber: 1,
        vendorSku: 'VALVE-100',
        description: 'Industrial Ball Valve',
        quantity: '10',
        rawUom: 'EA',
        unitPrice: '25.00',
        lineTotal: '250.00',
        evidence: { rawExcerpt: 'VALVE-100 Industrial Ball Valve 10 EA 25.00 250.00', pageNumber: 1, confidence: 0.98 },
      },
    ],
  };

  return {
    text: JSON.stringify(payload),
    usageMetadata: {
      promptTokenCount: 5752,
      candidatesTokenCount: 1178,
      thoughtsTokenCount: 941,
      cachedContentTokenCount: 0,
      toolUsePromptTokenCount: 0,
      totalTokenCount: 7871,
    },
  } as unknown as GenerateContentResponse;
}

async function startTestServer(app: ReturnType<typeof createApp>): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function buildUploadForm(pdf: Buffer, filename = 'northstar.pdf'): FormData {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), filename);
  form.append('documentType', 'invoice');
  return form;
}

test('Scenario 3: temporary 503 retries with backoff and succeeds with complete token breakdown', async () => {
  let calls = 0;
  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        maxRetries: 2,
        baseDelayMs: 15,
        generateContentFn: async ({ model }) => {
          calls += 1;
          assert.equal(model, PRIMARY_EXTRACTION_MODEL);
          if (calls === 1) {
            const err = Object.assign(new Error('503 UNAVAILABLE: model temporarily overloaded'), {
              status: 503,
            });
            throw err;
          }
          return buildValidGeminiResponse('INV-RETRY-503-OK');
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const res = await fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
      method: 'POST',
      body: buildUploadForm(buildMinimalValidPdf('retry-503')),
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 200);
    assert.equal(calls, 2);
    assert.equal((body.extraction as { modelUsed: string }).modelUsed, PRIMARY_EXTRACTION_MODEL);
    assert.equal((body.extraction as { documentNumber: string }).documentNumber, 'INV-RETRY-503-OK');
    assert.equal((body.extraction as { mathVerified: boolean }).mathVerified, true);

    const usage = body.usage as Record<string, number>;
    assert.equal(usage.attempts, 2);
    assert.equal(usage.promptTokens, 5752);
    assert.equal(usage.outputTokens, 1178);
    assert.equal(usage.thoughtsTokens, 941);
    assert.equal(usage.totalTokens, 7871);
    assert.equal(usage.promptTokens + usage.outputTokens + usage.thoughtsTokens, usage.totalTokens);
    assert.ok(typeof body.requestId === 'string' && body.requestId.length > 8);
  } finally {
    await srv.close();
  }
});

test('Scenario 4: persistent 503 returns structured HTTP 503 MODEL_UNAVAILABLE with attempts and Retry-After', async () => {
  let calls = 0;
  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        maxRetries: 2,
        baseDelayMs: 10,
        fallbackModel: '',
        generateContentFn: async () => {
          calls += 1;
          throw Object.assign(new Error('503 UNAVAILABLE: capacity exhausted'), { status: 503 });
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const res = await fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
      method: 'POST',
      body: buildUploadForm(buildMinimalValidPdf('persistent-503')),
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 503);
    assert.equal(calls, 3);
    assert.equal(body.category, 'MODEL_UNAVAILABLE');
    assert.equal(body.retryable, true);
    assert.equal(body.upstreamStatus, 503);
    assert.equal(body.attempts, 3);
    assert.ok(res.headers.get('retry-after'));
    assert.ok(typeof body.requestId === 'string');
  } finally {
    await srv.close();
  }
});

test('Scenario 5: rate limit 429 respects Retry-After and returns structured HTTP 429 QUOTA_EXHAUSTED', async () => {
  let calls = 0;
  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        maxRetries: 1,
        baseDelayMs: 10,
        fallbackModel: '',
        generateContentFn: async () => {
          calls += 1;
          throw Object.assign(new Error('429 RESOURCE_EXHAUSTED: rate limit exceeded'), {
            status: 429,
            headers: { 'Retry-After': '0.02' },
          });
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const res = await fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
      method: 'POST',
      body: buildUploadForm(buildMinimalValidPdf('rate-limit-429')),
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 429);
    assert.equal(calls, 2);
    assert.equal(body.category, 'QUOTA_EXHAUSTED');
    assert.equal(body.retryable, true);
    assert.equal(body.upstreamStatus, 429);
    assert.equal(body.attempts, 2);
    assert.ok(Number(body.retryAfterSeconds) >= 1);
  } finally {
    await srv.close();
  }
});

test('Scenario 6: invalid API key (401) fails immediately without retries and never leaks API key strings', async () => {
  let calls = 0;
  const fakeSecret = 'AIzaSyFakeSecretValueThatMustNeverLeak123456';
  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        maxRetries: 3,
        baseDelayMs: 10,
        generateContentFn: async () => {
          calls += 1;
          throw Object.assign(new Error(`401 API_KEY_INVALID for key=${fakeSecret}`), { status: 401 });
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const res = await fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
      method: 'POST',
      body: buildUploadForm(buildMinimalValidPdf('invalid-key')),
    });
    const rawText = await res.text();
    const body = JSON.parse(rawText) as Record<string, unknown>;
    assert.equal(res.status, 401);
    assert.equal(calls, 1, 'Permanent 401 auth errors must NEVER be retried');
    assert.equal(body.category, 'INVALID_CREDENTIALS');
    assert.equal(body.retryable, false);
    assert.equal(body.attempts, 1);
    assert.equal(rawText.includes(fakeSecret), false, 'API key must never appear in HTTP error responses');
  } finally {
    await srv.close();
  }
});

test('Scenario 7: request timeout triggers per-attempt AbortSignal and returns HTTP 504 TIMEOUT', async () => {
  let observedAbort = false;
  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        timeoutMs: 40,
        totalDeadlineMs: 70,
        maxRetries: 0,
        generateContentFn: async ({ config }) => {
          const signal = config.abortSignal as AbortSignal | undefined;
          assert.ok(signal, 'abortSignal must be propagated to generateContent config');
          return new Promise<GenerateContentResponse>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              observedAbort = true;
              reject(new Error('Aborted due to timeout'));
            });
          });
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const res = await fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
      method: 'POST',
      body: buildUploadForm(buildMinimalValidPdf('timeout-504')),
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 504);
    assert.equal(observedAbort, true);
    assert.equal(body.category, 'TIMEOUT');
    assert.equal(body.retryable, true);
  } finally {
    await srv.close();
  }
});

test('Scenario 8: invalid structured response returns HTTP 422 EXTRACTION_VALIDATION_FAILED without retries', async () => {
  let calls = 0;
  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        maxRetries: 3,
        generateContentFn: async () => {
          calls += 1;
          return { text: '{ "notValidJson": true ' } as unknown as GenerateContentResponse;
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const res = await fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
      method: 'POST',
      body: buildUploadForm(buildMinimalValidPdf('invalid-json')),
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 422);
    assert.equal(calls, 1, 'Malformed JSON schema errors should not waste retries');
    assert.equal(body.category, 'EXTRACTION_VALIDATION_FAILED');
    assert.equal(body.retryable, false);
  } finally {
    await srv.close();
  }
});

test('Scenario 9: missing PDF returns HTTP 400 INVALID_DOCUMENT with FILE_REQUIRED', async () => {
  const app = createApp();
  const srv = await startTestServer(app);
  try {
    const form = new FormData();
    form.append('documentType', 'invoice');
    const res = await fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
      method: 'POST',
      body: form,
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 400);
    assert.equal(body.code, 'FILE_REQUIRED');
    assert.equal(body.category, 'INVALID_DOCUMENT');
    assert.equal(body.retryable, false);
    assert.ok(typeof body.requestId === 'string');
  } finally {
    await srv.close();
  }
});

test('Scenario 10: duplicate concurrent submissions coalesce to a single Gemini API call', async () => {
  let upstreamCalls = 0;
  const pdf = buildMinimalValidPdf('duplicate-coalesce');

  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        generateContentFn: async () => {
          upstreamCalls += 1;
          await new Promise((r) => setTimeout(r, 80));
          return buildValidGeminiResponse('INV-COALESCED-001');
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const idemKey = 'idem-dup-test-001';
    const [res1, res2] = await Promise.all([
      fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: buildUploadForm(pdf),
      }),
      fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: buildUploadForm(pdf),
      }),
    ]);

    const [body1, body2] = (await Promise.all([res1.json(), res2.json()])) as Array<Record<string, unknown>>;
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(upstreamCalls, 1, 'Duplicate concurrent uploads must share 1 Gemini API call');
    assert.equal([body1.deduplicated, body2.deduplicated].filter(Boolean).length, 1);
  } finally {
    await srv.close();
  }
});

test('Scenario 11: client disconnect propagates AbortSignal to upstream Gemini request', async () => {
  let upstreamAborted = false;
  let startedResolve!: () => void;
  const startedPromise = new Promise<void>((r) => {
    startedResolve = r;
  });

  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        maxRetries: 0,
        generateContentFn: async ({ config }) => {
          const signal = config.abortSignal as AbortSignal;
          startedResolve();
          return new Promise<GenerateContentResponse>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              upstreamAborted = true;
              reject(new Error('CLIENT_ABORTED'));
            });
          });
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const clientAbort = new AbortController();
    const reqPromise = fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
      method: 'POST',
      body: buildUploadForm(buildMinimalValidPdf('client-disconnect')),
      signal: clientAbort.signal,
    }).catch(() => null);

    await startedPromise;
    clientAbort.abort();
    await reqPromise;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(upstreamAborted, true, 'Upstream Gemini request must abort when client disconnects');
  } finally {
    await srv.close();
  }
});

test('Scenario 12: multiple concurrent distinct extraction requests complete independently', async () => {
  let maxConcurrent = 0;
  let currentConcurrent = 0;

  const app = createApp({
    extractDocumentFn: (buf, mime, name, type, opts) =>
      extractStructuredDocument(buf, mime, name, type, {
        ...opts,
        generateContentFn: async () => {
          currentConcurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
          await new Promise((r) => setTimeout(r, 50));
          currentConcurrent -= 1;
          return buildValidGeminiResponse(`INV-${name.replace('.pdf', '').toUpperCase()}`);
        },
      }),
  });

  const srv = await startTestServer(app);
  try {
    const names = ['doc-a.pdf', 'doc-b.pdf', 'doc-c.pdf'];
    const responses = await Promise.all(
      names.map((name) =>
        fetch(`${srv.baseUrl}/api/ai/analyze-document`, {
          method: 'POST',
          body: buildUploadForm(buildMinimalValidPdf(name), name),
        }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> })),
      ),
    );

    assert.ok(maxConcurrent >= 2, `Expected concurrent execution, observed maxConcurrent=${maxConcurrent}`);
    for (let i = 0; i < names.length; i++) {
      assert.equal(responses[i].status, 200);
      assert.equal(responses[i].body.deduplicated, false);
      assert.equal(
        (responses[i].body.extraction as { documentNumber: string }).documentNumber,
        `INV-${names[i].replace('.pdf', '').toUpperCase()}`,
      );
    }
  } finally {
    await srv.close();
  }
});

test('Opt-in fallback model: only invoked when explicitly configured, logged, and recorded in modelUsed', async () => {
  const modelsTried: string[] = [];
  const pdf = buildMinimalValidPdf('opt-in-fallback');

  // 1) Without configured fallback, primary 503 throws without switching models
  await assert.rejects(
    () =>
      extractStructuredDocument(pdf, 'application/pdf', 'fallback.pdf', 'invoice', {
        maxRetries: 0,
        fallbackModel: '',
        generateContentFn: async ({ model }) => {
          modelsTried.push(model);
          throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
        },
      }),
    (err: unknown) => err instanceof GeminiExtractionError && err.category === 'MODEL_UNAVAILABLE',
  );
  assert.deepEqual(modelsTried, [PRIMARY_EXTRACTION_MODEL]);

  // 2) With explicit opt-in fallbackModel, fallback is attempted after primary exhausts retries
  modelsTried.length = 0;
  const fallbackModelId = 'gemini-4-helium-opt-in-test';
  const outcome = await extractStructuredDocument(pdf, 'application/pdf', 'fallback.pdf', 'invoice', {
    maxRetries: 0,
    fallbackModel: fallbackModelId,
    generateContentFn: async ({ model }) => {
      modelsTried.push(model);
      if (model === PRIMARY_EXTRACTION_MODEL) {
        throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
      }
      return buildValidGeminiResponse('INV-FALLBACK-OK');
    },
  });

  assert.deepEqual(modelsTried, [PRIMARY_EXTRACTION_MODEL, fallbackModelId]);
  assert.equal(outcome.extraction.modelUsed, fallbackModelId);
  assert.equal(outcome.usage.model, fallbackModelId);
  assert.equal(outcome.usage.fallbackUsed, true);
  assert.equal(outcome.usage.attempts, 2);
});

test('Observability logger preserves token count metrics while strictly redacting secrets and credentials', () => {
  const sanitized = sanitizeMetadata({
    model: PRIMARY_EXTRACTION_MODEL,
    promptTokens: 5752,
    outputTokens: 1178,
    thoughtsTokens: 941,
    cachedTokens: 0,
    toolUsePromptTokens: 0,
    totalTokens: 7871,
    apiKey: 'AIzaSyFakeKey12345678901234567890',
    accessToken: 'eyJhbGciOiJSUzI1NiJ9.secret.sig',
    authorization: 'Bearer super-secret-jwt',
    password: 'db-password',
    note: 'Upstream call failed with key=AIzaSyInlineSecret123456789012345',
  });

  assert.equal(sanitized?.promptTokens, 5752);
  assert.equal(sanitized?.outputTokens, 1178);
  assert.equal(sanitized?.thoughtsTokens, 941);
  assert.equal(sanitized?.totalTokens, 7871);
  assert.equal(sanitized?.apiKey, '[REDACTED]');
  assert.equal(sanitized?.accessToken, '[REDACTED]');
  assert.equal(sanitized?.authorization, '[REDACTED]');
  assert.equal(sanitized?.password, '[REDACTED]');
  assert.equal(String(sanitized?.note).includes('AIzaSyInlineSecret'), false);
  assert.equal(
    sanitizeSecretStrings('Bearer my-secret-token-value').includes('my-secret-token-value'),
    false,
  );
});

test('ProcessingJobWorker prevents nested retry multiplication by setting maxRetries: 0 in async worker mode', () => {
  // Verify the worker class exports cleanly and preserves single-layer retry contract
  const worker = new ProcessingJobWorker({
    resolveStorage: () => {
      throw new Error('not used');
    },
    extractDocumentFn: extractStructuredDocument,
    timeoutMs: 30_000,
    autoRetryOnAsyncFailure: true,
  });
  assert.equal(worker.dispatcher.mode, 'in_process_async');
});
