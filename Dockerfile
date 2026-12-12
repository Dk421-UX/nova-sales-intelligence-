# VIYAAN AI + VIYAAN CONNECT — Production Multi-Stage Dockerfile
# Runs as unprivileged node user. Zero secrets baked into image.

FROM node:20-alpine AS builder
WORKDIR /app

# Native build deps for better-sqlite3 fallback (optional in PostgreSQL mode)
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
COPY server ./server
COPY public ./public

RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001

RUN addgroup -S viyaan && adduser -S viyaan -G viyaan

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
COPY --from=builder /app/scripts ./scripts

RUN mkdir -p /app/private_object_storage /app/uploads && chown -R viyaan:viyaan /app

USER viyaan
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/api/health || exit 1

CMD ["npx", "tsx", "server/index.ts"]
