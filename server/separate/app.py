#!/usr/bin/env python3
r"""server/separate/app.py —— 本地音源分离服务（Demucs，v2）

相对 v1 的性能改造（每一条都对应一次实测到的卡顿/等待）：
  1) 模型**只加载一次**并常驻内存（v1 在每个任务里 get_model，每个任务白等 ~30s）；
     启动时后台预热，/health 会报告 modelLoaded / loading。
  2) 单工作线程 + 队列：CPU 上并发跑多个 Demucs 只会互相抢核（4 核机器反而更慢），
     排队后每个任务都拿到全部核心；/jobs 里能看到 queued 状态。
  3) 真进度 + 可取消：v1 直接调 apply_model(split=True, progress=False)，进度卡在 20%
     直到结束、取消也从不生效。这里按模型 segment 逐段推理，段间上报进度、检查取消。
  4) 输出直接是**目标采样率单声道 PCM16**（默认 22050），v1 输出 44.1k 立体声再让浏览器
     逐个解码 + OfflineAudioContext 重采样；现在下载体积约 1/4，浏览器也不需重采样。
  5) 结果按输入音频 sha256 缓存：同一段音频再次分离（改勾选、重跑、刷新页面后重试）秒回。
  6) 读文件用 soundfile（回退 wave+numpy），不再依赖 ffmpeg 可执行文件；临时目录、旧缓存
     启动时清理，不再无限增长。

协议（与 js/transcribe/separate.js 对应）
  GET  /health                          -> {ok, engine, model, modelLoaded, loading, device, queue, stems, error}
  POST /separate (multipart: audio, stems, sr, channels) -> {job, cached}
  GET  /jobs/<id>                       -> {state, progress, stage, queue, stems:[...], error?, cached}
  DELETE /jobs/<id>                     -> {ok:true}（块间生效）
  GET  /stems/<key>/<name>.wav          -> WAV (PCM16 mono)
  GET  /cache                           -> 缓存清单；DELETE /cache 清空
"""
import hashlib
import json
import math
import os
import queue as queue_mod
import shutil
import tempfile
import threading
import time
import uuid
import wave
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

try:
    import torch
    import torch.nn.functional as F
    from demucs.pretrained import get_model
    from demucs.apply import apply_model, TensorChunk
except Exception as exc:  # 依赖缺失时也让 /health 能回答"未就绪"
    torch = None
    F = None
    get_model = None
    apply_model = None
    TensorChunk = None
    IMPORT_ERROR = str(exc)
else:
    IMPORT_ERROR = ""

ROOT = Path(__file__).resolve().parent
JOBS_DIR = ROOT / "jobs"          # 结果缓存（按输入哈希命名）
JOBS_DIR.mkdir(exist_ok=True)
if not os.environ.get("TORCH_HOME"):
    # 受限环境里 ~/.cache/torch 常常不可写（实测 WinError 5），默认把权重放进仓库内；
    # 已有 TORCH_HOME 的用户不受影响。
    os.environ["TORCH_HOME"] = str(ROOT / ".torch")
STEMS = ["vocals", "drums", "bass", "other"]
APP_VERSION = "2.0.0"
MODEL_NAME = os.environ.get("MSP_SEP_MODEL", "htdemucs")
OVERLAP = float(os.environ.get("MSP_SEP_OVERLAP", "0.25"))
OUT_SR = 22050
CACHE_KEEP = 12                   # 最多保留的缓存任务数
PROGRESS_STAGES = {"load": 0.02, "read": 0.10, "infer": 0.15, "write": 0.92, "done": 1.0}

if torch is not None:
    # 4 逻辑核的轻薄本：默认线程数已经是核数；interop 线程必须是 1，否则每个 chunk 都开线程池反而更慢。
    try:
        torch.set_num_threads(max(1, min(4, os.cpu_count() or 2)))
        torch.set_num_interop_threads(1)
    except Exception:
        pass

