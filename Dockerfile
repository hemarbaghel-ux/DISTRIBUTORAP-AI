# DistributorAP AI — Staging/Production Container Image (Preparation Only)
# Do NOT embed secret values via ENV or ARG. Inject runtime secrets via Secret Manager on Cloud Run.

FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install full dependencies to compile the Vite production bundle and keep tsx available.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts index.html firebase-applet-config.json ./
COPY src/ ./src/
COPY server.ts ./

# Build client assets into /app/dist
RUN npm run build

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=8080

WORKDIR /app

# Install runtime dependencies plus tsx for running server.ts cleanly under ESM
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install --no-save tsx@4.21.0 && npm cache clean --force

# Copy built frontend and backend TypeScript entrypoint (no tests, .env, docs, or local workspace)
COPY --from=builder /app/dist ./dist
COPY server.ts firebase-applet-config.json ./
COPY src/ ./src/

# Drop privileges to built-in unprivileged user
RUN chown -R node:node /app
USER node

EXPOSE 8080

# Server initializes getStorageBackend() fail-closed before binding PORT; Cloud Run probes /api/health & /api/health/ready
CMD ["npx", "--no-install", "tsx", "server.ts"]
