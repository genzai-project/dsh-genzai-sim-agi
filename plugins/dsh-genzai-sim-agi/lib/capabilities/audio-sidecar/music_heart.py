# -*- coding: utf-8 -*-
"""P76-S4 local sidecar: HeartTranscriptor (Whisper architecture) music lyrics transcription, offline local weights only.
Usage: python music_heart.py --model <dir> --audio <16k mono wav> [--device auto|cpu|cuda] [--max-new-tokens N]
Prints one JSON line: {ok:true,lyrics} or {ok:false,code,error}. No timestamps are fabricated (model config uses notimestamps).
"""
import argparse
import json
import os
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--audio", required=True)
    ap.add_argument("--device", default="auto")
    # Whisper 最大解码长度 448，含 4 个强制起始 token；默认必须留余量，否则 model.generate 会抛 ValueError。
    ap.add_argument("--max-new-tokens", type=int, default=400)
    args = ap.parse_args()
    try:
        import numpy as np
        import soundfile as sf
        import torch
        from transformers import WhisperForConditionalGeneration, WhisperProcessor
    except Exception as e:  # noqa: BLE001
        emit({"ok": False, "code": "SIDECAR_IMPORT_FAILED", "error": "隔离 venv 缺 torch/transformers/soundfile：" + type(e).__name__})
        return 0
    try:
        if not os.path.isdir(args.model) or not os.path.isfile(args.audio):
            emit({"ok": False, "code": "INPUT_MISSING", "error": "模型目录或音频文件不存在"})
            return 0
        device = "cpu" if args.device == "cpu" else ("cuda" if (args.device == "cuda" or args.device == "auto") and torch.cuda.is_available() else "cpu")
        dtype = torch.float16 if device == "cuda" else torch.float32
        processor = WhisperProcessor.from_pretrained(args.model, local_files_only=True)
        model = WhisperForConditionalGeneration.from_pretrained(args.model, local_files_only=True, torch_dtype=dtype, low_cpu_mem_usage=True)
        model = model.to(device).eval()
        data, sr = sf.read(args.audio, dtype="float32", always_2d=True)
        mono = data.mean(axis=1)
        if sr != 16000 and len(mono) > 0:
            n = int(round(len(mono) * 16000 / float(sr)))
            mono = np.interp(np.linspace(0, 1, n, endpoint=False), np.linspace(0, 1, len(mono), endpoint=False), mono).astype("float32")
        # Whisper encoder takes at most 30s per chunk; split longer audio with 1s overlap-free windows, join lyrics.
        pieces = []
        chunk_sec = 30
        step = int(16000 * chunk_sec)
        if len(mono) == 0:
            emit({"ok": False, "code": "AUDIO_EMPTY", "error": "音频为空"})
            return 0
        for start in range(0, len(mono), step):
            clip = mono[start:start + step]
            if len(clip) < 1600:
                continue
            feats = processor(clip, sampling_rate=16000, return_tensors="pt").input_features.to(device=device, dtype=dtype)
            with torch.no_grad():
                ids = model.generate(feats, max_new_tokens=int(args.max_new_tokens))
            txt = processor.batch_decode(ids, skip_special_tokens=True)[0].strip()
            if txt:
                pieces.append(txt)
        lyrics = "\n".join(pieces).strip()
        if not lyrics:
            emit({"ok": False, "code": "EMPTY_OUTPUT", "error": "音乐转写模型没有输出歌词文本"})
            return 0
        emit({"ok": True, "lyrics": lyrics, "segments": []})
    except MemoryError:
        emit({"ok": False, "code": "OUT_OF_MEMORY", "error": "本地音乐转写模型内存不足"})
    except Exception as e:  # noqa: BLE001
        import traceback
        traceback.print_exc(file=sys.stderr)
        emit({"ok": False, "code": "HEART_SIDECAR_FAILED", "error": "本地音乐转写模型运行失败：" + type(e).__name__})
    return 0


if __name__ == "__main__":
    sys.exit(main())
