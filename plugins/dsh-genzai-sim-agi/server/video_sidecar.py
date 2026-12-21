# coding=utf-8
# P53-R2：视频 Python 边车（只绑回环 + token）。
#
# 只做四件事：/health（含 warming）、/asr（Qwen3-ASR 0.6B bf16）、/music/tags（librosa）、
# /demucs（按需）/music/clap（可用才开）。模型/环境在 <本机路径>，代码不进模型目录。
#
# 安全：默认 127.0.0.1；所有请求要 token；音频路径必须在允许根内；日志不写 token/音频内容。
# 说明：这是给宿主 `lib/video-sidecar.js`（R5）与 CLI（R3/R7）用的最小服务，不做公网暴露。
import argparse
import base64
import hmac
import json
import os
import re
import subprocess
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VIDEO_ROOT = os.environ.get("GENZAI_VIDEO_ROOT", r"<本机路径>")
# 模型都已落盘：禁止任何在线检查（hf 直连会被重置，Demucs 的 YAML 会卡 2 分钟）。
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
MAX_BODY = 8 * 1024 * 1024  # JSON body，音频优先走路径；base64 只是兜底
DEFAULT_PORT = 8765

_state = {
    "started": time.time(),
    "warming": False,
    "ready": False,
    "error": "",
    "model": None,
    "model_dir": "",
    "demucs": False,
    "librosa": False,
    "clap": False,
    "clap_error": "",
    "last_asr_ms": 0,
    "requests": 0,
}
_lock = threading.Lock()


def log(msg):
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    print(line, flush=True)


def redact(text, token=""):
    s = str(text)
    if token:
        s = s.replace(token, "***")
    s = re.sub(r"(?i)(token|authorization|bearer)\s*[:=]\s*\S+", r"\1=***", s)
    return s


# ── 懒加载 Qwen（bf16 CPU） ────────────────────────────────────────────────
def warm_qwen(model_dir, max_new_tokens=1024):
    _state["warming"] = True
    _state["model_dir"] = model_dir
    try:
        import torch  # noqa: F401
        from qwen_asr import Qwen3ASRModel
        t0 = time.time()
        model = Qwen3ASRModel.from_pretrained(
            model_dir,
            device_map="cpu",
            dtype=torch.bfloat16,
            max_inference_batch_size=1,
            max_new_tokens=max_new_tokens,
            low_cpu_mem_usage=True,
        )
        _state["model"] = model
        # 预热一次短音频：把首次调用的 warm-up 开销挪到 warming 阶段（4s 请求更稳）。
        try:
            import wave
            import tempfile
            fd, warm = tempfile.mkstemp(suffix=".wav", dir=os.path.join(VIDEO_ROOT, "tmp") if os.path.isdir(os.path.join(VIDEO_ROOT, "tmp")) else None)
            os.close(fd)
            with wave.open(warm, "wb") as w:
                w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
                w.writeframes(b"\x00\x00" * 16000)
            model.transcribe([warm], language="Chinese")
            try:
                os.remove(warm)
            except OSError:
                pass
        except Exception as error:  # noqa: BLE001
            log("qwen warmup skipped: " + redact(str(error)))
        _state["ready"] = True
        _state["error"] = ""
        log(f"qwen ready in {time.time() - t0:.1f}s (bf16 cpu)")
    except Exception as error:  # noqa: BLE001
        _state["error"] = f"{type(error).__name__}: {error}"
        _state["ready"] = False
        log("qwen load failed: " + redact(str(error)))
    finally:
        _state["warming"] = False


def wait_ready(timeout):
    deadline = time.time() + max(1, timeout)
    while time.time() < deadline:
        if _state["ready"]:
            return True
        if not _state["warming"] and _state["error"]:
            return False
        time.sleep(0.2)
    return _state["ready"]


def transcribe_qwen(wav_path, language=None):
    model = _state.get("model")
    if model is None:
        return {"ok": False, "code": "ASR_LOCAL_FAILED", "error": _state.get("error") or "Qwen 未就绪"}
    t0 = time.time()
    out = model.transcribe([wav_path], language=language)
    item = out[0] if out else None
    text = getattr(item, "text", "") if item is not None else ""
    lang = getattr(item, "language", "") if item is not None else ""
    return {"ok": True, "text": text, "lang": lang, "segments": [{"start": 0, "end": 0, "text": text}],
            "ms": int((time.time() - t0) * 1000), "provider": "qwen3-asr-0.6b-bf16"}


