"""Fixed-rig 12-slot colloidal gold recognition pipeline (parallel to D1 v2).

Designed for fixed camera stations where sample wells or outer card edges may be
occluded by mechanical slot guides. Does NOT require full-card corners or sample wells.
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any
import cv2
import numpy as np

from ocr_identity import LocalProjectOCR

DEFAULT_BUNDLE = Path("/Users/renkang/VS Code/Tianjiabing_foodtestlab/.cache/colloidal-closure-20261129-v2/candidate")
DEFAULT_MODEL_SPEC = Path(__file__).resolve().parent / "device_model.json"


def _pad_slot(rgb: np.ndarray, pad: int = 64) -> np.ndarray:
    out = np.full((rgb.shape[0] + 2 * pad, rgb.shape[1] + 2 * pad, 3), 45, dtype=np.uint8)
    out[pad : pad + rgb.shape[0], pad : pad + rgb.shape[1]] = rgb
    return out


def _repair_triplex_windows(coarse: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """If 3 triplex windows are horizontally aligned but one is truncated vertically,
    extend its y-span to match the healthy sibling windows before refiner."""
    if len(coarse) != 3:
        return coarse
    boxes = []
    for item in coarse:
        pts = np.asarray(item["polygon"], dtype=float)
        x0, y0 = pts[:, 0].min(), pts[:, 1].min()
        x1, y1 = pts[:, 0].max(), pts[:, 1].max()
        boxes.append([x0, y0, x1, y1])
    heights = [b[3] - b[1] for b in boxes]
    max_h = max(heights)
    healthy = [b for b, h in zip(boxes, heights) if h >= 0.85 * max_h]
    if not healthy or all(h >= 0.78 * max_h for h in heights):
        return coarse
    ref_y0 = float(np.median([b[1] for b in healthy]))
    ref_y1 = float(np.median([b[3] for b in healthy]))
    repaired = []
    for item, b, h in zip(coarse, boxes, heights):
        if h < 0.78 * max_h:
            poly = [[b[0], ref_y0], [b[2], ref_y0], [b[2], ref_y1], [b[0], ref_y1]]
            repaired.append({**item, "polygon": poly, "repaired_from_truncation": True})
        else:
            repaired.append(item)
    return repaired


class FixedRigRecognizer:
    """Parallel fixed-rig recognizer for 12-slot workstation."""

    def __init__(
        self,
        bundle_dir: Path | str = DEFAULT_BUNDLE,
        model_spec_path: Path | str = DEFAULT_MODEL_SPEC,
        min_window_width_px: float = 13.5,
        optics_profile: str = "prototype_bench_1080p",
    ):
        self.bundle_dir = Path(bundle_dir).resolve()
        self.spec = json.loads(Path(model_spec_path).read_text(encoding="utf-8"))
        self.min_window_width_px = float(min_window_width_px)
        self.optics_profile = optics_profile

        code_dir = str(self.bundle_dir / "code")
        if code_dir not in sys.path:
            sys.path.insert(0, code_dir)
        from candidate_runtime import CandidateReader
        from candidate_geometry import local_patch, polygon_from_probability
        from common import input_tensor
        from infer import components
        from delivery_metrics import ordered_window

        self.reader = CandidateReader(self.bundle_dir)
        self._local_patch = local_patch
        self._poly_from_prob = polygon_from_probability
        self._input_tensor = input_tensor
        self._components = components
        self._ordered_window = ordered_window
        self.ocr = LocalProjectOCR()

        cal = self.spec["prototype_bench_calibration_1080p"]
        w, h = cal["image_size"]
        d = cal["distortion"]
        self.K = np.array([[d["fx"], 0.0, d["cx"]], [0.0, d["fy"], d["cy"]], [0.0, 0.0, 1.0]], dtype=np.float64)
        self.D = np.array([d["k1"], 0.0, 0.0, 0.0, 0.0], dtype=np.float64)
        self.map1, self.map2 = cv2.initUndistortRectifyMap(self.K, self.D, None, self.K, (w, h), cv2.CV_16SC2)

    def undistort(self, bgr: np.ndarray) -> np.ndarray:
        return cv2.remap(bgr, self.map1, self.map2, interpolation=cv2.INTER_LINEAR)

    def _detect_windows_no_well(self, padded_rgb: np.ndarray, expected_windows: int) -> list[list[list[float]]]:
        tensor, t = self._input_tensor(padded_rgb, 512)
        logits = self.reader.roi.run(None, {"image": tensor})[0][0]
        prob = 1.0 / (1.0 + np.exp(-np.clip(logits, -30.0, 30.0)))
        raw = self._components(prob[1], t, minimum_area=16, offset=(0, 0), close_gaps=True)
        kept = []
        for r in raw:
            p = np.asarray(r["polygon"])
            s = np.linalg.norm(np.roll(p, -1, axis=0) - p, axis=1)
            ratio = s.max() / max(s.min(), 1.0)
            if r["score"] < 0.5 or (raw and r["model_pixels"] < 0.08 * raw[0]["model_pixels"]):
                continue
            if ratio < 2.3:
                continue
            kept.append(r)

        if len(kept) > expected_windows:
            kept.sort(key=lambda item: float(item["model_pixels"]), reverse=True)
            kept = kept[:expected_windows]

        if expected_windows == 3 and len(kept) == 3:
            kept = _repair_triplex_windows(kept)

        refined = []
        for w in kept:
            x, inv = self._local_patch(padded_rgb, w["polygon"])
            r_logits = self.reader.refiner.run(None, {"image": x[None]})[0][0, 0]
            p = self._poly_from_prob(1.0 / (1.0 + np.exp(-np.clip(r_logits, -30.0, 30.0))), inv)
            if p is None:
                refined.append(w["polygon"])
            else:
                # Guard: if refiner shrank a repaired triplex window abnormally, keep repaired polygon
                orig_h = np.ptp(np.asarray(w["polygon"])[:, 1])
                ref_h = np.ptp(np.asarray(p)[:, 1])
                refined.append(w["polygon"] if (w.get("repaired_from_truncation") and ref_h < 0.78 * orig_h) else p)

        # Sort left-to-right and normalize corners with C-top, T-bottom (down=[0, 1])
        refined.sort(key=lambda poly: float(np.mean(np.asarray(poly)[:, 0])))
        return [self._ordered_window(poly, np.array([0.0, 1.0])) for poly in refined]

    def inspect_slot(
        self,
        undist_bgr: np.ndarray,
        slot_cfg: dict[str, Any],
        expected_project_id: str | None = None,
        elapsed_seconds: float | None = 360.0,
    ) -> dict[str, Any]:
        x0, x1 = slot_cfg["x_range"]
        y0, y1 = slot_cfg["y_range"]
        raw_crop = undist_bgr[y0:y1, x0:x1]
        if slot_cfg["mount_rotation_deg"] == 180:
            upright_bgr = cv2.rotate(raw_crop, cv2.ROTATE_180)
        else:
            upright_bgr = raw_crop

        # 1. Occupancy check (white plastic card shell ratio)
        gray = cv2.cvtColor(upright_bgr, cv2.COLOR_BGR2GRAY)
        white_ratio = float(np.mean(gray > 145))
        if white_ratio < 0.25:
            return {"slot_id": slot_cfg["slot_id"], "slot_status": "empty", "white_ratio": round(white_ratio, 3)}

        # 2. Local membrane window detection (no sample well required)
        pad = 64
        padded_rgb = _pad_slot(cv2.cvtColor(upright_bgr, cv2.COLOR_BGR2RGB), pad=pad)
        windows = self._detect_windows_no_well(padded_rgb, slot_cfg["expected_windows"])

        if len(windows) != slot_cfg["expected_windows"]:
            return {
                "slot_id": slot_cfg["slot_id"],
                "slot_status": "wrong_slot_type" if len(windows) in (1, 3) else "localization_failed",
                "expected_windows": slot_cfg["expected_windows"],
                "detected_windows": len(windows),
            }

        # Check window width threshold
        win_widths = []
        for w in windows:
            pts = np.asarray(w, dtype=float)
            aw = (np.linalg.norm(pts[1] - pts[0]) + np.linalg.norm(pts[2] - pts[3])) / 2.0
            win_widths.append(round(float(aw), 1))
        if any(w < self.min_window_width_px for w in win_widths):
            return {
                "slot_id": slot_cfg["slot_id"],
                "slot_status": "membrane_too_narrow",
                "window_widths_px": win_widths,
                "min_required_px": self.min_window_width_px,
            }

        # 3. OCR project identification & upright verification
        win_center_y_norm = float(np.mean([(np.mean(np.asarray(w)[:, 1]) - pad) / max(1, upright_bgr.shape[0]) for w in windows]))
        ocr_info = self.ocr.identify_slot(upright_bgr, window_center_y_norm=win_center_y_norm)
        if ocr_info["orientation"] == "upside_down":
            return {
                "slot_id": slot_cfg["slot_id"],
                "slot_status": "inserted_upside_down",
                "ocr": ocr_info,
                "window_widths_px": win_widths,
            }

        project_id = expected_project_id or ocr_info["project_id"] or ("lean_meat_triplex" if slot_cfg["card_type"] == "triplex" else "carbofuran")
        project = self.reader.projects[project_id]
        mismatch = bool(expected_project_id and ocr_info["project_id"] and expected_project_id != ocr_info["project_id"])

        # 4. Reuse frozen optical measurement & IFU classification
        padded_bgr = cv2.cvtColor(padded_rgb, cv2.COLOR_RGB2BGR)
        optical = dict(project, band_evidence_mode="spatial")
        channels_out = []
        for j, quad in enumerate(windows):
            ch = {"index": j + 1, **project["channels"][j]}
            native, window, meta = self.reader.measure(padded_bgr, quad, optical)
            names, x, photo = self.reader.features(window, native, meta, self.reader.visibility.get("position_prior"))
            p = float(1.0 / (1.0 + np.exp(-np.clip(float(np.dot(x[[i for i in self.reader.visibility["feature_indices"]]], self.reader.visibility["coef"]) + self.reader.visibility["intercept"]), -30, 30)))) if False else None
            from candidate_runtime import learned_probability, with_control_line_fit_guard, channel_rule
            p = learned_probability(self.reader.visibility, x)
            native = with_control_line_fit_guard(native, names, x)
            if native.get("decision_reason") == "control_line_fit_conflict" and self.reader.refit_control is not None:
                native = self.reader.refit_control(window, meta, optical, photo["peak_positions_quad"][0]) or native
            observable = native.get("decision_quality") == "measurable" and native.get("c_present") is not None
            t_visible = p >= self.reader.visibility["threshold"] if observable else None
            if len(windows) == 3 and t_visible is False and self.reader.local_t_weights is not None:
                from nearby_band import conflicts_with_band_shape, evaluate_triplex_weak_t
                from stable_local_t_band import stable_local_t
                rec = stable_local_t(self.reader, padded_bgr, quad, optical, window, meta, native)
                if rec is not None and not conflicts_with_band_shape(window, meta, rec[0]):
                    t_visible = True
                elif t_visible is False:
                    action, _ = evaluate_triplex_weak_t(self.reader, padded_bgr, quad, optical, window, meta, native)
                    if action == "seen":
                        t_visible = True
                    elif action == "hold":
                        native = dict(native, decision_reason="weak_continuous_band", decision_quality="unobservable")
                        observable, t_visible = False, None
            rule = channel_rule(native, optical, t_visible, elapsed_seconds, self.reader.classify)
            ch.update(
                status="measured" if observable else "quality_unverified",
                c=round(float(native["c"]), 2) if native.get("c") is not None else None,
                t=round(float(native["t"]), 2) if native.get("t") is not None else None,
                c_present=native.get("c_present"),
                t_present=t_visible if len(windows) == 3 else native.get("t_present"),
                image_result=rule.get("image_result"),
                final_result=rule.get("final_result"),
                decision_reason=native.get("decision_reason"),
            )
            channels_out.append(ch)

        return {
            "slot_id": slot_cfg["slot_id"],
            "row": slot_cfg["row"],
            "card_type": slot_cfg["card_type"],
            "slot_status": "measured" if all(c["status"] == "measured" for c in channels_out) else "partial_measurement",
            "project_id": project_id,
            "project_name": project["name"],
            "project_mismatch_warning": mismatch,
            "ocr": ocr_info,
            "window_widths_px": win_widths,
            "channels": channels_out,
            "windows_padded_xy": windows,
        }

    def inspect_frame(self, bgr: np.ndarray, elapsed_seconds: float | None = 360.0) -> dict[str, Any]:
        t0 = time.perf_counter()
        undist_bgr = self.undistort(bgr)
        slots_out = [self.inspect_slot(undist_bgr, s, elapsed_seconds=elapsed_seconds) for s in self.spec["prototype_bench_calibration_1080p"]["slots"]]
        return {
            "pipeline": "fixed_rig_12slot_v1",
            "optics_profile": self.optics_profile,
            "min_window_width_px": self.min_window_width_px,
            "elapsed_ms": round((time.perf_counter() - t0) * 1000, 1),
            "slots": slots_out,
        }
