"""plate-reader: reads license plates from a photo with fast-alpr (local, CPU).

POST /read   body = raw image bytes (jpeg/png)
             -> {"plates": [{"text": "TJW6H14", "min_conf": 0.98, "det_conf": 0.91}]}
GET  /health -> {"ok": true}

Only stdlib HTTP on purpose: one endpoint, called by the bot on the same
docker network, a few dozen times a day.
"""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock

import cv2
import numpy as np
from fast_alpr import ALPR

# yolo-v9-t-384 + cct-xs-v2, threshold 0.25: best config in the 09/12/2026 bench
# (0.4, the default, missed a plate that 0.25 found)
alpr = ALPR(
    detector_model=os.getenv("DETECTOR_MODEL", "yolo-v9-t-384-license-plate-end2end"),
    ocr_model=os.getenv("OCR_MODEL", "cct-xs-v2-global-model"),
    detector_conf_thresh=float(os.getenv("DETECTOR_CONF", "0.25")),
    detector_providers=["CPUExecutionProvider"],
    ocr_device="cpu",
)
# onnxruntime sessions are not guaranteed thread-safe: one prediction at a time
predict_lock = Lock()

MAX_BYTES = 20 * 1024 * 1024


def read_plates(image_bytes: bytes) -> list[dict]:
    img = cv2.imdecode(np.frombuffer(image_bytes, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("not an image")
    with predict_lock:
        results = alpr.predict(img)
    plates = []
    for r in results:
        if r.ocr is None or not r.ocr.text:
            continue
        conf = r.ocr.confidence if isinstance(r.ocr.confidence, list) else [r.ocr.confidence]
        plates.append({
            "text": r.ocr.text.replace("_", "").upper(),
            "min_conf": round(min(conf), 3) if conf else 0,
            "det_conf": round(r.detection.confidence, 3),
        })
    # most confident first
    plates.sort(key=lambda p: p["min_conf"], reverse=True)
    return plates


class Handler(BaseHTTPRequestHandler):
    def _json(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path == "/health":
            self._json(200, {"ok": True})
        else:
            self._json(404, {"message": "not found"})

    def do_POST(self) -> None:
        if self.path != "/read":
            self._json(404, {"message": "not found"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BYTES:
            self._json(400, {"message": "empty or too large body"})
            return
        try:
            self._json(200, {"plates": read_plates(self.rfile.read(length))})
        except ValueError as e:
            self._json(400, {"message": str(e)})
        except Exception as e:  # noqa: BLE001 - the bot logs it and falls back to OpenAI
            self._json(500, {"message": f"{type(e).__name__}: {e}"})

    def log_message(self, fmt: str, *args) -> None:
        print(f"[plate-reader] {self.address_string()} {fmt % args}", flush=True)


if __name__ == "__main__":
    port = int(os.getenv("PORT", "8000"))
    print(f"[plate-reader] listening on :{port}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
