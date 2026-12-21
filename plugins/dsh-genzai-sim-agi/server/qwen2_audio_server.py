# coding=utf-8
# P54-R10：Qwen2-Audio 7B 深度听懂边车（只绑回环 + token）。
#
# 只做四件事：/health、/audio/understand（4bit 加载一次、用完空闲卸载）、/unload、/shutdown。
# 默认不常驻：由宿主 `tools/lib/video/qwen-audio.mjs` 在用户打开「深度听懂」后按需 spawn，
# 启动前已申请 voice 显存租约；OOM 只回一次 QWEN_AUDIO_OOM，不自动重试。
#
# 安全：只绑 127.0.0.1；每个请求都要 x-qwen-token；wav 路径必须在允许根内且是 .wav；
# 日志不写 token、不写音频内容、不写完整路径。模型/venv 在 <本机路径>，代码不进模型目录。
import argparse
import gc
import hmac
import json
import os
import re
import sys
import threading
import time
import traceback

MODEL_ID = "Qwen2-Audio-7B-Instruct"
AUDIO_PLACEHOLDER = "<|audio_bos|><|AUDIO|><|audio_eos|>"

_state = {
    "started": time.time(),
    "loaded": False,
    "warming": False,
    "error": "",
    "model": None,
    "processor": None,
    "quant": "",
    "device": "",
    "vram_mib": 0,
    "peak_mib": 0,
    "last_request": 0.0,
    "load_ms": 0,
    "requests": 0,
    "oom": 0,
}
_lock = threading.Lock()
_log_file = ""
_allowed_roots = []


def log(message):
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}"
    try:
        print(line, flush=True)
    except Exception:
        pass
    if _log_file:
        try:
            with open(_log_file, "a", encoding="utf-8") as fh:
                fh.write(line + "\n")
        except OSError:
            pass


def redact(text, token=""):
    s = str(text)
    if token:
        s = s.replace(token, "***")
    s = re.sub(r"(?i)(token|authorization|bearer|x-qwen-token)\s*[:=]\s*\S+", r"\1=***", s)
    return s


def vram_mib():
    try:
        import torch
        if torch.cuda.is_available():
            return int(torch.cuda.memory_allocated() // (1024 * 1024))
    except Exception:
        pass
    return 0


def inside_roots(file_path, roots):
    try:
        real = os.path.realpath(file_path)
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


def _unload_locked():
    _state["model"] = None
    _state["processor"] = None
    _state["loaded"] = False
    _state["device"] = ""
    _state["vram_mib"] = 0
    try:
        gc.collect()
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
    except Exception:
        pass
    log("model unloaded, vram released")


def load_model(model_dir, quant, max_memory_gib):
    _state["warming"] = True
    t0 = time.time()
    try:
        import torch
        from transformers import AutoProcessor, BitsAndBytesConfig, Qwen2AudioForConditionalGeneration

        if not torch.cuda.is_available():
            raise RuntimeError("torch 没有 CUDA（venv-qwen 装的是 CPU 轮子？）")

        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        kwargs = {
            "device_map": "auto",
            "max_memory": {0: f"{int(max_memory_gib)}GiB", "cpu": "24GiB"},
            "low_cpu_mem_usage": True,
            "attn_implementation": "sdpa",
        }
        if quant == "bnb4":
            kwargs["quantization_config"] = BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_compute_dtype=torch.float16,
                bnb_4bit_use_double_quant=True,
            )
        else:
            kwargs["torch_dtype"] = torch.float16
        model = Qwen2AudioForConditionalGeneration.from_pretrained(model_dir, **kwargs)
        processor = AutoProcessor.from_pretrained(model_dir)
        model.eval()
        with _lock:
            _state["model"] = model
            _state["processor"] = processor
            _state["loaded"] = True
            _state["warming"] = False
            _state["error"] = ""
            _state["quant"] = quant
            _state["device"] = "cuda:0"
            _state["load_ms"] = int((time.time() - t0) * 1000)
            _state["vram_mib"] = vram_mib()
            _state["peak_mib"] = max(_state["peak_mib"], _state["vram_mib"])
        log(f"model ready in {_state['load_ms']}ms ({quant}, vram={vram_mib()}MiB)")
    except Exception as error:  # noqa: BLE001
        with _lock:
            _state["warming"] = False
            _state["loaded"] = False
            _state["error"] = redact(f"{type(error).__name__}: {error}")
            _state["model"] = None
            _state["processor"] = None
        log("model load failed: " + redact(str(error)))
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass


