# Build context = repository root (docker-compose sets it), so the shared contracts can be copied in.
FROM node:22-alpine
WORKDIR /app
COPY services/legacy-bridge/package.json services/legacy-bridge/package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /data && chown node:node /data
COPY services/legacy-bridge/server.js ./
COPY contracts/wsdl/legacy-bridge.wsdl /contracts/
ENV NODE_ENV=production NODE_NO_WARNINGS=1 PORT=8081 DB_PATH=/data/legacy-bridge.db WSDL_PATH=/contracts/legacy-bridge.wsdl
USER node
VOLUME /data
EXPOSE 8081
CMD ["node", "server.js"]