# ── 路径守门 ──────────────────────────────────────────────────────────────
def inside_roots(path, roots):
    try:
        real = os.path.realpath(path)
    except OSError:
        return False
    for root in roots:
        try:
            base = os.path.realpath(root)
        except OSError:
            continue
        if real == base or real.startswith(base + os.sep):
            return True
    return False


# ── 音乐 ──────────────────────────────────────────────────────────────────
def music_tags(wav_path):
    import numpy as np
    import librosa
    y, sr = librosa.load(wav_path, sr=22050, mono=True)
    try:
        tempo = librosa.feature.tempo(y=y, sr=sr)
    except AttributeError:
        tempo = librosa.beat.tempo(y=y, sr=sr)
    tempo = float(tempo[0]) if hasattr(tempo, "__len__") else float(tempo)
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr).mean(axis=1)
    names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
    rms = float(np.sqrt(np.mean(y ** 2)))
    stft = np.abs(librosa.stft(y))
    freqs = librosa.fft_frequencies(sr=sr)
    band = (freqs >= 300) & (freqs <= 3400)
    voice = float(stft[band].sum() / (stft.sum() + 1e-9))
    return {
        "bpm": round(tempo, 1),
        "key": names[int(np.argmax(chroma))],
        "loudness": round(float(20 * np.log10(rms + 1e-9)), 1),
        "voice": round(voice, 3),
        "duration": round(float(len(y) / sr), 2),
    }


_clap_lock = threading.Lock()
# P54-R14：transformers 原生 CLAP（ClapModel/ClapProcessor）优先；laion-clap 只在 native
# 目录缺失/加载失败时 fallback。两个全局都在失败时清空，下一次请求会重新加载。
_clap_native = None  # (model, processor, load_sec)
_clap_laion = None

CLAP_NATIVE_DIR = os.path.join(VIDEO_ROOT, "models", "clap-native")
CLAP_NATIVE_FILES = ("pytorch_model.bin", "config.json", "preprocessor_config.json", "tokenizer.json")
CLAP_LEGACY_CKPT = os.path.join(VIDEO_ROOT, "models", "clap", "630k-audioset-best.pt")
DEFAULT_CLAP_LABELS = ["温柔", "激烈", "钢琴", "电子", "悲伤", "欢快", "摇滚", "安静"]


def _file_ok(path):
    try:
        return os.path.isfile(path) and os.path.getsize(path) > 0
    except OSError:
        return False


def clap_native_ready():
    """native 目录是否齐全（不 import torch/transformers）。"""
    return all(_file_ok(os.path.join(CLAP_NATIVE_DIR, name)) for name in CLAP_NATIVE_FILES)


def clap_native_available():
    import importlib.util
    return clap_native_ready() and bool(importlib.util.find_spec("torch")) and bool(importlib.util.find_spec("transformers"))


def clap_legacy_available():
    import importlib.util
    return (bool(importlib.util.find_spec("laion_clap"))
            and bool(importlib.util.find_spec("torchvision"))
            and _file_ok(CLAP_LEGACY_CKPT))


def clap_available():
    # 只做 find_spec/文件检查，不 import heavy 模块（laion_clap 会解析 sys.argv）。
    return clap_native_available() or clap_legacy_available()


def clap_kind():
    if clap_native_ready():
        return "native"
    if clap_legacy_available():
        return "laion"
    return ""


def _clear_clap_native(reason):
    global _clap_native
    _clap_native = None
    _state["clap_error"] = redact(reason)[:300]
    log("clap native cleared: " + redact(reason))


