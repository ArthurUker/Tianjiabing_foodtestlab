"""Local offline PP-OCRv5 project identification and orientation check for fixed-rig slots.

No external network requests. Distinguishes exact dictionary matches from controlled
optical glyph variants (never blurring distinct real compounds).
"""
from __future__ import annotations

import re
import unicodedata
from pathlib import Path
from typing import Any
import cv2
import numpy as np

DEFAULT_OCR_ROOT = Path("/Users/renkang/VS Code/Tianjiabing_foodtestlab/.cache/colloidal-ai-20261110/open-model-v4/ocr-models/v5")

SINGLE_EXACT_ALIASES: dict[str, list[str]] = {
    "carbofuran": ["克百威"],
    "isocarbophos": ["水胺硫磷"],
    "thiamethoxam": ["噻虫嗪"],
    "enrofloxacin": ["恩诺沙星"],
    "florfenicol": ["氟苯尼考"],
    "lead": ["重金属铅", "铅"],
    "cadmium": ["重金属镉", "镉"],
}

# Controlled glyph-variant rules for low-pixel-height blue ink on plastic shells.
# Strictly excludes real chemical suffix confusions (e.g., 胺/啉).
SINGLE_GLYPH_VARIANTS: dict[str, list[re.Pattern[str]]] = {
    "thiamethoxam": [re.compile(r"^噻虫[嗪曦喷唛臻]?$"), re.compile(r"^噻.?嗪$")],
    "isocarbophos": [re.compile(r"^水胺[硫流][磷鳞]?$")],
    "carbofuran": [re.compile(r"^克[百白]威$")],
    "enrofloxacin": [re.compile(r"^恩诺沙[星]?$")],
    "florfenicol": [re.compile(r"^氟苯尼[考]?$")],
}

TRIPLEX_TOKENS = ("clen", "rac", "sal")


def _clean(text: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fff]", "", unicodedata.normalize("NFKC", text)).lower()


def match_project_from_items(items: list[dict[str, Any]]) -> dict[str, Any]:
    """Match project_id from OCR items with explicit provenance."""
    cleaned = [(item["text"], _clean(item["text"]), float(item["score"]), float(item.get("y_center", 0.5))) for item in items]

    # 1. Exact single-card dictionary match
    exact_hits: list[tuple[str, float, float, str]] = []
    for pid, aliases in SINGLE_EXACT_ALIASES.items():
        for raw, norm, score, yc in cleaned:
            if score >= 0.72 and any(_clean(a) in norm for a in aliases):
                exact_hits.append((pid, score, yc, raw))
                break

    # 2. Triplex channel tokens (need >= 2 distinct tokens)
    triplex_hits = [(raw, yc, score) for raw, norm, score, yc in cleaned if score >= 0.68 and any(tok in norm for tok in TRIPLEX_TOKENS)]
    distinct_triplex = {tok for tok in TRIPLEX_TOKENS if any(tok in _clean(raw) for raw, _, _ in triplex_hits)}
    if len(distinct_triplex) >= 2 and not exact_hits:
        avg_y = float(np.mean([yc for _, yc, _ in triplex_hits]))
        avg_score = float(np.mean([sc for _, _, sc in triplex_hits]))
        return {
            "project_id": "lean_meat_triplex",
            "match_mode": "exact",
            "confidence": round(avg_score, 3),
            "text_y_center": round(avg_y, 3),
            "matched_tokens": sorted(distinct_triplex),
        }

    if len(exact_hits) == 1:
        pid, score, yc, raw = exact_hits[0]
        return {
            "project_id": pid,
            "match_mode": "exact",
            "confidence": round(score, 3),
            "text_y_center": round(yc, 3),
            "matched_tokens": [raw],
        }

    if len(exact_hits) > 1:
        return {
            "project_id": None,
            "match_mode": "ambiguous",
            "confidence": 0.0,
            "text_y_center": None,
            "matched_tokens": [x[3] for x in exact_hits],
        }

    # 3. Controlled optical glyph-variant fallback
    for pid, patterns in SINGLE_GLYPH_VARIANTS.items():
        for raw, norm, score, yc in cleaned:
            if score >= 0.65 and not any(bad in norm for bad in ("胺", "啉")):
                if any(pat.match(norm) for pat in patterns):
                    return {
                        "project_id": pid,
                        "match_mode": "glyph_variant",
                        "confidence": round(score, 3),
                        "text_y_center": round(yc, 3),
                        "matched_tokens": [raw],
                    }

    return {
        "project_id": None,
        "match_mode": "unmatched",
        "confidence": 0.0,
        "text_y_center": None,
        "matched_tokens": [],
    }


class LocalProjectOCR:
    """Wrapper around local PP-OCRv5 ONNX models."""

    def __init__(self, model_root: Path | str = DEFAULT_OCR_ROOT):
        from rapidocr import RapidOCR, ModelType, OCRVersion

        self.ocr = RapidOCR(
            params={
                "Det.ocr_version": OCRVersion.PPOCRV5,
                "Rec.ocr_version": OCRVersion.PPOCRV5,
                "Det.model_type": ModelType.MOBILE,
                "Rec.model_type": ModelType.MOBILE,
                "Global.model_root_dir": str(Path(model_root)),
                "Global.log_level": "warning",
                "Global.text_score": 0.5,
                "EngineConfig.onnxruntime.intra_op_num_threads": 2,
                "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                "Det.mean": [0.485, 0.456, 0.406],
                "Det.std": [0.229, 0.224, 0.225],
                "Det.limit_type": "max",
                "Det.limit_side_len": 960,
            }
        )

    def _run(self, bgr: np.ndarray) -> list[dict[str, Any]]:
        h = max(1, bgr.shape[0])
        out = self.ocr(bgr)
        items: list[dict[str, Any]] = []
        if out and getattr(out, "txts", None):
            boxes = out.boxes if getattr(out, "boxes", None) is not None else [None] * len(out.txts)
            for txt, score, box in zip(out.txts, out.scores, boxes):
                yc = float(np.mean(np.asarray(box)[:, 1]) / h) if box is not None else 0.5
                items.append({"text": str(txt), "score": float(score), "y_center": yc})
        return items

    def identify_slot(self, slot_bgr: np.ndarray, window_center_y_norm: float | None = None) -> dict[str, Any]:
        """Identify project and check upright vs upside-down orientation."""
        items0 = self._run(slot_bgr)
        res0 = match_project_from_items(items0)
        ref_y = window_center_y_norm if window_center_y_norm is not None else 0.52

        if res0["project_id"] is not None:
            upside_down = res0["text_y_center"] is not None and res0["text_y_center"] > ref_y + 0.05
            return {
                **res0,
                "orientation": "upside_down" if upside_down else "upright",
                "raw_texts": [(x["text"], round(x["score"], 2)) for x in items0],
            }

        # Try 180 deg rotation to catch upside-down inserted cards whose text was unreadable inverted
        rot180 = cv2.rotate(slot_bgr, cv2.ROTATE_180)
        items180 = self._run(rot180)
        res180 = match_project_from_items(items180)
        if res180["project_id"] is not None:
            return {
                **res180,
                "orientation": "upside_down",
                "raw_texts": [(x["text"], round(x["score"], 2)) for x in items180],
            }

        return {
            **res0,
            "orientation": "unknown",
            "raw_texts": [(x["text"], round(x["score"], 2)) for x in items0],
        }
