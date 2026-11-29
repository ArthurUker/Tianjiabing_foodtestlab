"""Resident D1 recognizer worker speaking the stdin/stdout JSON line protocol.

Launched by backend/lib/colloidalRecognizer.js via COLLOIDAL_RECOGNIZER_HOME.
Single-process, single-threaded BLAS/ORT defaults keep peak RSS bounded inside
the service cgroup.
"""
import json
import os
from pathlib import Path
import sys

for _var, _val in (
    ("OMP_NUM_THREADS", "1"),
    ("OPENBLAS_NUM_THREADS", "1"),
    ("MKL_NUM_THREADS", "1"),
    ("VECLIB_MAXIMUM_THREADS", "1"),
    ("NUMEXPR_NUM_THREADS", "1"),
    ("ORT_LOGGING_LEVEL", "3"),
):
    os.environ.setdefault(_var, _val)

HOME = os.environ.get("COLLOIDAL_RECOGNIZER_HOME", "/mnt/datadisk0/foodsentinel/recognizer")
BUNDLE = os.environ.get("COLLOIDAL_D1_BUNDLE_DIR") or os.path.join(HOME, "bundle")

for _candidate in (
    os.path.join(HOME, "site-packages"),
    os.path.join(HOME, "core"),
    str(Path(__file__).resolve().parent),
    os.path.join(BUNDLE, "code"),
):
    if os.path.isdir(_candidate) and _candidate not in sys.path:
        sys.path.insert(0, _candidate)

from d1_server_adapter import D1ServerAdapter  # noqa: E402


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")
    sys.stdout.flush()


def main():
    adapter = D1ServerAdapter(BUNDLE)
    emit({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            job = json.loads(line)
        except Exception:
            continue
        try:
            if job.get("op") == "ping":
                emit(
                    {
                        "id": job.get("id"),
                        "pong": True,
                        "bundle_id": adapter.bundle_id,
                        "core_patch": adapter.core_patch,
                    }
                )
                continue
            result = adapter.recognize_path(
                job["path"],
                job["projectId"],
                mode=job.get("mode") or "auto",
                elapsed_seconds=job.get("elapsedSeconds"),
            )
            emit({"id": job.get("id"), "result": result})
        except Exception as exc:
            emit({"id": job.get("id"), "error": f"{type(exc).__name__}: {exc}"[:300]})


if __name__ == "__main__":
    main()
