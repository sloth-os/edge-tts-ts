# --- Build stage ------------------------------------------------------------
FROM node:24-slim AS build
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# --- Runtime stage ----------------------------------------------------------
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=build /app/dist/ ./dist/

# Default output directory; mount a volume here to persist jobs.
ENV EDGE_TTS_API_HOST=0.0.0.0 \
    EDGE_TTS_API_PORT=8000 \
    EDGE_TTS_API_OUTPUT_DIR=/data/output
RUN mkdir -p /data/output
VOLUME ["/data/output"]

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.EDGE_TTS_API_PORT||8000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/cli.js"]