@asynccontextmanager
async def lifespan(_app):
    _cleanup_tmp()
    _prune_cache()
    threading.Thread(target=_worker_loop, name="msp-sep-worker", daemon=True).start()
    threading.Thread(target=_warmup, name="msp-sep-warmup", daemon=True).start()
    yield


app = FastAPI(title="Music Studio Pro · Demucs separation service", version=APP_VERSION, lifespan=lifespan)
app.add_middleware(
    CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"],
)

JOBS = {}
JOBS_LOCK = threading.Lock()
QUEUE = queue_mod.Queue()

MODEL = None
MODEL_LOCK = threading.Lock()
MODEL_STATE = {"loading": False, "error": "", "loadedAt": 0.0, "device": ""}


class Cancelled(Exception):
    pass


def _device():
    want = os.environ.get("MSP_SEP_DEVICE", "auto").lower()
    if torch is None:
        return "cpu"
    if want == "auto":
        if torch.cuda.is_available():
            return "cuda"
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            return "mps"
        return "cpu"
    return want


def load_model(progress=None):
    """加载一次、常驻。并发调用会等同一把锁，不会重复加载。"""
    global MODEL
    if MODEL is not None:
        return MODEL
    if get_model is None:
        raise RuntimeError("Demucs 未安装：" + IMPORT_ERROR)
    with MODEL_LOCK:
        if MODEL is not None:
            return MODEL
        MODEL_STATE["loading"] = True
        MODEL_STATE["error"] = ""
        try:
            progress and progress(0.02, "load")
            m = get_model(MODEL_NAME)
            m.eval()
            dev = _device()
            if dev != "cpu":
                m.to(dev)
            MODEL = m
            MODEL_STATE["device"] = dev
            MODEL_STATE["loadedAt"] = time.time()
            progress and progress(0.10, "load")
            return m
        except Exception as exc:
            MODEL_STATE["error"] = _friendly_model_error(exc)
            raise
        finally:
            MODEL_STATE["loading"] = False


def _friendly_model_error(exc):
    msg = str(exc) or exc.__class__.__name__
    if "urlopen" in msg or "download" in msg.lower() or "Temporary failure" in msg:
        return ("模型权重下载失败（首次运行需要联网下载 htdemucs，约 80MB）：" + msg[:300] +
                "；可设置 TORCH_HOME 到可写目录后重试。")
    return msg[:500]


# ---------------------------------------------------------------------------
# 音频 IO
# ---------------------------------------------------------------------------
def read_audio(path):
    """→ (torch.FloatTensor [ch, n], sample_rate)。优先 soundfile，其次 wave+numpy。"""
    try:
        import soundfile as sf
        data, sr = sf.read(str(path), dtype="float32", always_2d=True)
        return torch.from_numpy(np.ascontiguousarray(data.T)), int(sr)
    except Exception:
        pass
    with wave.open(str(path), "rb") as w:
        ch, sr, n, width = w.getnchannels(), w.getframerate(), w.getnframes(), w.getsampwidth()
        raw = w.readframes(n)
    if width == 2:
        arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif width == 3:
        b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        v = (b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16))
        v = np.where(v & 0x800000, v - 0x1000000, v)
        arr = (v.astype(np.float32) / 8388608.0)
    elif width == 4:
        arr = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    else:
        raise RuntimeError("不支持的 WAV 位宽：" + str(width * 8) + " bit")
    arr = arr.reshape(-1, ch).T
    return torch.from_numpy(np.ascontiguousarray(arr)), int(sr)


def write_wav_mono(path, data, sr):
    """data: numpy float32 [-1,1] 一维。PCM16。"""
    pcm = np.clip(data, -1.0, 1.0) * 32767.0
    pcm = np.rint(pcm).astype("<i2")
    try:
        import soundfile as sf
        sf.write(str(path), pcm, int(sr), subtype="PCM_16")
        return
    except Exception:
        pass
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(pcm.tobytes())


def _down2(x):
    """2:1 平均降采样（44100→22050，等效矩形抗混叠）；奇数长度补零。支持任意前置维。"""
    n = x.shape[-1]
    if n % 2:
        x = F.pad(x, (0, 1))
    return x.reshape(*x.shape[:-1], -1, 2).mean(-1)