def parse_json_reply(text):
    """从模型输出里挤 JSON（可能带 ```json 围栏、前后废话，或把引号转义成 \\"）。失败返回 None。"""
    raw = str(text or "").strip()
    if not raw:
        return None
    fenced = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw, re.S)
    if fenced:
        raw = fenced.group(1)
    # 模型偶尔先把 JSON 再包一层字符串（"{\"emotion\":...}"），先剥一层。
    try:
        outer = json.loads(raw)
        if isinstance(outer, str) and outer.strip():
            raw = outer.strip()
    except Exception:  # noqa: BLE001
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start >= 0 and end > start:
        candidate = raw[start : end + 1]
        for attempt in (candidate, candidate.replace('\\"', '"')):
            try:
                value = json.loads(attempt)
                return value if isinstance(value, dict) else None
            except Exception:  # noqa: BLE001
                continue
    return None


def understand(wav_path, question, from_sec, to_sec, max_new_tokens, token=""):
    with _lock:
        model = _state["model"]
        processor = _state["processor"]
        loaded = _state["loaded"]
    if not loaded or model is None or processor is None:
        return 503, {"ok": False, "code": "QWEN_AUDIO_DOWN", "error": _state.get("error") or "模型还没加载好",
                     "hint": "首次加载较慢；等 /health 的 loaded=true 再试"}
    try:
        import torch
        try:
            import librosa
        except Exception as error:  # noqa: BLE001
            return 503, {"ok": False, "code": "QWEN_AUDIO_DEPS", "error": f"缺 librosa：{error}"}

        sr = int(processor.feature_extractor.sampling_rate)
        duration = max(0.5, float(to_sec) - float(from_sec)) if float(to_sec) > float(from_sec) else None
        audio, _ = librosa.load(wav_path, sr=sr, mono=True, offset=max(0.0, float(from_sec)), duration=duration)

        ask = str(question or "").strip() or (
            "请分析这段音乐：情绪（emotion）、主要乐器（instruments）、流派（genre）、"
            "一段简短描述（description）。只输出 JSON，不要解释。"
        )
        prompt = (
            "只输出一个 JSON 对象，键为 emotion、instruments、genre、description；"
            "emotion 是一个词，instruments/genre 是字符串数组，description 不超过 120 字。"
            f"\n用户问题：{ask}"
        )
        conversation = [
            {"role": "system", "content": "You are a helpful music analysis assistant."},
            {"role": "user", "content": f"{AUDIO_PLACEHOLDER}\n{prompt}"},
        ]
        text = processor.apply_chat_template(conversation, add_generation_prompt=True, tokenize=False)
        inputs = processor(text=text, audios=[audio], return_tensors="pt", padding=True)
        device = next(model.parameters()).device
        input_ids = inputs["input_ids"].to(device)
        model_inputs = {"input_ids": input_ids}
        attention_mask = inputs.get("attention_mask")
        if attention_mask is not None:
            model_inputs["attention_mask"] = attention_mask.to(device)
        features = inputs.get("input_features")
        if features is not None:
            model_inputs["input_features"] = features.to(device, dtype=torch.float16)

        t0 = time.time()
        with torch.inference_mode():
            generated = model.generate(**model_inputs, max_new_tokens=int(max_new_tokens), do_sample=False)
        text_out = processor.batch_decode(generated[:, input_ids.size(1):], skip_special_tokens=True)[0].strip()
        ms = int((time.time() - t0) * 1000)

        parsed = parse_json_reply(text_out) or {}
        emotion = parsed.get("emotion")
        if isinstance(emotion, dict):
            emotion = str(emotion.get("label") or "")
        instruments = parsed.get("instruments")
        genre = parsed.get("genre")
        # 模型偶尔把数组写成单个字符串（"instruments": "钢琴"）；归一成数组，别丢字段。
        if isinstance(instruments, str):
            instruments = [instruments]
        if isinstance(genre, str):
            genre = [genre]
        description = parsed.get("description") or text_out
        result = {
            "ok": True,
            "emotion": {"label": str(emotion).strip(), "score": 0} if str(emotion or "").strip() else None,
            "instruments": [str(item).strip() for item in instruments if str(item).strip()][:12] if isinstance(instruments, list) else [],
            "genre": [str(item).strip() for item in genre if str(item).strip()][:12] if isinstance(genre, list) else [],
            "description": str(description).strip()[:2000],
            "segments": [],
            "ms": ms,
            "model": MODEL_ID,
            "quant": _state.get("quant") or "",
        }
        with _lock:
            _state["last_request"] = time.time()
            _state["requests"] += 1
            _state["vram_mib"] = vram_mib()
            _state["peak_mib"] = max(_state["peak_mib"], _state["vram_mib"])
            result["vramMiB"] = _state["vram_mib"]
        return 200, result
    except Exception as error:  # noqa: BLE001
        text = redact(f"{type(error).__name__}: {error}", token)
        oom = re.search(r"(?i)(CUDA out of memory|OutOfMemoryError|CUBLAS_STATUS_ALLOC_FAILED)", text)
        log("understand failed: " + text[:400])
        if oom:
            with _lock:
                _state["oom"] += 1
                _state["error"] = text
            try:
                import torch
                torch.cuda.empty_cache()
            except Exception:
                pass
            return 500, {"ok": False, "code": "QWEN_AUDIO_OOM", "error": "CUDA out of memory（4bit 也装不下）",
                         "hint": "已退回 CLAP；不要连试第二次"}
        return 500, {"ok": False, "code": "QWEN_AUDIO_FAILED", "error": text[:400],
                     "hint": "看边车日志最后几行"}


