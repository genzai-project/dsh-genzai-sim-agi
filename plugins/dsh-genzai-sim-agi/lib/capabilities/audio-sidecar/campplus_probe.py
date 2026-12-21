# -*- coding: utf-8 -*-
"""P76-S4 dependency/inference probe for CAM++ ONNX speaker embedding model (offline, zero network).
This only checks that onnxruntime can load the model and run one forward pass on a synthetic feature tensor;
it does NOT claim speaker-diarization capability. Prints one JSON line.
"""
import argparse
import json
import sys


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    args = ap.parse_args()
    try:
        import numpy as np
        import onnxruntime as ort
    except Exception as e:  # noqa: BLE001
        emit({"ok": False, "code": "SIDECAR_IMPORT_FAILED", "error": "缺 onnxruntime/numpy：" + type(e).__name__})
        return 0
    try:
        so = ort.SessionOptions()
        so.intra_op_num_threads = 2
        sess = ort.InferenceSession(args.model, sess_options=so, providers=["CPUExecutionProvider"])
        inputs = sess.get_inputs()
        feed = {}
        for i in inputs:
            shape = []
            for d in i.shape:
                if isinstance(d, int) and d > 0:
                    shape.append(d)
                else:
                    # dynamic dims: batch=1, time=200 frames, feature dim from model input
                    shape.append(1 if len(shape) == 0 else 200)
            feed[i.name] = np.zeros(tuple(shape), dtype=np.float32)
        out = sess.run(None, feed)
        shapes = [list(np.asarray(o).shape) for o in out]
        dim = int(np.asarray(out[0]).reshape(-1).shape[0]) if out else 0
        emit({"ok": True, "inputs": [i.name for i in inputs], "outputs": [o.name for o in sess.get_outputs()], "inputShapes": [list(map(lambda x: x if isinstance(x, int) else -1, i.shape)) for i in inputs], "outputShapes": shapes, "embeddingDim": dim, "note": "仅推理形状探活（合成零特征），未验说话人识别准确度"})
    except Exception as e:  # noqa: BLE001
        emit({"ok": False, "code": "CAMPP_SIDECAR_FAILED", "error": "CAM++ ONNX 推理探活失败：" + type(e).__name__})
    return 0


if __name__ == "__main__":
    sys.exit(main())