def _to_target(a, src_sr, target_sr, out_ch):
    """(ch, n) → (out_ch, m) 目标采样率。整数 2:1 走平均池化，其余走 torchaudio。"""
    if out_ch == 1 and a.shape[0] > 1:
        a = a.mean(0, keepdim=True)
    elif out_ch == 2 and a.shape[0] == 1:
        a = a.repeat(2, 1)
    if src_sr == target_sr:
        return a
    if src_sr == target_sr * 2:
        return _down2(a)
    try:
        import torchaudio.functional as AF
        return AF.resample(a, int(src_sr), int(target_sr))
    except Exception:
        # 极端兜底：线性插值（不常用，客户端上传的是 44.1k）
        m = max(1, int(round(a.shape[-1] * target_sr / src_sr)))
        idx = torch.arange(m, dtype=torch.float32) * (src_sr / target_sr)
        i0 = idx.floor().long().clamp(0, a.shape[-1] - 1)
        i1 = (i0 + 1).clamp(0, a.shape[-1] - 1)
        t = (idx - i0).unsqueeze(0)
        return a[:, i0] * (1 - t) + a[:, i1] * t


def _model_segment(model):
    """BagOfModels 本身没有 segment（只有 max_allowed_segment），取子模型的。"""
    seg = getattr(model, "segment", None)
    if seg is None:
        subs = getattr(model, "models", None)
        if subs:
            seg = getattr(subs[0], "segment", None)
    return float(seg or 7.8)