def idle_loop(idle_ms):
    while True:
        time.sleep(10)
        with _lock:
            loaded = _state["loaded"]
            last = _state["last_request"] or _state["started"]
        if loaded and (time.time() - last) * 1000 >= idle_ms:
            with _lock:
                if _state["loaded"]:
                    _unload_locked()


def build_app(token, allowed_roots):
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    def authorized(request):
        got = request.headers.get("x-qwen-token", "") or ""
        if not got:
            auth = request.headers.get("authorization", "")
            if auth.lower().startswith("bearer "):
                got = auth[7:].strip()
        if not token or not got:
            return False
        return hmac.compare_digest(got, token)

    @app.middleware("http")
    async def guard(request: Request, call_next):
        if not authorized(request):
            return JSONResponse(status_code=401,
                                content={"ok": False, "code": "QWEN_AUDIO_TOKEN_REQUIRED", "error": "缺少/错误 token"})
        return await call_next(request)

    @app.get("/health")
    def health():
        with _lock:
            body = {
                "ok": True,
                "loaded": _state["loaded"],
                "warming": _state["warming"],
                "model": MODEL_ID,
                "quant": _state["quant"] or "",
                "device": _state["device"] or "",
                "vramMiB": _state["vram_mib"],
                "idleMs": int(max(0, time.time() - (_state["last_request"] or _state["started"])) * 1000),
                "uptimeMs": int((time.time() - _state["started"]) * 1000),
                "loadMs": _state["load_ms"],
                "requests": _state["requests"],
                "oom": _state["oom"],
                "error": _state["error"],
            }
        return JSONResponse(body)

    @app.post("/audio/understand")
    async def audio_understand(request: Request):
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            return JSONResponse(status_code=400, content={"ok": False, "code": "QWEN_AUDIO_BODY", "error": "请求体不是 JSON"})
        wav_path = str(body.get("path") or "").strip()
        if not wav_path:
            return JSONResponse(status_code=400, content={"ok": False, "code": "QWEN_AUDIO_PATH", "error": "缺少 path"})
        if not wav_path.lower().endswith(".wav"):
            return JSONResponse(status_code=400, content={"ok": False, "code": "QWEN_AUDIO_PATH", "error": "只接受 .wav"})
        if not inside_roots(wav_path, allowed_roots):
            return JSONResponse(status_code=403, content={"ok": False, "code": "QWEN_AUDIO_PATH", "error": "wav 不在允许根内"})
        if not os.path.isfile(wav_path):
            return JSONResponse(status_code=404, content={"ok": False, "code": "QWEN_AUDIO_PATH", "error": "找不到音频"})
        try:
            from_sec = max(0.0, float(body.get("fromSec") or 0))
            to_sec = max(0.0, float(body.get("toSec") or 0))
            max_new_tokens = max(16, min(1024, int(body.get("maxNewTokens") or 256)))
        except (TypeError, ValueError):
            return JSONResponse(status_code=400, content={"ok": False, "code": "QWEN_AUDIO_BODY", "error": "fromSec/toSec/maxNewTokens 不是数字"})
        code, payload = understand(wav_path, body.get("question") or "", from_sec, to_sec, max_new_tokens, token)
        return JSONResponse(status_code=code, content=payload)

    @app.post("/unload")
    def unload():
        with _lock:
            _unload_locked()
        return JSONResponse({"ok": True, "loaded": False})

    @app.post("/shutdown")
    def shutdown():
        log("shutdown requested")
        threading.Thread(target=_stop_server, daemon=True).start()
        return JSONResponse({"ok": True, "pid": os.getpid()})

    return app


