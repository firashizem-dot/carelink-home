# Build context = repository root (docker-compose sets it), so the shared contracts can be copied in.
FROM node:22-alpine
WORKDIR /app
COPY services/care-orchestrator/package.json services/care-orchestrator/package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /data && chown node:node /data
COPY services/care-orchestrator/server.js services/care-orchestrator/clients.js services/care-orchestrator/workflows.js ./
COPY contracts/wsdl/legacy-bridge.wsdl contracts/proto/telemetry.proto contracts/openapi/care-orchestrator.yaml /contracts/
ENV NODE_ENV=production NODE_NO_WARNINGS=1 PORT=8084 DB_PATH=/data/care-orchestrator.db WSDL_PATH=/contracts/legacy-bridge.wsdl PROTO_PATH=/contracts/telemetry.proto OPENAPI_PATH=/contracts/care-orchestrator.yaml
USER node
VOLUME /data
EXPOSE 8084
CMD ["node", "server.js"]
