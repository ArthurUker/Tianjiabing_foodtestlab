"""Unit and end-to-end tests for fixed_rig_recognizer."""
from __future__ import annotations

import unittest
from pathlib import Path
import cv2
import numpy as np

from ocr_identity import match_project_from_items
from fixed_rig_pipeline import FixedRigRecognizer, _repair_triplex_windows

OCCLUDED_IMG = Path("/Users/renkang/WorkBuddy/2026-12-04-11-24-06/camera-detect-service/captures/frame-20261204-151716-639.jpg")


class TestFixedRig(unittest.TestCase):
    def test_ocr_exact_and_glyph_variant_guard(self):
        exact = match_project_from_items([{"text": "克百威", "score": 0.99, "y_center": 0.25}])
        self.assertEqual(exact["project_id"], "carbofuran")
        self.assertEqual(exact["match_mode"], "exact")

        variant = match_project_from_items([{"text": "噻虫喷", "score": 0.75, "y_center": 0.25}])
        self.assertEqual(variant["project_id"], "thiamethoxam")
        self.assertEqual(variant["match_mode"], "glyph_variant")

        # Must NOT match if suffix indicates a different chemical family
        blocked = match_project_from_items([{"text": "噻虫胺", "score": 0.95, "y_center": 0.25}])
        self.assertIsNone(blocked["project_id"])

        tri = match_project_from_items([
            {"text": "Clen", "score": 0.99, "y_center": 0.22},
            {"text": "Rac", "score": 0.98, "y_center": 0.22},
        ])
        self.assertEqual(tri["project_id"], "lean_meat_triplex")

    def test_triplex_window_truncation_repair(self):
        coarse = [
            {"polygon": [[10, 100], [30, 100], [30, 210], [10, 210]], "score": 0.95},
            {"polygon": [[50, 102], [70, 102], [70, 212], [50, 212]], "score": 0.95},
            {"polygon": [[90, 150], [110, 150], [110, 190], [90, 190]], "score": 0.90},
        ]
        rep = _repair_triplex_windows(coarse)
        self.assertTrue(rep[2].get("repaired_from_truncation"))
        h2 = abs(rep[2]["polygon"][2][1] - rep[2]["polygon"][0][1])
        self.assertGreaterEqual(h2, 105.0)

    def test_empty_slot_detection(self):
        rec = FixedRigRecognizer()
        blank = np.full((1080, 1920, 3), 40, dtype=np.uint8)
        res = rec.inspect_slot(blank, rec.spec["prototype_bench_calibration_1080p"]["slots"][4])
        self.assertEqual(res["slot_status"], "empty")

    def test_occluded_12_cards_e2e(self):
        rec = FixedRigRecognizer()
        bgr = cv2.imread(str(OCCLUDED_IMG))
        rep = rec.inspect_frame(bgr, elapsed_seconds=360.0)
        self.assertEqual(len(rep["slots"]), 12)
        for s in rep["slots"]:
            self.assertIn(s["slot_status"], ("measured", "partial_measurement"), msg=f"Slot {s['slot_id']} failed: {s}")
            self.assertIsNotNone(s.get("project_id"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