def _clap_native_labels(wav_path, labels):
    """transformers 原生 CLAP：48kHz 音频特征 × 文本特征余弦相似度。

    注意：unfused 模型的 feature extractor 默认 `truncation="rand_trunc"`，30 秒音频每次
    都会随机截 10 秒，同一首歌两次分数能差 0.1 以上。这里切成固定 10 秒窗口逐段算特征再
    取平均（最后不足 10 秒由 repeatpad 补齐），保证同一输入结果稳定，也能覆盖整段音频。
    """
    import numpy as np
    import librosa
    import torch
    from transformers import ClapModel, ClapProcessor

    global _clap_native
    with _clap_lock:
        if _clap_native is None:
            t0 = time.time()
            model = ClapModel.from_pretrained(CLAP_NATIVE_DIR)
            processor = ClapProcessor.from_pretrained(CLAP_NATIVE_DIR)
            model.eval()
            _clap_native = (model, processor, time.time() - t0)
        model, processor, _load_s = _clap_native
        y, _sr = librosa.load(wav_path, sr=48000, mono=True)
        if y is None or len(y) < 4800:
            return {"ok": False, "code": "CLAP_AUDIO_EMPTY", "error": "音频太短（不足 0.1 秒）"}
        window = 48000 * 10
        chunks = [y[i:i + window] for i in range(0, len(y), window)] or [y]
        with torch.no_grad():
            feats = []
            for chunk in chunks:
                audio_inputs = processor(audio=chunk, sampling_rate=48000, return_tensors="pt")
                feats.append(model.get_audio_features(**audio_inputs))
            audio_features = torch.stack(feats).mean(dim=0)
            text_inputs = processor(text=list(labels), return_tensors="pt", padding=True, truncation=True)
            text_features = model.get_text_features(**text_inputs)
        audio_vec = audio_features / (audio_features.norm(dim=-1, keepdim=True) + 1e-9)
        text_vec = text_features / (text_features.norm(dim=-1, keepdim=True) + 1e-9)
        sims = (text_vec @ audio_vec.T).squeeze(1).detach().cpu().numpy()
    order = np.argsort(-sims)
    return {
        "ok": True,
        "engine": "native",
        "labels": [{"label": labels[i], "score": round(float(sims[i]), 4)} for i in order],
    }


def _clap_laion_labels(wav_path, labels):
    """旧 laion-clap fallback（torch 2.x 下可能失败；失败会清全局，下次可重试）。"""
    import numpy as np
    import librosa

    global _clap_laion
    with _clap_lock:
        _old_argv = sys.argv
        sys.argv = [sys.argv[0]]
        try:
            import laion_clap
        finally:
            sys.argv = _old_argv
        if _clap_laion is None:
            _clap_laion = laion_clap.CLAP_Module(enable_fusion=False)
            _clap_laion.load_ckpt(CLAP_LEGACY_CKPT)
        y, _sr = librosa.load(wav_path, sr=48000, mono=True)
        audio = y[None, :].astype(np.float32)
        emb = _clap_laion.get_audio_embedding_from_data(x=audio, use_tensor=False)
        text_emb = _clap_laion.get_text_embedding(labels, use_tensor=False)
        a = emb[0]
        sims = (text_emb @ a) / ((np.linalg.norm(text_emb, axis=1) * (np.linalg.norm(a) + 1e-9)) + 1e-9)
    order = np.argsort(-sims)
    return {
        "ok": True,
        "engine": "laion",
        "labels": [{"label": labels[i], "score": round(float(sims[i]), 4)} for i in order],
    }


def clap_labels(wav_path, labels=None):
    text = [str(item) for item in (labels or []) if str(item).strip()][:200] or DEFAULT_CLAP_LABELS
    t0 = time.time()
    if clap_native_available():
        try:
            result = _clap_native_labels(wav_path, text)
            result["ms"] = int((time.time() - t0) * 1000)
            _state["clap_error"] = ""
            return result
        except Exception as error:  # noqa: BLE001
            _clear_clap_native(f"{type(error).__name__}: {error}")
    if clap_legacy_available():
        try:
            result = _clap_laion_labels(wav_path, text)
            result["ms"] = int((time.time() - t0) * 1000)
            return result
        except Exception as error:  # noqa: BLE001
            global _clap_laion
            _clap_laion = None
            _state["clap_error"] = redact(str(error))[:300]
            log("clap laion failed: " + redact(str(error)))
            return {"ok": False, "code": "CLAP_FAILED", "error": redact(str(error))[:300],
                    "hint": "native 与旧 laion-clap 都失败；看边车日志"}
    if clap_native_ready() and not clap_native_available():
        return {"ok": False, "code": "CLAP_UNAVAILABLE",
                "error": "transformers/torch 未装（native CLAP 需要它们）",
                "hint": "装 asr 依赖（install-video-env.mjs）或只保留 BPM/调性标签"}
    return {"ok": False, "code": "CLAP_CKPT_MISSING",
            "error": "native CLAP 权重未下载（约 586MB）",
            "hint": "运行 install-video-env.mjs --only music --with-clap-model"}


