import {
  claimProcessingJob,
  finalizeDocumentExtraction,
  getDocumentProcessingJob,
  markDocumentProcessingFailed,
  recordAiUsageLog,
} from '../db/repository.ts';
import { DocumentRecord, ProcessingJobRecord } from '../types/ap.ts';
import { extractStructuredDocument } from './geminiService.ts';
import { logEvent } from './logger.ts';
import { getStorageBackend, readImmutableDocument, StorageBackend } from './storageService.ts';

const DEFAULT_JOB_TIMEOUT_MS = Number(process.env.JOB_PROCESSING_TIMEOUT_MS || 60_000);
const DEFAULT_RETRY_BASE_DELAY_MS = 1_500;

export interface JobDispatchPayload {
  organizationId: number;
  jobId: number;
  documentId: number;
  actorUid: string;
  actorEmail: string;
  isDuplicateHash?: boolean;
  delayMs?: number;
}

export interface JobDispatcher {
  readonly mode: 'in_process_async' | 'cloud_tasks_http';
  dispatch(payload: JobDispatchPayload, runner: (payload: JobDispatchPayload) => Promise<void>): Promise<void>;
  drain(): Promise<void>;
}

/**
 * In-process asynchronous job dispatcher used in single-instance & local development
 * deployments. Tracks active promises so shutdown and tests can drain cleanly.
 */
export class InProcessJobDispatcher implements JobDispatcher {
  readonly mode = 'in_process_async' as const;
  private readonly pending = new Set<Promise<void>>();

  async dispatch(
    payload: JobDispatchPayload,
    runner: (payload: JobDispatchPayload) => Promise<void>,
  ): Promise<void> {
    const task = (async () => {
      if (payload.delayMs && payload.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, payload.delayMs));
      }
      await runner(payload);
    })()
      .catch((err) => {
        logEvent('error', 'background_worker_unhandled_error', {
          organizationId: payload.organizationId,
          actorUid: payload.actorUid,
          message: err instanceof Error ? err.message : 'Background job execution failed',
          metadata: { jobId: payload.jobId, documentId: payload.documentId },
        });
      })
      .finally(() => {
        this.pending.delete(task);
      });

    this.pending.add(task);
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled(Array.from(this.pending));
    }
  }
}

/**
 * External Cloud Tasks / Pub/Sub HTTP push dispatcher.
 * Active only when CLOUD_TASKS_QUEUE_PATH, CLOUD_TASKS_HANDLER_URL, and WORKER_SHARED_SECRET
 * are configured with GCP IAM permissions; never pretends to dispatch if unconfigured.
 */
export class CloudTasksHttpJobDispatcher implements JobDispatcher {
  readonly mode = 'cloud_tasks_http' as const;
  readonly queuePath: string;
  readonly handlerUrl: string;
  private readonly sharedSecret: string;

  constructor(config: { queuePath: string; handlerUrl: string; sharedSecret: string }) {
    this.queuePath = config.queuePath;
    this.handlerUrl = config.handlerUrl;
    this.sharedSecret = config.sharedSecret;
  }

  async dispatch(
    payload: JobDispatchPayload,
    _runner: (payload: JobDispatchPayload) => Promise<void>,
  ): Promise<void> {
    const targetUrl = `${this.handlerUrl.replace(/\/+$/, '')}/api/internal/jobs/${payload.jobId}/execute`;
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Worker-Secret': this.sharedSecret,
        'X-CloudTasks-QueueName': this.queuePath,
      },
      body: JSON.stringify({
        organizationId: payload.organizationId,
        actorUid: payload.actorUid,
        actorEmail: payload.actorEmail,
        isDuplicateHash: Boolean(payload.isDuplicateHash),
      }),
    });
    if (!response.ok) {
      throw new Error(`Cloud Tasks push dispatch failed with HTTP ${response.status}`);
    }
  }

  async drain(): Promise<void> {
    // External queue manages task lifecycle out-of-process.
  }
}

export interface JobExecutionResult {
  executed: boolean;
  skipReason?:
    | 'JOB_NOT_FOUND'
    | 'DOCUMENT_NOT_FOUND'
    | 'JOB_ALREADY_RUNNING'
    | 'JOB_ALREADY_COMPLETED'
    | 'JOB_DEAD_LETTERED'
    | 'JOB_MAX_ATTEMPTS_REACHED';
  document?: DocumentRecord;
  job: ProcessingJobRecord | null;
  deadLettered?: boolean;
  error?: string;
}

export interface ProcessingJobWorkerOptions {
  resolveStorage: () => StorageBackend;
  extractDocumentFn: typeof extractStructuredDocument;
  dispatcher?: JobDispatcher;
  timeoutMs?: number;
  retryBaseDelayMs?: number;
  autoRetryOnAsyncFailure?: boolean;
}

/**
 * Decoupled asynchronous document processing worker enforcing:
 * - Atomic PostgreSQL job claiming (prevents concurrent duplicate runs)
 * - Per-job execution timeout guard
 * - Immutable archived source-document SHA-256 verification before extraction
 * - Safe exponential-backoff retries without duplicating documents/invoices
 * - Explicit dead-letter transition after maxAttempts exhaustion
 */
export class ProcessingJobWorker {
  private readonly resolveStorage: () => StorageBackend;
  private readonly extractDocumentFn: typeof extractStructuredDocument;
  readonly dispatcher: JobDispatcher;
  private readonly timeoutMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly autoRetryOnAsyncFailure: boolean;

