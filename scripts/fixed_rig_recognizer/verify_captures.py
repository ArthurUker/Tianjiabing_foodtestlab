"""Verify fixed_rig_pipeline on real 12-card captures (unoccluded + occluded)."""
from __future__ import annotations

import json
from pathlib import Path
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from fixed_rig_pipeline import FixedRigRecognizer

CAPTURES = {
    "unoccluded_143509": Path("/Users/renkang/WorkBuddy/2026-12-04-11-24-06/camera-detect-service/captures/frame-20261204-143509-497.jpg"),
    "occluded_151716": Path("/Users/renkang/WorkBuddy/2026-12-04-11-24-06/camera-detect-service/captures/frame-20261204-151716-639.jpg"),
}
OUT_CACHE = Path("/Users/renkang/VS Code/Tianjiabing_foodtestlab/.cache/fixed-rig-20261204")
OUT_ARTIFACT = Path("/Users/renkang/.gemini/antigravity/brain/03299c73-a362-48cd-9b76-0baa48cf5092/fixed_rig_occluded_12cards_result.jpg")


def _draw_overlay(bgr: np.ndarray, report: dict, spec: dict, out_path: Path) -> None:
    vis = bgr.copy()
    slots_cfg = {s["slot_id"]: s for s in spec["prototype_bench_calibration_1080p"]["slots"]}
    for s in report["slots"]:
        cfg = slots_cfg[s["slot_id"]]
        x0, x1 = cfg["x_range"]
        y0, y1 = cfg["y_range"]
        ok = s["slot_status"] in ("measured", "partial_measurement")
        color = (0, 200, 90) if s["slot_status"] == "measured" else (0, 165, 255) if ok else (0, 60, 230)
        cv2.rectangle(vis, (x0 + 2, y0 + 2), (x1 - 2, y1 - 2), color, 2)

    # Use PIL for crisp Chinese labels
    pil_im = Image.fromarray(cv2.cvtColor(vis, cv2.COLOR_BGR2RGB))
    draw = ImageDraw.Draw(pil_im)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/PingFang.ttc", 18)
    except Exception:
        font = ImageFont.load_default()

    for s in report["slots"]:
        cfg = slots_cfg[s["slot_id"]]
        x0, x1 = cfg["x_range"]
        y0, y1 = cfg["y_range"]
        chs = s.get("channels") or []
        if chs:
            verdicts = "/".join("阴" if c.get("image_result") == "negative" else "阳" if c.get("image_result") == "positive" else "重拍" for c in chs)
            label = f"{s['slot_id']} {s.get('project_name','')} [{verdicts}]"
        else:
            label = f"{s['slot_id']} {s['slot_status']}"
        ty = y0 + 6 if cfg["row"] == "back" else y1 - 26
        draw.rectangle([x0 + 4, ty - 2, min(x1 - 4, x0 + 4 + len(label) * 14), ty + 22], fill=(15, 23, 42))
        draw.text((x0 + 6, ty), label, fill=(248, 250, 252), font=font)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    pil_im.save(out_path, quality=92)


def main() -> None:
    OUT_CACHE.mkdir(parents=True, exist_ok=True)
    rec = FixedRigRecognizer()
    summary = {}
    for key, path in CAPTURES.items():
        bgr = cv2.imread(str(path))
        rep = rec.inspect_frame(bgr, elapsed_seconds=360.0)
        summary[key] = rep
        if key == "occluded_151716":
            _draw_overlay(rec.undistort(bgr), rep, rec.spec, OUT_ARTIFACT)
        print(f"=== {key} ({rep['elapsed_ms']} ms) ===")
        for s in rep["slots"]:
            ocr = s.get("ocr") or {}
            chs = [(c["id"][:4], c.get("image_result"), c.get("c"), c.get("t")) for c in s.get("channels") or []]
            print(f"  {s['slot_id']} | {s['slot_status']:19s} | proj={str(s.get('project_id')):17s} ({ocr.get('match_mode','-')}) | win={s.get('window_widths_px')} | {chs}")

    (OUT_CACHE / "verification_summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("Saved summary to", OUT_CACHE / "verification_summary.json")
    print("Saved overlay to", OUT_ARTIFACT)


if __name__ == "__main__":
    main()
