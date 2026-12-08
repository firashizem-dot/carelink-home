# Build context = repository root (docker-compose sets it), so the shared contracts can be copied in.
FROM node:22-alpine
WORKDIR /app
COPY services/homecare-portal/package.json services/homecare-portal/package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /data && chown node:node /data
COPY services/homecare-portal/server.js ./
COPY contracts/openapi/homecare-portal.yaml /contracts/
ENV NODE_ENV=production NODE_NO_WARNINGS=1 PORT=8082 DB_PATH=/data/homecare-portal.db OPENAPI_PATH=/contracts/homecare-portal.yaml
USER node
VOLUME /data
EXPOSE 8082
CMD ["node", "server.js"]
