import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { createApp } from './src/server/createApp.ts';
import { logEvent } from './src/server/logger.ts';

const PORT = Number(process.env.PORT || 3000);

async function startServer() {
  const app = createApp();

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

  app.listen(PORT, '0.0.0.0', () => {
    logEvent('info', 'server_started', {
      message: `DistributorAP AI server listening on http://0.0.0.0:${PORT}`,
      metadata: {
        port: PORT,
        nodeEnv: process.env.NODE_ENV ?? 'development',
        gcsBucketConfigured: Boolean(process.env.GCS_BUCKET_NAME),
      },
    });
  });
}

startServer().catch((err) => {
  logEvent('alert', 'server_startup_failed', {
    message: err instanceof Error ? err.message : 'Fatal server startup error',
  });
  process.exit(1);
});
