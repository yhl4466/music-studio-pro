/* [transcribe/backends/basicpitch.worker.js] Basic Pitch 推理 Worker（源码，由 vendor/basicpitch/build.mjs 打包）
   =========================================================================
   为什么是"源码 + 打包产物"：
   本项目运行时零依赖、无构建，但 Basic Pitch 必须带 TensorFlow.js（约 2 MB）与模型权重（约 0.9 MB）。
   做法与 Hear-score 相同：**把依赖在开发期打包成一份自包含的 ESM Worker**（vendor/basicpitch/worker.js），
   运行时直接 new Worker(..., {type:'module'})，浏览器端不需要 npm / bundler；发布物仍是纯静态文件。
   重打包脚本：vendor/basicpitch/build.mjs（记录精确版本号与命令）。

   协议（主线程 ↔ Worker）
   -----------------------
   → {type:'init', modelUrl?}                        ← {type:'ready', backend, modelBytes, version}
   → {type:'transcribe', id, samples:ArrayBuffer, opts}
      ← {type:'progress', id, pct, phase, doneSec, duration}
      ← {type:'result', id, notes:[{pitch,onset,offset,amplitude}], meta:{backend, elapsedMs, chunks}}
      ← {type:'error', id, message}
   → {type:'cancel', id}     → {type:'disposed'}

   关键实现点（都来自 Hear-score 的实践，逐条对应）：
   1) 覆盖 BasicPitch.prepareData：TFJS 3.x 的 tf.signal.frame 在 WASM 后端会用未指定 dtype 的
      Fill 填充，导致推理失败；改为用 Float32Array 手工分帧（帧长/重叠/前导零与官方完全一致）。
   2) 分块推理：每块 6 秒、前后各 0.5 秒上下文；块内结果裁到 [start,end]，跨块用 55ms 容差合并，
      避免长音频一次性开满窗口导致内存爆炸，也避免块边界出现断裂/重复音符。
   3) 每块 tf.engine().startScope()/endScope()：Basic Pitch 1.x 不释放中间张量，不收紧作用域会持续涨内存。
   4) WASM 优先、CPU 兜底；运行期 WASM 某一块失败时自动切 CPU 重试该块。
   5) 阈值取**官方默认值**（onset 0.5 / frame 0.3 / 最短 11 帧 ≈ 128ms）：实测这是与
      Python 参考实现唯一对得上的组合（0.2/0.15/3 会把 9 秒人声炸成 275 个音）。
      UI 的置信度/时长过滤是**可逆后处理**，不需要重跑模型。 */
import * as tf from '@tensorflow/tfjs';
import { setWasmPaths } from '@tensorflow/tfjs-backend-wasm';
import { BasicPitch, noteFramesToTime, outputToNotesPoly } from '@spotify/basic-pitch';

const SR = 22050;
const FRAME_LEN = SR * 2 - 256;      // 43844
const OVERLAP = 30 * 256;            // 7680（30 帧）
const HOP = FRAME_LEN - OVERLAP;     // 36164
const DEFAULT_CHUNK = 6;             // 秒
const DEFAULT_CONTEXT = 0.5;         // 秒
const JOIN_TOL = 0.055;              // 跨块合并容差（秒）

let model = null;
let backendName = '';
let modelBytes = 0;
const cancelled = new Set();

/* 手工分帧（替代 tf.signal.frame，避开 WASM Fill bug） */
function frameAudio(samples) {
  const padded = new Float32Array(samples.length + OVERLAP / 2);
  padded.set(samples, OVERLAP / 2);
  const count = Math.max(1, Math.ceil(padded.length / HOP));
  const frames = new Float32Array(count * FRAME_LEN);
  for (let i = 0; i < count; i++) {
    const off = i * HOP;
    frames.set(padded.subarray(off, Math.min(padded.length, off + FRAME_LEN)), i * FRAME_LEN);
  }
  return { frames, count };
}
class BrowserBasicPitch extends BasicPitch {
  async prepareData(samples) {
    const { frames, count } = frameAudio(samples);
    return [tf.tensor3d(frames, [count, FRAME_LEN, 1], 'float32'), samples.length];
  }
}

function send(msg) { self.postMessage(msg); }

async function ensureBackend(forceCpu) {
  setWasmPaths(new URL('./wasm/', import.meta.url).href);
  try {
    if (forceCpu) throw new Error('forced cpu');
    if (!(await tf.setBackend('wasm'))) throw new Error('wasm unavailable');
    backendName = 'wasm';
  } catch (e) {
    await tf.setBackend('cpu');
    backendName = 'cpu';
  }
  await tf.ready();
}
async function ensureModel(modelUrl) {
  if (model) return model;
  const url = modelUrl || new URL('./model/model.json', import.meta.url).href;
  model = new BrowserBasicPitch(url);
  await model.model;
  return model;
}