  constructor(options: ProcessingJobWorkerOptions) {
    this.resolveStorage = options.resolveStorage;
    this.extractDocumentFn = options.extractDocumentFn;
    this.dispatcher = options.dispatcher ?? new InProcessJobDispatcher();
    this.timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS);
    this.retryBaseDelayMs = Math.max(10, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
    this.autoRetryOnAsyncFailure = options.autoRetryOnAsyncFailure ?? true;
  }

  async enqueueAsync(payload: JobDispatchPayload): Promise<void> {
    logEvent('info', 'background_job_enqueued', {
      organizationId: payload.organizationId,
      actorUid: payload.actorUid,
      metadata: {
        jobId: payload.jobId,
        documentId: payload.documentId,
        dispatcherMode: this.dispatcher.mode,
      },
    });
    await this.dispatcher.dispatch(payload, async (p) => {
      await this.executeJob({
        organizationId: p.organizationId,
        jobId: p.jobId,
        actorUid: p.actorUid,
        actorEmail: p.actorEmail,
        isDuplicateHash: p.isDuplicateHash,
        scheduleAutoRetry: this.autoRetryOnAsyncFailure,
      });
    });
  }

  async drain(): Promise<void> {
    await this.dispatcher.drain();
  }

  async executeJob(params: {
    organizationId: number;
    jobId: number;
    actorUid: string;
    actorEmail: string;
    isDuplicateHash?: boolean;
    scheduleAutoRetry?: boolean;
  }): Promise<JobExecutionResult> {
    const claim = await claimProcessingJob({
      organizationId: params.organizationId,
      jobId: params.jobId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      allowRetryFromFailed: true,
    });

    if (!claim.claimed) {
      return {
        executed: false,
        skipReason: claim.reason,
        job: claim.job,
      };
    }

    const { document: docInfo, job } = claim;
    const startedAt = Date.now();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    try {
      const storage = this.resolveStorage();
      const bytes = await readImmutableDocument(docInfo.storagePath, {
        organizationId: params.organizationId,
        expectedSha256: docInfo.sha256Hash,
        backend: storage,
      });

      const outcome = await Promise.race([
        this.extractDocumentFn(
          bytes,
          docInfo.mimeType,
          docInfo.originalFilename,
          docInfo.documentType,
          { isDuplicateHash: Boolean(params.isDuplicateHash), timeoutMs: this.timeoutMs },
        ),
        new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(
              new Error(
                `JOB_PROCESSING_TIMEOUT: Document job ${job.id} exceeded ${this.timeoutMs}ms limit.`,
              ),
            );
          }, this.timeoutMs);
        }),
      ]);
      if (timeoutHandle) clearTimeout(timeoutHandle);

      await recordAiUsageLog({
        organizationId: params.organizationId,
        documentId: docInfo.documentId,
        operation: 'extract_document',
        usage: outcome.usage,
        status: 'success',
      });

      const savedDoc = await finalizeDocumentExtraction({
        organizationId: params.organizationId,
        documentId: docInfo.documentId,
        documentType: docInfo.documentType,
        status: outcome.recommendedStatus,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        extraction: outcome.extraction,
      });

      const completedJob = await getDocumentProcessingJob(params.organizationId, docInfo.documentId);
      return {
        executed: true,
        document: savedDoc,
        job: completedJob,
        deadLettered: false,
      };
    } catch (error: unknown) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      const errMsg = error instanceof Error ? error.message : 'Document processing failed.';

      await recordAiUsageLog({
        organizationId: params.organizationId,
        documentId: docInfo.documentId,
        operation: 'extract_document',
        usage: {
          model: 'gemini-4-hydrogen',
          promptTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          latencyMs: Date.now() - startedAt,
          attempts: 1,
        },
        status: 'error',
        errorCode: errMsg.slice(0, 80),
      }).catch(() => {});

      const failure = await markDocumentProcessingFailed({
        organizationId: params.organizationId,
        documentId: docInfo.documentId,
        errorMessage: errMsg,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
      });

      const updatedJob = await getDocumentProcessingJob(params.organizationId, docInfo.documentId);

      // Safe exponential-backoff retry in asynchronous background mode while attempts remain
      if (params.scheduleAutoRetry && !failure.deadLettered && updatedJob) {
        const delayMs = this.retryBaseDelayMs * Math.pow(2, Math.max(0, failure.attemptCount - 1));
        await this.enqueueAsync({
          organizationId: params.organizationId,
          jobId: Number(updatedJob.id),
          documentId: docInfo.documentId,
          actorUid: params.actorUid,
          actorEmail: params.actorEmail,
          isDuplicateHash: params.isDuplicateHash,
          delayMs,
        });
      }

      return {
        executed: true,
        job: updatedJob,
        deadLettered: failure.deadLettered,
        error: errMsg,
      };
    }
  }
}

export function createConfiguredJobDispatcher(): JobDispatcher {
  const queuePath = (process.env.CLOUD_TASKS_QUEUE_PATH ?? '').trim();
  const handlerUrl = (process.env.CLOUD_TASKS_HANDLER_URL ?? '').trim();
  const sharedSecret = (process.env.WORKER_SHARED_SECRET ?? '').trim();

  if (queuePath && handlerUrl && sharedSecret) {
    return new CloudTasksHttpJobDispatcher({ queuePath, handlerUrl, sharedSecret });
  }

  return new InProcessJobDispatcher();
}

export function getDefaultStorageResolver() {
  return getStorageBackend;
}
