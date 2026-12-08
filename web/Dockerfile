# Single web client: static files served by Nginx, reached only through the gateway (same origin as the APIs).
FROM nginx:1.27-alpine
COPY web/index.html web/app.js web/auth.js web/grpc-web.js web/styles.css /usr/share/nginx/html/
COPY web/vendor/ /usr/share/nginx/html/vendor/
# The browser encodes gRPC-Web messages with the same contract the services use.
COPY contracts/proto/telemetry.proto /usr/share/nginx/html/proto/telemetry.proto
EXPOSE 80