/* 跨块合并：上一块末尾与本块开头在边界附近、同音高的音，延音合并成一个 */
function joinChunks(prev, next, boundary) {
  const out = prev.map(n => Object.assign({}, n));
  for (const n of next) {
    let merged = false;
    for (const p of out) {
      if (p.pitch === n.pitch &&
          Math.abs(p.offset - boundary) < JOIN_TOL &&
          Math.abs(n.onset - boundary) < JOIN_TOL) {
        p.offset = Math.max(p.offset, n.offset);
        p.amplitude = Math.max(p.amplitude, n.amplitude);
        merged = true;
        break;
      }
    }
    if (!merged) out.push(Object.assign({}, n));
  }
  return out.sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
}

async function evaluateChunk(samples, opts, onWindow) {
  const frames = [], onsets = [];
  let win = 0;
  tf.engine().startScope();
  try {
    await model.evaluateModel(samples, (f, o) => {
      frames.push(...f); onsets.push(...o);
      win++;
      if (onWindow) onWindow(win);
    }, () => {});
  } finally {
    tf.engine().endScope();
  }
  if (frames.length <= 3) return [];
  const raw = noteFramesToTime(outputToNotesPoly(frames, onsets,
    opts.onsetThresh != null ? opts.onsetThresh : 0.5,
    opts.frameThresh != null ? opts.frameThresh : 0.3,
    opts.minNoteFrames != null ? opts.minNoteFrames : 11));
  return raw.map(n => ({
    pitch: Math.round(n.pitchMidi),
    onset: n.startTimeSeconds,
    offset: n.startTimeSeconds + n.durationSeconds,
    amplitude: Math.max(0, Math.min(1, n.amplitude))
  }));
}

async function transcribe(id, samples, opts) {
  const t0 = performance.now();
  const dur = samples.length / SR;
  const chunkSec = Math.max(2, opts.chunkSec || DEFAULT_CHUNK);
  const ctxSec = Math.max(0, opts.contextSec != null ? opts.contextSec : DEFAULT_CONTEXT);
  let notes = [];
  let chunks = 0;
  /* partial 消息带整份 notes：发太密会让主线程反复结构化克隆 + 重建 IR（长音频/多 stem 时的卡顿源）。
     这里限流到最多 ~3 次/秒；最终结果由 result 消息一次性给出，不丢信息。 */
  let lastPartialAt = 0;
  for (let start = 0; start < dur; start += chunkSec) {
    if (cancelled.has(id)) { cancelled.delete(id); send({ type: 'cancelled', id }); return; }
    const end = Math.min(dur, start + chunkSec);
    const c0 = Math.max(0, start - ctxSec), c1 = Math.min(dur, end + ctxSec);
    const slice = samples.slice(Math.floor(c0 * SR), Math.ceil(c1 * SR));
    const run = async () => {
      /* 每个窗口结束后发一次心跳：既让 UI 有细粒度进度，也让主线程看门狗不会误杀 */
      const evs = await evaluateChunk(slice, opts, (win) => {
        send({ type: 'progress', id, pct: Math.min(0.999, (start + (win * 0.4)) / dur), phase: 'window', win, backend: backendName });
      });
      return evs.map(n => {
        const s = Math.max(start, n.onset + c0);
        const e = Math.min(end, n.offset + c0);
        return { pitch: n.pitch, onset: s, offset: e, amplitude: n.amplitude };
      }).filter(n => n.offset - n.onset > 0.02);
    };
    let evs;
    try {
      evs = await run();
    } catch (err) {
      if (backendName !== 'wasm') throw err;
      send({ type: 'progress', id, pct: end / dur, phase: 'fallback', text: '切换到兼容计算模式…' });
      await tf.setBackend('cpu');
      backendName = 'cpu';
      evs = await run();
    }
    chunks++;
    notes = joinChunks(notes, evs, start);
    send({ type: 'progress', id, pct: end / dur, phase: 'analyze', doneSec: end, duration: dur });
    const nowMs = performance.now();
    if (nowMs - lastPartialAt > 350) {
      lastPartialAt = nowMs;
      send({ type: 'partial', id, notes, doneSec: end, duration: dur });
    }
    await new Promise(r => setTimeout(r, 0));
  }
  send({
    type: 'result', id, notes,
    meta: { backend: backendName, elapsedMs: Math.round(performance.now() - t0), chunks, duration: dur, sampleRate: SR }
  });
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'init') {
      await ensureBackend(!!msg.forceCpu);
      await ensureModel(msg.modelUrl);
      modelBytes = msg.modelBytes || 0;
      send({ type: 'ready', backend: backendName, version: '1.0.1', modelBytes });
      return;
    }
    if (msg.type === 'transcribe') {
      if (!model) await ensureModel();
      const samples = new Float32Array(msg.samples);
      await transcribe(msg.id, samples, msg.opts || {});
      return;
    }
    if (msg.type === 'cancel') { cancelled.add(msg.id); return; }
    if (msg.type === 'dispose') {
      try { if (model) { (await model.model).dispose(); model = null; } } catch (err) {}
      send({ type: 'disposed' });
      return;
    }
  } catch (err) {
    send({ type: 'error', id: msg.id || 0, message: String((err && err.message) || err), stack: String((err && err.stack) || '').slice(0, 1200) });
  }
};
