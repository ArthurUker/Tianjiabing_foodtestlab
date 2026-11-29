"""Recognize two independent triplex layouts without changing the prediction."""

import numpy as np

from delivery_relations import pair_direction


def long_axes(polygons):
    corners = np.asarray(polygons, dtype=float)
    edges = np.roll(corners, -1, axis=1) - corners
    sizes = np.linalg.norm(edges, axis=2)
    longest = sizes.argmax(axis=1)
    lengths = sizes[np.arange(len(corners)), longest]
    if not np.isfinite(corners).all() or np.any(sizes <= 0):
        return None
    return corners.mean(axis=1), edges[np.arange(len(corners)), longest] / lengths[:, None], lengths


def two_triplex_layouts(geometry):
    """Require two separated clusters and six distinct axial window/well pairs."""
    windows, wells = geometry['windows'], geometry['wells']
    if len(windows) != 6 or not 6 <= len(wells) <= 12:
        return None
    shape = long_axes(windows)
    if shape is None:
        return None
    centers, axes, lengths = shape
    aligned = np.einsum('ij,j->i', axes, axes[0])
    if np.min(abs(aligned)) < .93 or lengths.max() > 1.35 * lengths.min():
        return None
    mean_axis = (axes * np.sign(aligned)[:, None]).mean(axis=0)
    cross = np.array([mean_axis[1], -mean_axis[0]]) / np.linalg.norm(mean_axis)
    locations = centers @ cross
    ordered = np.argsort(locations)
    gaps = np.diff(locations[ordered])
    within = gaps[[0, 1, 3, 4]]
    if (gaps[2] < max(.75 * np.median(lengths), 1.4 * within.max())
            or within.min() <= 0 or within.max() > 1.45 * within.min()):
        return None
    pairings = []
    for group in (ordered[:3], ordered[3:]):
        arrangement = pair_direction([dict(polygon=windows[i], score=1.) for i in group],
                                    [dict(polygon=w, score=1.) for w in wells])
        if arrangement['status'] != 'verified_from_well_geometry':
            return None
        pairings.append(dict(window_indices=group.tolist(), well_indices=arrangement['well_indices']))
    if len({i for group in pairings for i in group['well_indices']}) != 6:
        return None
    return dict(layouts=pairings, intergroup_gap_over_spacing=round(float(gaps[2] / np.median(within)), 3))


def retake_guidance(result):
    status = result['status']
    if status == 'direction_or_structure_unverified':
        evidence = two_triplex_layouts(result['geometry'])
        if evidence:
            return dict(code='separated_triplex_layouts', message='疑似拍到了两张三联检测卡，请每次只拍一张。', evidence=evidence)
    elif status == 'key_regions_unverified':
        if (result.get('key_regions') or {}).get('reason') == 'membrane_too_narrow_in_original':
            return dict(code='membrane_too_narrow_in_original', message='检测卡距离过远，请靠近并对焦检测窗后重拍。')
    elif status == 'multiple_cards':
        return dict(code='competing_card_candidates', message='画面中有多个疑似卡体，请只保留一张检测卡后重拍。')
    return None
