"""Optical supplement and conflict guard for the frozen stable T reader."""
import numpy as np

from local_t_band import band_profile, scores
from original_band_sampling import direct_window


def transverse_red_evidence(window, meta, position):
    """Extract 5-lane red excess and green darkness contrast around a candidate T position."""
    if min(window.shape[:2]) < 5:
        return None
    wf = window.astype(float)
    rg = np.stack([np.median(part, axis=0) for part in np.array_split(wf[:, :, 2] - wf[:, :, 1], 5)])
    gr = np.stack([np.median(part, axis=0) for part in np.array_split(wf[:, :, 1], 5)])
    length = rg.shape[1]
    center = int(round(position * (meta['sampled_height'] - 1) - meta['trim_y']))
    hw = max(1, int(round(0.012 * length)))
    if center - 5 * hw < 0 or center + 5 * hw >= length:
        return None
    rg_band = np.median(rg[:, center - hw:center + hw + 1], axis=1)
    rg_left = np.median(rg[:, center - 5 * hw:center - 3 * hw], axis=1)
    rg_right = np.median(rg[:, center + 3 * hw:center + 5 * hw + 1], axis=1)
    rg_max_diff = rg_band - np.maximum(rg_left, rg_right)
    rg_mean_diff = rg_band - 0.5 * (rg_left + rg_right)

    gr_band = np.median(gr[:, center - hw:center + hw + 1], axis=1)
    gr_left = np.median(gr[:, center - 5 * hw:center - 3 * hw], axis=1)
    gr_right = np.median(gr[:, center + 3 * hw:center + 5 * hw + 1], axis=1)
    darkness = np.maximum(np.minimum(gr_left, gr_right) - gr_band, 0)
    mottled = bool(np.max(darkness) > 2.0 * np.median(darkness))

    strong_color = int(np.count_nonzero(rg_max_diff >= 2.0)) >= 4
    supported_color = (
        int(np.count_nonzero(rg_max_diff >= 1.0)) >= 4
        and float(np.median(rg_max_diff)) >= 1.0
        and float(np.median(rg_mean_diff)) >= 1.5
    )
    return dict(
        strong_color=strong_color,
        supported_color=supported_color,
        mottled=mottled,
    )


def supported_by_color(window, meta, position):
    """Return True when at least 4/5 lanes show strong red excess over both backgrounds."""
    ev = transverse_red_evidence(window, meta, position)
    return bool(ev and ev['strong_color'])


def conflicts_with_band_shape(window, meta, position):
    """Flag a narrow dark patch if the rest of the width lacks strong color support."""
    ev = transverse_red_evidence(window, meta, position)
    if ev is None:
        return True
    if ev['strong_color']:
        return False
    return ev['mottled']


def direct_five_crop_scores(bgr, quad, meta, p0, weights, base_score=None):
    """Score center + 4 shifted direct windows in original pixels and map back to base coordinates."""
    quad = np.asarray(quad, dtype=float)
    across = ((quad[1] - quad[0]) + (quad[2] - quad[3])) / 2
    along = ((quad[3] - quad[0]) + (quad[2] - quad[1])) / 2
    to_base = np.linalg.inv(np.asarray(meta['full_to_source'], dtype=float))
    result = [float(base_score)] if base_score is not None else []
    for dx, dy in ((-0.07, 0.0), (0.07, 0.0), (0.0, -0.025), (0.0, 0.025)):
        try:
            patch, view = direct_window(bgr, quad + dx * across + dy * along)
        except Exception:
            break
        pos2, feat2 = band_profile(patch, view)
        c2 = np.flatnonzero((pos2 >= 0.52) & (pos2 <= 0.90))
        if not c2.size:
            break
        sc2 = scores(feat2[c2], weights)
        tr = to_base @ np.asarray(view['full_to_source'], dtype=float)
        mapped = []
        for idx_k, pos_k in enumerate(pos2[c2]):
            anchor = np.array([(view['sampled_width'] - 1) / 2, pos_k * (view['sampled_height'] - 1), 1.0])
            coord = tr @ anchor
            if abs(coord[2]) > 1e-10:
                mp = coord[1] / coord[2] / (meta['sampled_height'] - 1)
                if np.isfinite(mp) and abs(mp - p0) <= 0.025:
                    mapped.append(float(sc2[idx_k]))
        if not mapped:
            break
        result.append(max(mapped))
    return result


def evaluate_triplex_weak_t(reader, bgr, quad, project, window, meta, native):
    """Evaluate weak-T recovery or conflict-to-retake hold for triplex presence strips."""
    if (project.get('rule_method') != 'presence'
            or native.get('status') != 'ok'
            or native.get('decision_quality') != 'measurable'
            or native.get('c_present') is not True
            or (native.get('acquisition_quality') or {}).get('status') != 'passed'
            or min(window.shape[:2]) < 5):
        return 'none', None

    pos, feat = band_profile(window, meta)
    mask = (pos >= 0.52) & (pos <= 0.90)
    if not np.any(mask):
        return 'none', None

    pos_m = pos[mask]
    sc_all = scores(feat[mask], reader.local_t_weights)
    fitted = native.get('positions_quad') or []
    near_mask = (
        (np.abs(pos_m - fitted[1]) <= 0.035)
        if (len(fitted) == 2 and native.get('t_present') is True)
        else np.ones_like(pos_m, dtype=bool)
    )
    if not np.any(near_mask):
        near_mask = np.ones_like(pos_m, dtype=bool)

    sub_pos = pos_m[near_mask]
    sub_sc = sc_all[near_mask]
    best = int(np.argmax(sub_sc))
    p0, s0 = float(sub_pos[best]), float(sub_sc[best])

    ev = transverse_red_evidence(window, meta, p0)
    if ev is None:
        return 'none', None

    if native.get('t_present') is True and len(fitted) == 2 and abs(p0 - fitted[1]) <= 0.035 and s0 >= 0.70:
        shift_scores = direct_five_crop_scores(bgr, quad, meta, p0, reader.local_t_weights, base_score=s0)
        expected_len = 5
        if len(shift_scores) == expected_len:
            min5 = min(shift_scores)
            if min5 >= 0.90 or (min5 >= 0.70 and ev['supported_color']):
                if ev['mottled'] and not ev['strong_color']:
                    return 'hold', None
                return 'seen', (p0, s0)

    if ev['supported_color'] and s0 >= 0.25:
        return 'hold', None
    return 'none', None
