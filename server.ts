import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { closeDatabasePool } from './src/db/index.ts';
import { createApp } from './src/server/createApp.ts';
import { logEvent } from './src/server/logger.ts';
import { assertProductionRuntimeConfiguration } from './src/server/runtimeConfigValidation.ts';

const PORT = Number(process.env.PORT || 3000);

async function startServer() {
  // Fail closed on startup if storage, Firebase project ID, Cloud SQL auth, or project consistency is unsafe.
  const storage = assertProductionRuntimeConfiguration();
  const app = createApp({ storageBackend: storage });

  // Frontend serving (Vite dev middleware in dev, dist static in production)
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    logEvent('info', 'server_started', {
      message: `DistributorAP AI server listening on http://0.0.0.0:${PORT}`,
      metadata: {
        port: PORT,
        nodeEnv: process.env.NODE_ENV ?? 'development',
        storageProvider: storage.provider,
        gcsBucketConfigured: Boolean(process.env.GCS_BUCKET_NAME),
      },
    });
  });

  // Coordinate Node HTTP timeouts above the 75s Gemini extraction deadline to avoid premature socket resets.
  server.requestTimeout = 120_000;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 61_000;

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logEvent('info', 'server_shutdown_initiated', {
      message: `Received ${signal}; draining HTTP connections and closing PostgreSQL pool.`,
    });

    const forceTimer = setTimeout(() => {
      logEvent('warn', 'server_shutdown_forced', {
        message: 'Graceful shutdown exceeded 10s timeout; forcing process exit.',
      });
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close(async () => {
      await closeDatabasePool().catch(() => {});
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  logEvent('alert', 'server_startup_failed', {
    message: err instanceof Error ? err.message : 'Fatal server startup error',
  });
  process.exit(1);
});
