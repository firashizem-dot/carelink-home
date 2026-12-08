# API gateway: official Envoy image + our routing configuration (same Envoy version as tested).
FROM envoyproxy/envoy:v1.32.3
COPY gateway/envoy.yaml /etc/envoy/envoy.yaml
EXPOSE 8080 9090
CMD ["envoy", "-c", "/etc/envoy/envoy.yaml", "--log-level", "warn"]
