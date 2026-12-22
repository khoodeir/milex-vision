"""Pure geometry helpers. Zones are polygons in normalised [0,1] image coordinates."""

from __future__ import annotations

import cv2
import numpy as np


def scale_polygon(poly, factor: float) -> np.ndarray:
    p = np.asarray(poly, np.float32)
    c = p.mean(axis=0)
    return c + (p - c) * factor


def overlap(box, poly, top: float = 0.4) -> float:
    """Share of the lower part of a person box lying inside the polygon.

    Feet are normally hidden behind the table, so a single foot point is
    unreliable. A 5x5 grid over the lower body is far more forgiving.
    """
    x1, y1, x2, y2 = box
    contour = np.asarray(poly, np.float32).reshape(-1, 1, 2)
    y0 = y1 + (y2 - y1) * top
    inside = 0
    for fx in (0.1, 0.3, 0.5, 0.7, 0.9):
        for fy in (0.1, 0.3, 0.5, 0.7, 0.9):
            pt = (float(x1 + (x2 - x1) * fx), float(y0 + (y2 - y0) * fy))
            inside += cv2.pointPolygonTest(contour, pt, False) >= 0
    return inside / 25


def polygon_overlap(a, b) -> float:
    """Intersection over the smaller area, for convex-ish polygons."""
    ha = cv2.convexHull(np.asarray(a, np.float32))
    hb = cv2.convexHull(np.asarray(b, np.float32))
    smaller = min(cv2.contourArea(ha), cv2.contourArea(hb))
    if smaller <= 0:
        return 0.0
    area, _ = cv2.intersectConvexConvex(ha, hb)
    return float(area / smaller)


def floor_matrix(calibration):
    """Homography from normalised image points to floor metres, or None."""
    if not calibration or len(calibration.get("image", [])) < 4:
        return None
    src = np.asarray(calibration["image"], np.float64)
    dst = np.asarray(calibration["floor"], np.float64)
    if src.shape != dst.shape:
        return None
    h, _ = cv2.findHomography(src, dst, 0)
    if h is None or not np.isfinite(h).all() or abs(np.linalg.det(h)) < 1e-9:
        return None
    return h


def to_floor(matrix, point):
    v = matrix @ np.array([point[0], point[1], 1.0])
    if abs(v[2]) < 1e-9:
        return None
    return float(v[0] / v[2]), float(v[1] / v[2])


def ground_anchor(poly) -> np.ndarray:
    """Where a table touches the floor. A zone also covers the table's height,
    so its plain centroid projects too far away from the camera."""
    p = np.asarray(poly, float)
    x, y = p.mean(axis=0)
    return np.array([x, y + 0.15 * (p[:, 1].max() - p[:, 1].min())])
