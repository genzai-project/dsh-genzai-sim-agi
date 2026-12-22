# -*- coding: utf-8 -*-
"""P76-S4 local sidecar: MOSS-Transcribe-Diarize (offline, local weights only).
Usage: python moss_diarize.py --model <dir> --audio <16k mono wav> [--device auto|cpu|cuda] [--max-new-tokens N]
Prints exactly one JSON line on stdout: {ok:true,text,segments:[{startMs,endMs,text,speaker}]} or {ok:false,code,error}.
Never downloads weights (local_files_only / offline env). Errors are classified, no stack traces with secrets.
"""
import argparse
import json
import os
import re
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

DEFAULT_PROMPT = (
    "请将音频转写为文本，每一段需以起始时间戳和说话人编号（[S01]、[S02]、[S03]…）开头，"
    "正文为对应的语音内容，并在段末标注结束时间戳，以清晰标明该段语音范围。"
)


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_audio(path, target_sr=16000):
    import numpy as np
    import soundfile as sf
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    mono = data.mean(axis=1)
    if sr != target_sr and len(mono) > 0:
        n = int(round(len(mono) * target_sr / float(sr)))
        x_old = np.linspace(0.0, 1.0, num=len(mono), endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=n, endpoint=False)
        mono = np.interp(x_new, x_old, mono).astype("float32")
    return mono


