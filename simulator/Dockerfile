# Device simulator ("a virtual IoT sensor is just a simple script"). It sits on the edge network,
# so it can only reach the telemetry hub through the gateway's native gRPC port.
FROM python:3.12-slim
WORKDIR /app
COPY simulator/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY simulator/simulate.py .
COPY contracts/proto/telemetry.proto /app/proto/
ENV PROTO_DIR=/app/proto HUB_TARGET=gateway:9090 PYTHONUNBUFFERED=1
ENTRYPOINT ["python", "simulate.py"]