_SERVER = {"instance": None}


def _stop_server():
    time.sleep(0.2)
    server = _SERVER.get("instance")
    if server is not None:
        server.should_exit = True
    else:
        os._exit(0)


def parse_args(argv):
    p = argparse.ArgumentParser(description="GENZAI Qwen2-Audio sidecar")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8767)
    p.add_argument("--token-file", required=True)
    p.add_argument("--model-dir", required=True)
    p.add_argument("--quant", default="bnb4")
    p.add_argument("--max-memory-gib", type=int, default=7)
    p.add_argument("--idle-ms", type=int, default=600000)
    p.add_argument("--log-file", default="")
    p.add_argument("--allow-root", action="append", default=[])
    p.add_argument("--no-warm", action="store_true")
    return p.parse_args(argv)


def main(argv=None):
    global _log_file, _allowed_roots
    args = parse_args(argv or sys.argv[1:])
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        print("只允许绑定 127.0.0.1", file=sys.stderr)
        return 2
    _log_file = args.log_file
    _allowed_roots = args.allow_root or [os.path.dirname(args.model_dir)]
    if not os.path.isdir(args.model_dir):
        log("model dir missing")
        print("model dir missing", file=sys.stderr)
        return 2
    try:
        token = open(args.token_file, "r", encoding="utf-8").read().strip()
    except OSError:
        token = ""
    if not re.match(r"^[0-9a-f]{64}$", token):
        print("token 文件缺失或形状不对", file=sys.stderr)
        return 2
    try:
        import fastapi  # noqa: F401
        import uvicorn
        import torch  # noqa: F401
        import transformers  # noqa: F401
    except Exception as error:  # noqa: BLE001
        log("deps unavailable: " + redact(str(error)))
        print(f"依赖缺失：{type(error).__name__}（先跑 install-qwen2-audio.mjs --apply）", file=sys.stderr)
        return 2
    log(f"sidecar starting host=127.0.0.1 port={args.port} quant={args.quant}")
    if not args.no_warm:
        threading.Thread(target=load_model, args=(args.model_dir, args.quant, args.max_memory_gib), daemon=True).start()
    threading.Thread(target=idle_loop, args=(max(60000, args.idle_ms),), daemon=True).start()
    app = build_app(token, _allowed_roots)
    config = uvicorn.Config(app, host="127.0.0.1", port=args.port, log_config=None, access_log=False, lifespan="off")
    server = uvicorn.Server(config)
    _SERVER["instance"] = server
    try:
        server.run()
    finally:
        with _lock:
            _unload_locked()
        log("sidecar stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