def separate_torch(model, mix, target_sr, out_ch, progress, should_cancel):
    """逐 segment 推理 + 交叉淡化，直接累计到目标采样率/声道（省掉整曲四轨立体声常驻内存）。

    与 demucs.apply_model(split=True) 的数学一致：三角权重、相邻 segment 加权平均；
    区别是段间可上报进度、可取消，且不再生成一份 4×2×N 的 44.1k Float32 全曲缓冲。
    """
    sr = int(model.samplerate)
    segment = _model_segment(model)
    seg_len = int(sr * segment)
    stride = max(1, int(seg_len * (1.0 - max(0.0, min(0.9, OVERLAP)))))
    src_ch = mix.shape[1]          # mix: (batch, channels, samples)
    length = mix.shape[-1]
    n_out = max(1, int(round(length * target_sr / sr)))
    ns = len(model.sources)
    weight = torch.cat([
        torch.arange(1, seg_len // 2 + 1, dtype=torch.float32),
        torch.arange(seg_len - seg_len // 2, 0, -1, dtype=torch.float32),
    ])
    weight = weight / weight.max()
    out = torch.zeros((ns, out_ch, n_out), dtype=torch.float32)
    wsum = torch.zeros(n_out, dtype=torch.float32)
    total = max(1, math.ceil(length / stride))
    ratio_ok = (target_sr == sr) or (target_sr * 2 == sr)
    with torch.inference_mode():
        for k, offset in enumerate(range(0, length, stride)):
            if should_cancel and should_cancel():
                raise Cancelled()
            chunk = TensorChunk(mix, offset, seg_len)
            est = apply_model(model, chunk, split=False, shifts=0, device=_device(), segment=segment)
            # est: (1, ns, src_ch, cl)
            cl = est.shape[-1]
            w = weight[:cl]
            e = est[0]
            if out_ch == 1 and src_ch > 1:
                e = e.mean(1, keepdim=True)
            elif out_ch == 2 and src_ch == 1:
                e = e.repeat(1, 2, 1)
            if ratio_ok:
                if target_sr * 2 == sr:
                    e = _down2(e)
                    w = _down2(w.unsqueeze(0)).squeeze(0)
                t0 = int(round(offset * target_sr / sr))
                t1 = min(n_out, t0 + e.shape[-1])
                if t1 > t0:
                    out[:, :, t0:t1] += e[:, :, :t1 - t0] * w[:t1 - t0]
                    wsum[t0:t1] += w[:t1 - t0]
            else:
                et = torch.stack([_to_target(e[i], sr, target_sr, out_ch) for i in range(e.shape[0])])
                wt = _to_target(w.reshape(1, -1), sr, target_sr, 1).reshape(-1)
                t0 = int(round(offset * target_sr / sr))
                t1 = min(n_out, t0 + et.shape[-1])
                if t1 > t0:
                    out[:, :, t0:t1] += et[:, :t1 - t0] * wt[:t1 - t0]
                    wsum[t0:t1] += wt[:t1 - t0]
            if progress:
                progress(min(0.98, (k + 1) / total))
    wsum = wsum.clamp_min(1e-8)
    out /= wsum
    return out.numpy()


def _hash_key(raw, sr, channels, stems):
    h = hashlib.sha256()
    h.update(raw)
    h.update(("|%s|%s|%s|%s|%s" % (MODEL_NAME, sr, channels, ",".join(sorted(stems)), APP_VERSION)).encode("utf-8"))
    return h.hexdigest()[:16]


def _cache_meta(key):
    p = JOBS_DIR / key / "meta.json"
    if not p.exists():
        return None
    try:
        meta = json.loads(p.read_text("utf-8"))
    except Exception:
        return None
    for st in meta.get("stems", []):
        if not (JOBS_DIR / key / st["file"]).exists():
            return None
    return meta


def _prune_cache():
    try:
        entries = [p for p in JOBS_DIR.iterdir() if p.is_dir()]
        entries.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        for p in entries[CACHE_KEEP:]:
            shutil.rmtree(p, ignore_errors=True)
    except Exception:
        pass


def _cleanup_tmp():
    """v1 留下的 msp-sep-* / pip-* 临时目录不再无限堆积。"""
    try:
        for p in ROOT.iterdir():
            if not p.is_dir():
                continue
            if p.name.startswith("msp-sep-") or p.name.startswith("pip-"):
                if time.time() - p.stat().st_mtime > 3600:
                    shutil.rmtree(p, ignore_errors=True)
    except Exception:
        pass


def _set(job_id, **kw):
    with JOBS_LOCK:
        j = JOBS.get(job_id)
        if j:
            j.update(kw)


def run_job(job_id, wav_path, key, target_sr, out_ch, stems_wanted):
    job = JOBS.get(job_id)
    if not job:
        return
    t0 = time.time()

    def should_cancel():
        return bool(job.get("cancel"))

    def progress(p, stage):
        _set(job_id, progress=round(float(p), 4), stage=stage)

    try:
        progress(PROGRESS_STAGES["load"], "load")
        model = load_model(progress)
        _set(job_id, progress=PROGRESS_STAGES["read"], stage="read")
        wav, sr = read_audio(wav_path)
        if sr != model.samplerate:
            import torchaudio.functional as AF
            wav = AF.resample(wav, int(sr), int(model.samplerate))
        ch = model.audio_channels
        if wav.shape[0] == 1:
            wav = wav.repeat(ch, 1)
        elif wav.shape[0] > ch:
            wav = wav[:ch]
        ref = wav.mean(0)
        ref_mean = float(ref.mean())
        ref_std = float(ref.std())
        wav = (wav - ref_mean) / (ref_std + 1e-8)
        _set(job_id, progress=PROGRESS_STAGES["infer"], stage="infer")
        sources = separate_torch(
            model, wav[None], int(target_sr), int(out_ch),
            lambda p: progress(PROGRESS_STAGES["infer"] + p * 0.77, "infer"),
            should_cancel,
        )
        # 反归一化（与 demucs 官方流程一致）：推理在标准化信号上做，输出要还原电平
        sources = sources * ref_std + ref_mean
        _set(job_id, progress=PROGRESS_STAGES["write"], stage="write")
        cache_dir = JOBS_DIR / key
        cache_dir.mkdir(parents=True, exist_ok=True)
        stems = []
        for name, src in zip(model.sources, sources):
            if name not in stems_wanted:
                continue
            mono = src[0] if src.shape[0] == 1 else src.mean(0)
            peak = float(np.max(np.abs(mono))) if mono.size else 0.0
            rms = float(np.sqrt(np.mean(np.square(mono)))) if mono.size else 0.0
            rms_db = 20.0 * math.log10(rms + 1e-9)
            fname = name + ".wav"
            write_wav_mono(cache_dir / fname, mono, target_sr)
            stems.append({
                "id": name, "name": name,
                "url": "/stems/%s/%s.wav" % (key, name),
                "file": fname, "duration": round(float(mono.shape[-1]) / target_sr, 3),
                "sr": int(target_sr), "channels": int(out_ch),
                "bytes": (cache_dir / fname).stat().st_size,
                "rmsDb": round(rms_db, 1), "peak": round(peak, 4),
            })
        meta = {
            "key": key, "model": MODEL_NAME, "version": APP_VERSION,
            "sr": int(target_sr), "channels": int(out_ch),
            "sourceSr": int(sr), "duration": round(float(wav.shape[-1]) / model.samplerate, 3),
            "stems": stems, "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "elapsedMs": int((time.time() - t0) * 1000),
        }
        (cache_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), "utf-8")
        _set(job_id, state="done", progress=1.0, stage="done", stems=stems,
             elapsedMs=int((time.time() - t0) * 1000), key=key)
        _prune_cache()
    except Cancelled:
        _set(job_id, state="cancelled", stage="cancelled", error="已取消")
    except Exception as exc:
        _set(job_id, state="error", stage="error", error=str(exc)[:800])
    finally:
        try:
            shutil.rmtree(Path(wav_path).parent, ignore_errors=True)
        except Exception:
            pass


def _worker_loop():
    while True:
        item = QUEUE.get()
        if item is None:
            return
        job_id, wav_path, key, sr, ch, stems = item
        job = JOBS.get(job_id)
        if job is None or job.get("state") == "cancelled" or job.get("cancel"):
            try:
                shutil.rmtree(Path(wav_path).parent, ignore_errors=True)
            except Exception:
                pass
            _set(job_id, state="cancelled", stage="cancelled", error="已取消")
            QUEUE.task_done()
            continue
        _set(job_id, state="running", stage="load")
        try:
            run_job(job_id, wav_path, key, sr, ch, stems)
        finally:
            QUEUE.task_done()


def _warmup():
    try:
        load_model()
    except Exception:
        pass


@app.get("/")
def root():
    return {
        "service": "Music Studio Pro · 音源分离（Demucs）",
        "version": APP_VERSION,
        "engine": "demucs-" + MODEL_NAME if get_model is not None else "unavailable",
        "endpoints": {
            "health": "/health",
            "separate": "POST /separate (multipart: audio=<wav>, stems=..., sr=22050, channels=1)",
            "jobs": "GET /jobs/<id>",
            "stems": "GET /stems/<key>/<name>.wav",
            "cache": "GET/DELETE /cache",
            "api_docs": "/docs",
        },
        "note": "在 Music Studio Pro 的「音频识别」面板选择「分离后分轨识别」即可；不启动本服务不影响其它功能。",
    }


@app.get("/health")
def health():
    ok = get_model is not None
    return {
        "ok": ok,
        "engine": ("demucs-" + MODEL_NAME) if ok else "unavailable",
        "model": MODEL_NAME,
        "modelLoaded": MODEL is not None,
        "loading": bool(MODEL_STATE["loading"]),
        "device": MODEL_STATE["device"] or _device(),
        "queue": QUEUE.qsize(),
        "stems": STEMS,
        "version": APP_VERSION,
        "error": IMPORT_ERROR or MODEL_STATE["error"] or None,
    }


@app.post("/separate")
async def separate(
    audio: UploadFile = File(...),
    stems: str = Form(",".join(STEMS)),
    sr: int = Form(OUT_SR),
    channels: int = Form(1),
):
    if get_model is None:
        return JSONResponse({"error": "Demucs 未安装：" + IMPORT_ERROR}, status_code=503)
    wanted = [s.strip() for s in (stems or "").split(",") if s.strip()] or list(STEMS)
    wanted = [s for s in wanted if s in STEMS] or list(STEMS)
    sr = int(sr) if int(sr) in (8000, 11025, 16000, 22050, 32000, 44100, 48000) else OUT_SR
    channels = 1 if int(channels) not in (1, 2) else int(channels)
    raw = await audio.read()
    if not raw:
        return JSONResponse({"error": "上传的音频是空的"}, status_code=400)
    key = _hash_key(raw, sr, channels, wanted)
    # 缓存命中：不排队、不推理，直接给一个已完成的 job（客户端拿同一套 URL）
    meta = _cache_meta(key)
    if meta:
        job_id = uuid.uuid4().hex[:12]
        with JOBS_LOCK:
            JOBS[job_id] = {"state": "done", "progress": 1.0, "stage": "done", "stems": meta["stems"],
                            "cached": True, "cancel": False, "createdAt": time.time(), "key": key}
        return {"job": job_id, "cached": True}
    tmp_dir = Path(tempfile.mkdtemp(prefix="msp-sep-"))
    wav_path = tmp_dir / "input.wav"
    wav_path.write_bytes(raw)
    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {"state": "queued", "progress": 0.0, "stage": "queued", "stems": [],
                        "cached": False, "cancel": False, "createdAt": time.time(), "key": key}
        _prune_jobs_locked()
    QUEUE.put((job_id, str(wav_path), key, sr, channels, wanted))
    return {"job": job_id, "cached": False, "queue": QUEUE.qsize()}


def _prune_jobs_locked():
    if len(JOBS) <= 200:
        return
    old = sorted(JOBS.items(), key=lambda kv: kv[1].get("createdAt", 0))
    for k, _ in old[:len(JOBS) - 200]:
        JOBS.pop(k, None)


@app.get("/jobs/{job_id}")
def job(job_id: str):
    j = JOBS.get(job_id)
    if not j:
        raise HTTPException(404, "job not found")
    return {
        "state": j["state"], "progress": j.get("progress", 0), "stage": j.get("stage", ""),
        "queue": QUEUE.qsize(), "stems": j.get("stems", []), "error": j.get("error"),
        "cached": bool(j.get("cached")), "elapsedMs": j.get("elapsedMs"),
    }


@app.delete("/jobs/{job_id}")
def cancel(job_id: str):
    j = JOBS.get(job_id)
    if not j:
        return {"ok": True}
    if j["state"] in ("queued", "running"):
        j["cancel"] = True
        if j["state"] == "queued":
            j["state"] = "cancelled"
            j["error"] = "已取消"
    return {"ok": True}


@app.get("/stems/{key}/{name}.wav")
def stem(key: str, name: str):
    if "/" in key or "/" in name or "." in key:
        raise HTTPException(400, "bad path")
    p = JOBS_DIR / key / (name + ".wav")
    if not p.exists():
        raise HTTPException(404, "stem not found")
    return FileResponse(str(p), media_type="audio/wav", filename=name + ".wav",
                        headers={"Cache-Control": "public, max-age=86400"})


@app.get("/cache")
def cache_list():
    out = []
    for p in JOBS_DIR.iterdir() if JOBS_DIR.exists() else []:
        if not p.is_dir():
            continue
        meta = _cache_meta(p.name)
        if meta:
            out.append({"key": p.name, "createdAt": meta.get("createdAt"), "duration": meta.get("duration"),
                        "stems": [s["id"] for s in meta.get("stems", [])]})
    out.sort(key=lambda x: x.get("createdAt") or "", reverse=True)
    return {"items": out}


@app.delete("/cache")
def cache_clear():
    for p in JOBS_DIR.iterdir() if JOBS_DIR.exists() else []:
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)
    return {"ok": True}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("MSP_SEP_PORT", "8787")))