# ── HTTP ──────────────────────────────────────────────────────────────────
class Handler(BaseHTTPRequestHandler):
    server_version = "GENZAIVideoSidecar/1.0"
    token = ""
    roots = []
    log_file = ""
    timeout_sec = 180

    def log_message(self, fmt, *args):
        pass  # 自己记录，默认 stderr 不写

    def _write(self, code, payload, extra=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        auth = self.headers.get("Authorization", "")
        got = ""
        if auth.lower().startswith("bearer "):
            got = auth[7:].strip()
        if not got:
            got = self.headers.get("X-Video-Token", "").strip()
        if not self.token or not got:
            return False
        return hmac.compare_digest(got, self.token)

    def _json_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > MAX_BODY:
            raise ValueError(f"body 太大（{length} > {MAX_BODY}）")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            if not self._authorized():
                return self._write(401, {"ok": False, "code": "SIDECAR_TOKEN_REQUIRED", "error": "缺少/错误 token"})
            with _lock:
                state = dict(_state)
            return self._write(200, {
                "ok": True,
                "pid": os.getpid(),
                "uptimeSec": round(time.time() - state["started"], 1),
                "asr": {"provider": "qwen", "model": "Qwen3-ASR-0.6B", "ready": state["ready"],
                        "warming": state["warming"], "error": state["error"]},
                "demucs": {"ready": state["demucs"]},
                "music": {"librosa": state["librosa"], "clap": state["clap"], "clapError": state["clap_error"],
                          "clapKind": clap_kind(), "clapNative": clap_native_ready(),
                          "clapCheckpoint": clap_native_ready() or _file_ok(CLAP_LEGACY_CKPT)},
                "gpu": {"used": 0, "note": "ASR 固定 CPU（0 显存）"},
            })
        return self._write(404, {"ok": False, "code": "NOT_FOUND"})

    def do_POST(self):  # noqa: N802
        if not self._authorized():
            return self._write(401, {"ok": False, "code": "SIDECAR_TOKEN_REQUIRED", "error": "缺少/错误 token"})
        try:
            body = self._json_body()
        except Exception as error:  # noqa: BLE001
            return self._write(400, {"ok": False, "code": "SIDECAR_BAD_BODY", "error": str(error)})
        routes = {
            "/asr": self.handle_asr,
            "/demucs": self.handle_demucs,
            "/music/tags": self.handle_tags,
            "/music/clap": self.handle_clap,
            "/shutdown": self.handle_shutdown,
        }
        fn = routes.get(self.path)
        if not fn:
            return self._write(404, {"ok": False, "code": "NOT_FOUND"})
        try:
            code, payload = fn(body)
            return self._write(code, payload)
        except Exception as error:  # noqa: BLE001
            log("route error " + redact(traceback.format_exc(), self.token))
            return self._write(500, {"ok": False, "code": "SIDECAR_INTERNAL", "error": redact(str(error), self.token)})

    def _wav_path(self, body):
        wav = str(body.get("wav_path") or "")
        if wav:
            if not inside_roots(wav, self.roots):
                return None, (403, {"ok": False, "code": "SIDECAR_PATH_DENIED", "error": "wav_path 不在允许根内"})
            if not os.path.isfile(wav):
                return None, (404, {"ok": False, "code": "SIDECAR_FILE_MISSING", "error": "找不到音频"})
            return wav, None
        b64 = str(body.get("wav_base64") or "")
        if b64:
            raise ValueError("wav_base64 暂不支持，请用 wav_path（宿主负责落临时 wav）")
        raise ValueError("缺少 wav_path")

    def handle_asr(self, body):
        wav, err = self._wav_path(body)
        if err:
            return err
        if not wait_ready(float(body.get("wait_ms", 120000)) / 1000.0):
            return 503, {"ok": False, "code": "ASR_LOCAL_FAILED", "error": _state.get("error") or "Qwen 未就绪"}
        result = transcribe_qwen(wav, body.get("language") or None)
        if result.get("ok"):
            _state["last_asr_ms"] = result.get("ms", 0)
        return (200 if result.get("ok") else 500), result

    def handle_demucs(self, body):
        if not _state.get("demucs"):
            return 503, {"ok": False, "code": "DEMUCS_UNAVAILABLE", "error": "demucs 未安装"}
        wav_path, err = self._wav_path(body)
        if err:
            return err
        out_dir = str(body.get("out_dir") or os.path.join(VIDEO_ROOT, "tmp", "demucs"))
        if not inside_roots(out_dir, self.roots):
            return 403, {"ok": False, "code": "SIDECAR_PATH_DENIED", "error": "out_dir 不在允许根内"}
        os.makedirs(out_dir, exist_ok=True)
        t0 = time.time()
        try:
            global _demucs_model
            try:
                _demucs_model
            except NameError:
                # 离线加载本地 .th（不访问 huggingface；模型只加载一次）。
                os.environ.setdefault("HF_HUB_OFFLINE", "1")
                from demucs.pretrained import get_model
                _demucs_model = get_model("htdemucs")
                _demucs_model.eval()
            from demucs.audio import AudioFile, save_audio
            from demucs.apply import apply_model
            model = _demucs_model
            wav = AudioFile(wav_path).read(streams=0, samplerate=model.samplerate, channels=model.audio_channels)
            ref = wav.mean(0)
            normalized = (wav - ref.mean()) / (ref.std() + 1e-8)
            out = apply_model(model, normalized[None], device="cpu", shifts=1, split=True,
                              overlap=0.25, progress=False)[0]
            out = out * ref.std() + ref.mean()
            vocals = out[model.sources.index("vocals")] if "vocals" in model.sources else None
            if vocals is None:
                return 500, {"ok": False, "code": "DEMUCS_NO_VOCALS", "error": "模型没有 vocals 轨"}
            stem = os.path.splitext(os.path.basename(wav_path))[0]
            target_dir = os.path.join(out_dir, "htdemucs", stem)
            os.makedirs(target_dir, exist_ok=True)
            vocals_path = os.path.join(target_dir, "vocals.wav")
            save_audio(vocals, vocals_path, samplerate=model.samplerate)
            _state["last_demucs_ms"] = int((time.time() - t0) * 1000)
            return 200, {"ok": True, "vocalsPath": vocals_path, "ms": _state["last_demucs_ms"]}
        except Exception as error:  # noqa: BLE001
            log("demucs failed " + redact(traceback.format_exc(), self.token))
            return 500, {"ok": False, "code": "DEMUCS_FAILED", "error": redact(str(error), self.token)}

    def handle_tags(self, body):
        if not _state.get("librosa"):
            return 503, {"ok": False, "code": "MUSIC_UNAVAILABLE", "error": "librosa 未安装"}
        wav, err = self._wav_path(body)
        if err:
            return err
        t0 = time.time()
        tags = music_tags(wav)
        return 200, {"ok": True, **tags, "source": "librosa", "ms": int((time.time() - t0) * 1000)}

    def handle_clap(self, body):
        wav, err = self._wav_path(body)
        if err:
            return err
        labels = body.get("labels")
        result = clap_labels(wav, labels if isinstance(labels, list) else None)
        return (200 if result.get("ok") else 503), result

    def handle_shutdown(self, body):
        log("shutdown requested")
        threading.Thread(target=self.server.shutdown, daemon=True).start()
        return 200, {"ok": True, "pid": os.getpid()}


def parse_args(argv):
    p = argparse.ArgumentParser(description="GENZAI video sidecar")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=DEFAULT_PORT)
    p.add_argument("--token-file", required=True)
    p.add_argument("--token", default="")
    p.add_argument("--log-file", default="")
    p.add_argument("--model-dir", default=os.path.join(VIDEO_ROOT, "models", "qwen3-asr"))
    p.add_argument("--allow-root", action="append", default=[])
    p.add_argument("--no-warm", action="store_true")
    p.add_argument("--threads", type=int, default=0)
    return p.parse_args(argv)


