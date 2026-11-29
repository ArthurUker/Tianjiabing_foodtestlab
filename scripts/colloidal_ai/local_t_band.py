"""Local transverse band evidence in an automatically oriented native-pixel window."""
import numpy as np
from scipy.ndimage import gaussian_filter1d


SCALES = (.008, .016, .027)


def band_profile(window, meta):
    # Rows cross the strip, columns run along it. Five lanes distinguish a band
    # spanning the window from a spot, a shadow edge or a printed character.
    lanes = np.stack([np.median(part, axis=0) for part in np.array_split(window, 5)])
    green = lanes[:, :, 1]
    red_excess = lanes[:, :, 2] - green
    length = green.shape[1]
    offset = np.arange(length)
    positions = (meta['trim_y'] + offset) / (meta['sampled_height'] - 1)
    columns = []
    for fraction in SCALES:
        sigma = max(.65, fraction * length)
        step = max(2, round(3.5 * sigma))
        before = np.maximum(0, offset - step)
        after = np.minimum(length - 1, offset + step)
        for band in (-green, red_excess):
            smooth = gaussian_filter1d(band, sigma, axis=1)
            # Require a local maximum against both neighbouring backgrounds.
            contrast = smooth - np.maximum(smooth[:, before], smooth[:, after])
            noise = max(.75, np.median(np.abs(band - gaussian_filter1d(band, 1, axis=1))) * 1.4826)
            columns.extend(np.arcsinh(np.quantile(contrast, [.25, .5], axis=0) / noise))
    return positions, np.stack(columns, axis=1)


def scores(features, weights):
    logits = np.clip((features - weights['mean']) / weights['scale'], -8, 8) @ weights['coef'] + weights['intercept']
    return 1 / (1 + np.exp(-np.clip(logits, -50, 50)))


def confirmed_local_t(window, meta, native, weights):
    fitted = native.get('positions_quad') or []
    if (len(fitted) != 2 or native.get('c_present') is not True or native.get('t_present') is not True
            or native.get('decision_quality') != 'measurable'
            or (native.get('acquisition_quality') or {}).get('status') != 'passed'
            or min(window.shape[:2]) < 5):
        return None
    positions, features = band_profile(window, meta)
    candidates = np.flatnonzero((positions >= .52) & (positions <= .90) & (abs(positions-fitted[1]) <= .035))
    if not candidates.size:
        return None
    strength = scores(features[candidates], weights)
    best = int(np.argmax(strength))
    if strength[best] < weights['threshold']:
        return None
    return float(positions[candidates[best]]), float(strength[best])
