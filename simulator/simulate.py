#!/usr/bin/env python3
"""HomeWard device simulator: one process = one patient's home kit.

The CDC allows a virtual IoT sensor to be a simple script. This one speaks gRPC to
the telemetry hub through the gateway (native gRPC port 9090), using the shared
.proto contract loaded at runtime (no generated files). It runs in simulated time
(--time-scale simulated seconds per real second) so multi-day trends show up in minutes.

Examples:
  python simulate.py --patient <uuid> --kit HEART_FAILURE --scenario hf-decompensation
  python simulate.py --patient <uuid> --kit DIABETES --scenario hypoglycemia --mode stream --duration 60
"""
import argparse
import os
import random
import sys
import time

import grpc

PROTO_DIR = os.environ.get("PROTO_DIR", os.path.join(os.path.dirname(__file__), "..", "contracts", "proto"))
sys.path.append(os.path.abspath(PROTO_DIR))
pb, rpc = grpc.protos_and_services("telemetry.proto")  # compiled in memory from the contract

KITS = {
    "HEART_FAILURE": ["BODY_WEIGHT", "HEART_RATE", "SYSTOLIC_BP", "DIASTOLIC_BP"],
    "COPD": ["SPO2", "HEART_RATE", "RESPIRATORY_RATE"],
    "DIABETES": ["GLUCOSE"],
}
BASELINE = {"BODY_WEIGHT": (78, 0.1), "HEART_RATE": (72, 3), "SYSTOLIC_BP": (125, 4), "DIASTOLIC_BP": (78, 3),
            "SPO2": (93, 0.8), "RESPIRATORY_RATE": (17, 1), "GLUCOSE": (140, 12)}
UNITS = {"BODY_WEIGHT": "kg", "HEART_RATE": "/min", "SYSTOLIC_BP": "mm[Hg]", "DIASTOLIC_BP": "mm[Hg]",
         "SPO2": "%", "RESPIRATORY_RATE": "/min", "GLUCOSE": "mg/dL"}
ONSET_H = 3  # simulated hours of stable readings before a scenario starts drifting


def value(metric, scenario, hours, rnd):
    """Value of one metric after `hours` of simulated time for a scenario."""
    base, noise = BASELINE[metric]
    v = rnd.gauss(base, noise)
    drift_h = max(0.0, hours - ONSET_H)
    if scenario == "hf-decompensation":
        v += {"BODY_WEIGHT": 1.5 / 24, "HEART_RATE": 6.0 / 24}.get(metric, 0) * drift_h    # +1.5 kg/day
    elif scenario == "copd-desaturation" and metric == "SPO2":
        v = max(83.0, v - 4.0 / 24 * drift_h)                                                 # -4 %/day
    elif scenario == "copd-desaturation" and metric == "RESPIRATORY_RATE":
        v += 5.0 / 24 * drift_h
    elif scenario == "hypoglycemia" and metric == "GLUCOSE":
        v = max(45.0, v - 15.0 * drift_h)                                                     # -15 mg/dL per hour
    return round(v, 1)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--target", default=os.environ.get("HUB_TARGET", "localhost:9090"))
    ap.add_argument("--patient", required=True)
    ap.add_argument("--kit", required=True, choices=KITS)
    ap.add_argument("--scenario", default="stable",
                    choices=["stable", "hf-decompensation", "copd-desaturation", "hypoglycemia", "offline"])
    ap.add_argument("--mode", default="bidi", choices=["bidi", "stream"], help="bidi = DeviceSession, stream = StreamReadings")
    ap.add_argument("--interval", type=float, default=2.0, help="real seconds between two reading sets")
    ap.add_argument("--time-scale", type=float, default=float(os.environ.get("TIME_SCALE", 2880)))
    ap.add_argument("--duration", type=float, default=0, help="real seconds to run (0 = until Ctrl+C)")
    ap.add_argument("--seed", type=int, default=42)
    a = ap.parse_args()

    rnd = random.Random(a.seed)
    state = {"interval": a.interval, "stop": False}
    started = time.time()
    sim_start_ms = int(started * 1000)
    devices = {m: f"{a.kit[:4]}-{m}-{a.patient[:8]}" for m in KITS[a.kit]}

    def readings():
        """Yields Reading messages forever (or until --duration), in simulated time."""
        tick = 0
        while not state["stop"]:
            elapsed_real = time.time() - started
            if a.duration and elapsed_real >= a.duration:
                return
            sim_seconds = elapsed_real * a.time_scale
            hours = sim_seconds / 3600
            if not (a.scenario == "offline" and elapsed_real > 20):  # the offline kit goes silent after 20 s
                values = {m: value(m, a.scenario, hours, rnd) for m in devices}
                for metric, v in values.items():
                    yield pb.Reading(device_id=devices[metric], patient_id=a.patient, metric=metric, value=v,
                                     unit=UNITS[metric], measured_at_ms=sim_start_ms + int(sim_seconds * 1000))
                if tick % 3 == 0:
                    print(f"[sim +{hours:5.1f} h] " + "  ".join(f"{m}={v}" for m, v in values.items()), flush=True)
            tick += 1
            time.sleep(state["interval"])

    channel = grpc.insecure_channel(a.target)
    stub = rpc.TelemetryHubStub(channel)
    print(f"{a.kit} kit for patient {a.patient} -> {a.target} ({a.mode}, scenario {a.scenario}, x{a.time_scale:.0f} time)")
    try:
        if a.mode == "stream":  # client streaming: upload, then one summary at the end
            summary = stub.StreamReadings(readings())
            print(f"summary: accepted={summary.accepted} rejected={summary.rejected} alerts={summary.alerts_raised}")
            return
        def session():  # bidirectional streaming: hello first, then readings
            yield pb.DeviceMessage(hello=pb.DeviceHello(patient_id=a.patient, kit=a.kit, device_ids=list(devices.values())))
            for r in readings():
                yield pb.DeviceMessage(reading=r)
        for cmd in stub.DeviceSession(session()):
            if cmd.HasField("set_sampling"):
                state["interval"] = max(0.5, float(cmd.set_sampling.sampling_seconds))
                print(f"<- hub: sampling every {state['interval']:.1f} s ({cmd.set_sampling.reason})", flush=True)
            elif cmd.HasField("notice"):
                print(f"<- hub: {cmd.notice.text}", flush=True)
    except KeyboardInterrupt:
        state["stop"] = True
    except grpc.RpcError as e:
        print(f"gRPC error: {e.code().name} {e.details()}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