def main(argv=None):
    args = parse_args(argv or sys.argv[1:])
    token = args.token.strip()
    if not token:
        try:
            token = open(args.token_file, "r", encoding="utf-8").read().strip()
        except OSError:
            token = ""
    if not token:
        print("缺少 token（--token 或 --token-file）", file=sys.stderr)
        return 2
    Handler.token = token
    roots = args.allow_root or [VIDEO_ROOT, os.path.join(VIDEO_ROOT, "tmp")]
    Handler.roots = roots
    try:
        import librosa  # noqa: F401
        _state["librosa"] = True
    except Exception as error:  # noqa: BLE001
        _state["librosa"] = False
        log("librosa unavailable: " + redact(str(error)))
    try:
        import demucs  # noqa: F401
        _state["demucs"] = True
    except Exception as error:  # noqa: BLE001
        _state["demucs"] = False
        log("demucs unavailable: " + redact(str(error)))
    try:
        _state["clap"] = clap_available()
        if not _state["clap"]:
            _state["clap_error"] = "CLAP 未就绪（native 权重/transformers 或旧 laion-clap 缺一个）"
    except Exception as error:  # noqa: BLE001
        _state["clap"] = False
        _state["clap_error"] = redact(str(error))
    if not args.no_warm:
        threading.Thread(target=warm_qwen, args=(args.model_dir,), daemon=True).start()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    log(f"sidecar listening on {args.host}:{args.port} pid={os.getpid()} warming={not args.no_warm}")
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
        log("sidecar stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