def parse_transcript(text):
    """Parse canonical `[0.48][S01]text[1.66][12.26][S02]...` output into segments."""
    segments = []
    cur = None
    pos = 0
    for m in re.finditer(r"\[([^\[\]]+)\]", text or ""):
        chunk = text[pos:m.start()]
        tag = m.group(1).strip()
        pos = m.end()
        if cur is not None and chunk:
            cur["text"] += chunk
        if re.fullmatch(r"S\d+", tag, flags=re.I):
            if cur is None or cur.get("speaker"):
                if cur is not None:
                    segments.append(cur)
                cur = {"startMs": 0, "endMs": 0, "text": "", "speaker": tag.upper()}
            else:
                cur["speaker"] = tag.upper()
            continue
        if re.fullmatch(r"\d+(?:\.\d+)?", tag):
            sec = float(tag)
            if cur is None:
                cur = {"startMs": int(round(sec * 1000)), "endMs": 0, "text": "", "speaker": ""}
            elif cur.get("endMs", 0) == 0 and not cur.get("speaker"):
                cur["startMs"] = int(round(sec * 1000))
            else:
                cur["endMs"] = int(round(sec * 1000))
                segments.append(cur)
                cur = None
    tail = (text or "")[pos:]
    if cur is not None:
        if tail.strip():
            cur["text"] += tail
        segments.append(cur)
    out = []
    for s in segments:
        body = re.sub(r"\[[^\[\]]+\]", "", s.get("text", "")).strip()
        if not body:
            continue
        start = max(0, int(s.get("startMs") or 0))
        end = max(start, int(s.get("endMs") or 0))
        item = {"startMs": start, "endMs": end, "text": body}
        if s.get("speaker"):
            item["speaker"] = s["speaker"]
        out.append(item)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--audio", required=True)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--max-new-tokens", type=int, default=1024)
    ap.add_argument("--prompt", default=DEFAULT_PROMPT)
    args = ap.parse_args()

    try:
        import torch
        from transformers import AutoModelForCausalLM, AutoProcessor
    except Exception as e:  # noqa: BLE001
        emit({"ok": False, "code": "SIDECAR_IMPORT_FAILED", "error": "隔离 venv 缺 torch/transformers/soundfile：" + type(e).__name__})
        return 0

    # P80-S5：模型 remote code 依赖较新 transformers 的 torch_compilable_check（4.57.6 没有）。
    # 缺它时给出可诊断的失败码，而不是让加载阶段抛一个看不出原因的 ImportError；升级 transformers 属装包，需主人批准。
    try:
        from transformers.utils import torch_compilable_check  # noqa: F401
    except Exception:  # noqa: BLE001
        import transformers

        emit({
            "ok": False,
            "code": "SIDECAR_TRANSFORMERS_TOO_OLD",
            "error": "隔离 venv 的 transformers " + str(getattr(transformers, "__version__", "?"))
            + " 缺 torch_compilable_check：MOSS remote code 需要更新版本的 transformers；升级属装包，未擅自执行",
        })
        return 0

    try:
        if not os.path.isdir(args.model) or not os.path.isfile(args.audio):
            emit({"ok": False, "code": "INPUT_MISSING", "error": "模型目录或音频文件不存在"})
            return 0
        device = "cpu" if args.device == "cpu" else ("cuda" if (args.device == "cuda" or args.device == "auto") and torch.cuda.is_available() else "cpu")
        dtype = torch.bfloat16 if device == "cuda" else torch.float32
        model = AutoModelForCausalLM.from_pretrained(
            args.model, trust_remote_code=True, dtype="auto", attn_implementation="sdpa", local_files_only=True
        )
        model = model.to(dtype=dtype).to(device).eval()
        # transformers 4.57 的 Qwen2 tokenizer 要求 extra_special_tokens 为 dict，而模型 tokenizer_config.json 里是 list；
        # 只在本进程传入等价 dict 覆盖（不改模型目录/不写权重），升级 transformers 后可去掉此兼容。
        extra_special = {"<|audio_start|>": "<|audio_start|>", "<|audio_end|>": "<|audio_end|>", "<|audio_pad|>": "<|audio_pad|>"}
        try:
            processor = AutoProcessor.from_pretrained(args.model, trust_remote_code=True, local_files_only=True, extra_special_tokens=extra_special)
        except TypeError:
            processor = AutoProcessor.from_pretrained(args.model, trust_remote_code=True, local_files_only=True)
        wav = load_audio(args.audio, 16000)
        if wav.size < 1600:
            emit({"ok": False, "code": "AUDIO_TOO_SHORT", "error": "音频太短（<0.1s）"})
            return 0
        messages = [{"role": "user", "content": [{"type": "audio"}, {"type": "text", "text": args.prompt}]}]
        text = processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        inputs = processor(text=text, audio=[wav], return_tensors="pt")
        moved = {}
        for k, v in inputs.items():
            if hasattr(v, "to"):
                moved[k] = v.to(device)
            else:
                moved[k] = v
        if "input_features" in moved:
            moved["input_features"] = moved["input_features"].to(dtype)
        with torch.no_grad():
            ids = model.generate(**moved, max_new_tokens=int(args.max_new_tokens), do_sample=False)
        prompt_len = int(moved["input_ids"].shape[1])
        out = processor.tokenizer.decode(ids[0][prompt_len:], skip_special_tokens=True)
        segs = parse_transcript(out)
        plain = "".join(s["text"] for s in segs).strip() if segs else re.sub(r"\[[^\[\]]+\]", "", out or "").strip()
        if not plain:
            emit({"ok": False, "code": "EMPTY_OUTPUT", "error": "模型没有输出可解析的转写文本"})
            return 0
        emit({"ok": True, "text": plain, "segments": segs, "rawFormat": "moss_timestamp_speaker_tags" if segs else "plain"})
    except MemoryError:
        emit({"ok": False, "code": "OUT_OF_MEMORY", "error": "本地分人模型内存不足"})
    except Exception as e:  # noqa: BLE001
        # 带上异常文本（截断、去换行）：否则只剩一个类型名，排查要重跑一遍才知道是权限/路径/版本问题。
        detail = " ".join(str(e).split())[:160]
        emit({"ok": False, "code": "MOSS_SIDECAR_FAILED", "error": "本地分人模型运行失败：" + type(e).__name__ + (("：" + detail) if detail else "")})
    return 0


if __name__ == "__main__":
    sys.exit(main())
