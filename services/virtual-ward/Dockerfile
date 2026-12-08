# Build context = repository root (docker-compose sets it), so the shared contracts can be copied in.
FROM node:22-alpine
WORKDIR /app
COPY services/virtual-ward/package.json services/virtual-ward/package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /data && chown node:node /data
COPY services/virtual-ward/server.js ./
COPY contracts/graphql/virtual-ward.graphqls /contracts/
ENV NODE_ENV=production NODE_NO_WARNINGS=1 PORT=8083 DB_PATH=/data/virtual-ward.db SDL_PATH=/contracts/virtual-ward.graphqls
USER node
VOLUME /data
EXPOSE 8083
CMD ["node", "server.js"]
