"""Server-side protocol adapter for the board-free D1 closure-v2 recognizer.

Translates CandidateReader outputs into the formal ColloidalReader receipt
contract (`compactResult`, `algorithmProcessEvents`, `recognitionGeometry`)
without altering business routes, database schemas, or frontend UI.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import sys
from typing import Any

PIPELINE_VERSION = "project-marker-quality-20261018-v5"
RUNTIME_NAME = "onnxruntime-d1-v2"
DECODER_NAME = "pillow-exif-rgb"
COORD_SPACE = "exif_corrected_original_pixels"

_RETAKE_MESSAGES = {
    "clipped_background": "窗口过亮，请避开反光后重拍。",
    "weak_continuous_band": "色带太弱，请靠近并对焦检测窗后重拍。",
    "control_line_fit_conflict": "C 线暂无法可靠判断，请对准检测窗重新拍摄。",
    "recovered_control_t_unverified": "已确认 C 线，T 线仍不清楚，请靠近并对焦检测窗后重拍。",
    "single_direction_readout_unverified": "已确认卡片方向，C/T 线仍不清楚，请靠近并对焦检测窗后重拍。",
    "single_comparison_unstable": "C/T 深浅接近，读数不稳定，请对焦检测窗后重拍。",
}


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _valid_polygon(points: Any, size_wh: list[int] | None, count: int = 4) -> list[list[float]] | None:
    if not isinstance(points, (list, tuple)) or len(points) != count:
        return None
    if not size_wh or len(size_wh) != 2:
        return None
    w, h = size_wh
    if not (isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0):
        return None
    out: list[list[float]] = []
    for pt in points:
        if not isinstance(pt, (list, tuple)) or len(pt) != 2:
            return None
        x = _finite_number(pt[0])
        y = _finite_number(pt[1])
        if x is None or y is None or x < 0 or y < 0 or x >= w or y >= h:
            return None
        out.append([round(x, 2), round(y, 2)])
    return out


def project_quad(points_xy: Any, matrix_3x3: Any, size_wh: list[int] | None) -> list[list[float]] | None:
    """Project local (x, y) points through a 3x3 homography and bounds-check against size_wh."""
    if not isinstance(matrix_3x3, (list, tuple)) or len(matrix_3x3) != 3:
        return None
    for row in matrix_3x3:
        if not isinstance(row, (list, tuple)) or len(row) != 3:
            return None
        if any(_finite_number(v) is None for v in row):
            return None
    if not size_wh or len(size_wh) != 2:
        return None
    w, h = size_wh
    if not (isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0):
        return None

    projected: list[list[float]] = []
    for pt in points_xy:
        if not isinstance(pt, (list, tuple)) or len(pt) != 2:
            return None
        px = _finite_number(pt[0])
        py = _finite_number(pt[1])
        if px is None or py is None:
            return None
        denom = float(matrix_3x3[2][0]) * px + float(matrix_3x3[2][1]) * py + float(matrix_3x3[2][2])
        if not math.isfinite(denom) or abs(denom) < 1e-10:
            return None
        ox = (float(matrix_3x3[0][0]) * px + float(matrix_3x3[0][1]) * py + float(matrix_3x3[0][2])) / denom
        oy = (float(matrix_3x3[1][0]) * px + float(matrix_3x3[1][1]) * py + float(matrix_3x3[1][2])) / denom
        if not (math.isfinite(ox) and math.isfinite(oy)) or ox < 0 or oy < 0 or ox >= w or oy >= h:
            return None
        projected.append([round(ox, 2), round(oy, 2)])
    return projected


def project_band_segment(pos: Any, sampling: dict[str, Any] | None, size_wh: list[int] | None) -> list[list[float]] | None:
    """Project a normalized longitudinal band position in [0, 1] to original image coordinates."""
    p = _finite_number(pos)
    if p is None or p < 0.0 or p > 1.0 or not isinstance(sampling, dict):
        return None
    sw = sampling.get("sampled_width")
    sh = sampling.get("sampled_height")
    trim = sampling.get("trim_x")
    if (
        isinstance(sw, bool)
        or isinstance(sh, bool)
        or isinstance(trim, bool)
        or not (isinstance(sw, int) and isinstance(sh, int) and isinstance(trim, int))
        or sh < 2
        or trim < 0
        or sw - 1 <= 2 * trim
    ):
        return None
    y = p * (sh - 1)
    return project_quad([(trim, y), (sw - 1 - trim, y)], sampling.get("full_to_source"), size_wh)


def project_sampling_quad(
    sampling: dict[str, Any] | None,
    size_wh: list[int] | None,
    fallback_polygon: list[list[float]] | None = None,
) -> list[list[float]] | None:
    """Project the 4 corners of the sampled measurement strip to original image coordinates."""
    if isinstance(sampling, dict):
        sw = sampling.get("sampled_width")
        sh = sampling.get("sampled_height")
        trim = sampling.get("trim_x")
        if (
            not isinstance(sw, bool)
            and not isinstance(sh, bool)
            and not isinstance(trim, bool)
            and isinstance(sw, int)
            and isinstance(sh, int)
            and isinstance(trim, int)
            and sh >= 2
            and trim >= 0
            and sw - 1 > 2 * trim
        ):
            corners = [(trim, 0), (sw - 1 - trim, 0), (sw - 1 - trim, sh - 1), (trim, sh - 1)]
            quad = project_quad(corners, sampling.get("full_to_source"), size_wh)
            if quad is not None:
                return quad
    return _valid_polygon(fallback_polygon, size_wh, count=4)


def channel_retake_message(ch: dict[str, Any]) -> str:
    """Map candidate channel failure metadata to a concise user-facing retake prompt."""
    measurement = ch.get("measurement") or {}
    reason = measurement.get("decision_reason")
    err_text = str(measurement.get("error") or ch.get("error") or "")
    if reason in _RETAKE_MESSAGES:
        return _RETAKE_MESSAGES[reason]
    if "曝光截断" in err_text or "截黑" in err_text:
        return "膜面曝光异常，请避开反光和阴影，调整光线后重拍。"
    return "检测窗显色不清晰，请靠近并对焦检测窗后重拍。"


def _copy_optional_metrics(src: dict[str, Any], dst: dict[str, Any]) -> None:
    for key in ("background_level", "c_gain_ratio", "t_gain_ratio"):
        num = _finite_number(src.get(key))
        if num is not None and num >= 0.0:
            dst[key] = num


def _measured_channel_payload(ch: dict[str, Any]) -> dict[str, Any]:
    m = ch.get("measurement") or {}
    c_val = _finite_number(m.get("c"))
    t_val = _finite_number(m.get("t"))
    noise_val = _finite_number(m.get("noise")) or 0.0
    if c_val is None or c_val < 0.0 or t_val is None or t_val < 0.0 or not isinstance(m.get("c_present"), bool):
        raise ValueError(f"Invalid measured C/T values for channel {ch.get('id')}")
    tol = max(2.0 * noise_val, 0.03 * max(c_val, t_val))
    t_pres = bool(ch["t_visible"]) if isinstance(ch.get("t_visible"), bool) else bool(m.get("t_present"))
    payload: dict[str, Any] = {
        "id": ch["id"],
        "status": "ok",
        "c": float(c_val),
        "t": float(t_val),
        "c_present": bool(m["c_present"]),
        "t_present": t_pres,
        "tolerance": float(tol),
    }
    _copy_optional_metrics(m, payload)
    return payload


def _failed_channel_payload(ch: dict[str, Any]) -> dict[str, Any]:
    m = ch.get("measurement") or {}
    payload: dict[str, Any] = {
        "id": ch["id"],
        "status": "quality_failed",
        "error": channel_retake_message(ch),
    }
    if m.get("decision_reason") != "control_line_fit_conflict":
        for key in ("c", "t", "background_level", "c_gain_ratio", "t_gain_ratio"):
            num = _finite_number(m.get(key))
            if num is not None and num >= 0.0:
                payload[key] = num
        if isinstance(m.get("c_present"), bool):
            payload["c_present"] = m["c_present"]
        if isinstance(ch.get("t_visible"), bool):
            payload["t_present"] = ch["t_visible"]
    return payload


def _map_failure_status(raw: dict[str, Any]) -> tuple[str, str]:
    raw_status = raw.get("status")
    guidance = raw.get("guidance")
    key_reason = (raw.get("key_regions") or {}).get("reason")
    if raw_status == "no_card":
        return "localization_failed", "未检测到检测卡，请将检测卡完整放入画面后重拍（无需定位板）。"
    if raw_status == "multiple_cards":
        return "localization_failed", "画面中有多个疑似检测卡，请每次只保留一张检测卡后重拍。"
    if raw_status == "structure_mismatch":
        return "structure_mismatch", "检测窗数量与所选项目不一致，请核对单检卡或三联卡后重拍。"
    if raw_status == "direction_or_structure_unverified":
        if guidance == "separated_triplex_layouts":
            return "localization_failed", "疑似拍到了两张三联检测卡，请每次只拍一张检测卡。"
        return "orientation_failed", "未能确认卡片方向或窗孔配对，请完整露出检测窗和加样口后重拍。"
    if raw_status == "key_regions_unverified":
        if guidance == "membrane_too_narrow_in_original" or key_reason == "membrane_too_narrow_in_original":
            return "quality_failed", "检测卡距离过远，请靠近并对焦检测窗后重拍。"
        return "localization_failed", "检测窗或加样口定位不完整，请调整取景露出完整卡片后重拍。"
    if raw_status == "decode_failed":
        return "decode_failed", "原照片无法解码，请重新拍摄或选择JPG、PNG、WebP或HEIC原图。"
    if raw_status == "profile_required":
        return "profile_required", "所选检测项目尚未配置，请核对项目选择。"
    return "engine_error", "图像识别状态未知，请重试或手工录入。"


def _build_process_log(
    raw: dict[str, Any],
    project: dict[str, Any],
    *,
    status: str,
    error: str,
    core_patch: str,
    decode_meta: dict[str, Any] | None,
    mode: str,
) -> list[dict[str, Any]]:
    now_iso = _utc_now_iso()
    size = raw.get("original_size")
    valid_size = (
        size
        if isinstance(size, list)
        and len(size) == 2
        and all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in size)
        else None
    )
    meta = decode_meta or {}
    events: list[dict[str, Any]] = []

    if valid_size is not None or meta:
        decode_details: dict[str, Any] = {"coordinate_space": COORD_SPACE}
        if meta.get("width") is not None:
            decode_details["width"] = int(meta["width"])
        if meta.get("height") is not None:
            decode_details["height"] = int(meta["height"])
        if meta.get("exif_orientation") is not None:
            decode_details["exif_orientation"] = int(meta["exif_orientation"])
        if meta.get("bytes") is not None:
            decode_details["bytes"] = int(meta["bytes"])
        if valid_size is not None:
            decode_details["decoded_width"] = int(valid_size[0])
            decode_details["decoded_height"] = int(valid_size[1])
        events.append(
            {
                "at": now_iso,
                "stage": "decode",
                "state": "failed" if status == "decode_failed" else "ok",
                "details": decode_details,
            }
        )

    events.append(
        {
            "at": now_iso,
            "stage": "core_started",
            "state": "ok",
            "details": {
                "project_id": project["id"],
                "core_patch": core_patch,
                "mode": mode,
                "expected_channels": len(project["channels"]),
            },
        }
    )

    geom = raw.get("geometry") or {}
    card_poly = _valid_polygon(geom.get("card"), valid_size, count=4)
    if card_poly is not None:
        events.append(
            {
                "at": now_iso,
                "stage": "board_geometry",
                "state": "ok",
                "details": {
                    "coordinate_space": COORD_SPACE,
                    "slot_polygon_source": card_poly,
                    "locator": core_patch,
                },
            }
        )

    raw_windows = geom.get("windows") or []
    windows_polys = [
        poly
        for poly in (_valid_polygon(w, valid_size, count=4) for w in raw_windows[:3])
        if poly is not None
    ]
    if windows_polys and len(windows_polys) == len(raw_windows) and len(windows_polys) <= 3:
        raw_channels = raw.get("channels") or []
        measurement_quads: list[list[list[float]]] = []
        if len(raw_channels) == len(windows_polys):
            for idx, ch in enumerate(raw_channels):
                quad = project_sampling_quad(ch.get("source_sampling"), valid_size, windows_polys[idx])
                if quad is not None:
                    measurement_quads.append(quad)
        if len(measurement_quads) != len(windows_polys):
            measurement_quads = []
        events.append(
            {
                "at": now_iso,
                "stage": "localization",
                "state": "ok",
                "details": {
                    "coordinate_space": COORD_SPACE,
                    "window_polygons_source": windows_polys,
                    "measurement_polygons_source": measurement_quads,
                },
            }
        )

    for ch in raw.get("channels") or []:
        m = ch.get("measurement") or {}
        sampling = ch.get("source_sampling")
        lines: list[dict[str, Any]] = []
        pos_quad = m.get("positions_quad") or []
        if m.get("c_present") is True and len(pos_quad) >= 1:
            c_seg = project_band_segment(pos_quad[0], sampling, valid_size)
            if c_seg is not None:
                lines.append({"label": "C", "points": c_seg})
        peak_quad = ch.get("learned_peak_positions_quad") or []
        if ch.get("t_visible") is True and len(peak_quad) >= 2:
            t_seg = project_band_segment(peak_quad[1], sampling, valid_size)
            if t_seg is not None:
                lines.append({"label": "T", "points": t_seg})

        meas_details: dict[str, Any] = {
            "channel_id": ch.get("id"),
            "measurement_lines_source": lines,
        }
        c_num = _finite_number(m.get("c"))
        t_num = _finite_number(m.get("t"))
        if c_num is not None and m.get("decision_reason") != "control_line_fit_conflict":
            meas_details["c"] = c_num
        if t_num is not None and m.get("decision_reason") != "control_line_fit_conflict":
            meas_details["t"] = t_num
        if isinstance(m.get("c_present"), bool):
            meas_details["c_present"] = m["c_present"]
        if isinstance(ch.get("t_visible"), bool):
            meas_details["t_present"] = ch["t_visible"]
        if isinstance(m.get("decision_quality"), str):
            meas_details["decision_quality"] = m["decision_quality"]
        if isinstance(m.get("decision_reason"), str):
            meas_details["decision_reason"] = m["decision_reason"]

        events.append(
            {
                "at": now_iso,
                "stage": "measurement",
                "state": "ok" if ch.get("status") == "measured" else "warning",
                "details": meas_details,
            }
        )

    elapsed_ms = _finite_number(raw.get("elapsed_ms"))
    events.append(
        {
            "at": now_iso,
            "stage": "core_finished",
            "state": "ok" if status == "ok" else "failed",
            "elapsed_ms": elapsed_ms,
            "details": {
                "status": status,
                "elapsed_ms": elapsed_ms,
                "error": error,
                "core_patch": core_patch,
                "version": PIPELINE_VERSION,
            },
        }
    )
    return events


def adapt_candidate_result(
    raw: dict[str, Any],
    project: dict[str, Any],
    *,
    core_patch: str,
    decode_meta: dict[str, Any] | None = None,
    mode: str = "auto",
) -> dict[str, Any]:
    """Convert a CandidateReader.inspect receipt into the formal ColloidalReader contract."""
    raw_status = raw.get("status")
    channels: list[dict[str, Any]] = []
    if raw_status == "measured":
        status = "ok"
        error = ""
        channels = [_measured_channel_payload(ch) for ch in raw.get("channels") or []]
    elif raw_status == "partial_measurement":
        status = "partial"
        raw_channels = raw.get("channels") or []
        parts: list[str] = []
        for ch in raw_channels:
            if ch.get("status") == "measured":
                channels.append(_measured_channel_payload(ch))
            else:
                channels.append(_failed_channel_payload(ch))
                label = ch.get("name") or ch.get("id")
                parts.append(f"{label}：{channel_retake_message(ch)}")
        error = "；".join(parts)[:240] if parts else "部分检测窗未完成测量，请重拍或手工录入。"
    else:
        status, error = _map_failure_status(raw)

    elapsed_ms = _finite_number(raw.get("elapsed_ms"))
    process_log = _build_process_log(
        raw,
        project,
        status=status,
        error=error,
        core_patch=core_patch,
        decode_meta=decode_meta,
        mode=mode,
    )
    return {
        "status": status,
        "error": error,
        "version": PIPELINE_VERSION,
        "elapsed_ms": elapsed_ms,
        "runtime": RUNTIME_NAME,
        "decoder": DECODER_NAME,
        "core_patch": core_patch[:96],
        "channels": channels,
        "process_log": process_log,
    }


class D1ServerAdapter:
    """Resident adapter loading CandidateReader once and serving formal worker jobs."""

    def __init__(self, bundle_dir: str | Path):
        self.bundle_dir = Path(bundle_dir).resolve(strict=True)
        code_dir = str(self.bundle_dir / "code")
        if code_dir not in sys.path:
            sys.path.insert(0, code_dir)
        from candidate_runtime import CandidateReader
        from PIL import Image

        Image.MAX_IMAGE_PIXELS = 40_000_000
        self.reader = CandidateReader(self.bundle_dir)
        self.bundle_id = str(self.reader.manifest.get("id") or "d1-closure-field-trial-20261129-v2")
        self.core_patch = self.bundle_id[:96]

    def recognize_path(
        self,
        photo_path: str | Path,
        project_id: str,
        mode: str = "auto",
        elapsed_seconds: float | None = None,
    ) -> dict[str, Any]:
        import numpy as np
        from PIL import Image, ImageOps

        project = self.reader.projects.get(project_id)
        if project is None:
            fallback_project = {"id": str(project_id or ""), "channels": []}
            return adapt_candidate_result(
                {"status": "profile_required", "channels": [], "original_size": None, "elapsed_ms": 0.0},
                fallback_project,
                core_patch=self.core_patch,
                decode_meta=None,
                mode=mode,
            )

        path = Path(photo_path)
        decode_meta: dict[str, Any] = {}
        try:
            decode_meta["bytes"] = path.stat().st_size
            with Image.open(path) as im:
                decode_meta["width"] = int(im.width)
                decode_meta["height"] = int(im.height)
                exif = im.getexif()
                decode_meta["exif_orientation"] = int(exif.get(274, 1)) if exif else 1
                rgb = np.asarray(ImageOps.exif_transpose(im).convert("RGB"))
        except (OSError, ValueError, Image.DecompressionBombError):
            return adapt_candidate_result(
                {"status": "decode_failed", "channels": [], "original_size": None, "elapsed_ms": 0.0},
                project,
                core_patch=self.core_patch,
                decode_meta=decode_meta,
                mode=mode,
            )

        raw = self.reader.inspect(rgb, project_id, elapsed_seconds)
        return adapt_candidate_result(
            raw,
            project,
            core_patch=self.core_patch,
            decode_meta=decode_meta,
            mode=mode,
        )
