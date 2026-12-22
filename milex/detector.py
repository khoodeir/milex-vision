"""YOLOX (Apache-2.0) on ONNX Runtime."""

from __future__ import annotations

import hashlib
import os
import urllib.request
from pathlib import Path

import cv2
import numpy as np

BASE = "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/"
MODELS = {
    "yolox_s": {"size": 640, "sha256": "c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063"},
    "yolox_m": {"size": 640, "sha256": "21ff6cfdeb53b013bac2249599e55f00bff3cfdfdab37ed7a4620818c1d15b3f"},
    "yolox_tiny": {"size": 416, "sha256": "427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7"},
}
PERSON, CHAIR, TABLE = 0, 56, 60
TABLEWARE = set(range(39, 56))   # bottles, glasses, cups, cutlery, bowls and food
WANTED = np.array(sorted({PERSON, TABLE} | TABLEWARE))


def ensure_model(name: str, folder: Path) -> Path:
    path = folder / f"{name}.onnx"
    if path.exists():
        return path
    folder.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".part")
    urllib.request.urlretrieve(BASE + path.name, tmp)
    if hashlib.sha256(tmp.read_bytes()).hexdigest() != MODELS[name]["sha256"]:
        tmp.unlink()
        raise RuntimeError(f"checksum mismatch for {path.name}")
    tmp.replace(path)
    return path


class Detector:
    def __init__(self, name: str, folder: Path):
        import onnxruntime as ort

        self.name = name
        self.size = MODELS[name]["size"]
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, (os.cpu_count() or 2) // 2)
        available = ort.get_available_providers()
        gpu = [p for p in ("CUDAExecutionProvider", "DmlExecutionProvider") if p in available]
        if "DmlExecutionProvider" in gpu:
            opts.enable_mem_pattern = False
        self.session = ort.InferenceSession(
            str(ensure_model(name, folder)), opts, providers=gpu + ["CPUExecutionProvider"]
        )
        self.provider = self.session.get_providers()[0].replace("ExecutionProvider", "")
        self.input = self.session.get_inputs()[0].name
        grids, strides = [], []
        for s in (8, 16, 32):
            n = self.size // s
            yv, xv = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
            grids.append(np.stack((xv, yv), 2).reshape(-1, 2))
            strides.append(np.full((n * n, 1), s))
        self.grid = np.concatenate(grids).astype(np.float32)
        self.stride = np.concatenate(strides).astype(np.float32)

    def __call__(self, frame):
        """Returns (classes, scores, boxes xyxy in pixels)."""
        h, w = frame.shape[:2]
        r = min(self.size / h, self.size / w)
        canvas = np.full((self.size, self.size, 3), 114, np.uint8)
        nh, nw = int(h * r), int(w * r)
        canvas[:nh, :nw] = cv2.resize(frame, (nw, nh), interpolation=cv2.INTER_LINEAR)
        blob = canvas.transpose(2, 0, 1)[None].astype(np.float32)
        out = self.session.run(None, {self.input: blob})[0][0]

        scores = out[:, 4:5] * out[:, 5 + WANTED]
        best = scores.argmax(1)
        conf = scores[np.arange(len(best)), best]
        cls = WANTED[best]
        keep = conf >= np.where(cls == PERSON, 0.15, 0.25)
        cls, conf, out = cls[keep], conf[keep], out[keep]
        xy = (out[:, :2] + self.grid[keep]) * self.stride[keep]
        wh = np.exp(out[:, 2:4]) * self.stride[keep]
        boxes = np.concatenate((xy - wh / 2, xy + wh / 2), 1) / r
        boxes[:, 0::2] = boxes[:, 0::2].clip(0, w)
        boxes[:, 1::2] = boxes[:, 1::2].clip(0, h)
        if not len(cls):
            return cls, conf, boxes
        xywh = np.concatenate((boxes[:, :2], boxes[:, 2:] - boxes[:, :2]), 1)
        idx = cv2.dnn.NMSBoxesBatched(xywh.tolist(), conf.tolist(), cls.tolist(), 0.1, 0.5)
        idx = np.asarray(idx, int).reshape(-1)
        return cls[idx], conf[idx], boxes[idx]
