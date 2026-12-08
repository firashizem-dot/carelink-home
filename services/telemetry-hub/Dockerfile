# Build context = repository root (docker-compose sets it), so the shared contracts can be copied in.
FROM node:22-alpine
WORKDIR /app
COPY services/telemetry-hub/package.json services/telemetry-hub/package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /data && chown node:node /data
COPY services/telemetry-hub/server.js ./
COPY contracts/proto/telemetry.proto /contracts/
ENV NODE_ENV=production NODE_NO_WARNINGS=1 PORT=50051 DB_PATH=/data/telemetry-hub.db PROTO_PATH=/contracts/telemetry.proto HEALTH_PORT=8085
USER node
VOLUME /data
EXPOSE 50051 8085
CMD ["node", "server.js"]
