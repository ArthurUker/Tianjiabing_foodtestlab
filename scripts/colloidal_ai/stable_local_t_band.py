"""Verify a supplementary T detection across nearby automatic crops in original coordinates."""
import cv2
import numpy as np


def stable_local_t(reader, image, quad, project, window, meta, native):
    reference = reader.local_t_band(window, meta, native, reader.local_t_weights)
    if reference is None:
        return None
    quad = np.asarray(quad)
    across = ((quad[1]-quad[0])+(quad[2]-quad[3]))/2
    along = ((quad[3]-quad[0])+(quad[2]-quad[1]))/2
    to_base = np.linalg.inv(np.array(meta['full_to_source']))
    for dx,dy in ((-.07,0),(.07,0),(0,-.025),(0,.025)):
        try:
            measurement, patch, view = reader.measure(image, quad+dx*across+dy*along, project)
            match = reader.local_t_band(patch, view, measurement, reader.local_t_weights)
        except (ValueError, cv2.error):
            return None
        if match is None:
            return None
        # Compare both centers in the base window, allowing perspective.
        transform = to_base @ np.asarray(view['full_to_source'])
        anchor = np.array([(view['sampled_width']-1)/2,match[0]*(view['sampled_height']-1),1])
        coordinate = transform @ anchor
        if abs(coordinate[2]) < 1e-10:
            return None
        position = coordinate[1]/coordinate[2]/(meta['sampled_height']-1)
        if not np.isfinite(position) or abs(position-reference[0]) > .025:
            return None
    return reference
