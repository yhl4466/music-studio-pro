/* [transcribe/audio.js] 音频解码 → 22050Hz 单声道 + 波形包络 + 分块 WAV 编码
   =========================================================================
   性能要点（这层是长音频卡顿的第一现场）：
   · v1 用 OfflineAudioContext 把整曲重采样到 22050：要再分配一份等长 AudioBuffer、
     走一遍离线渲染，5 分钟的歌能卡出好几秒。实际上解码上下文固定 44100，
     “先混单声道再 2:1 抽取”与离线渲染在听感/识别结果上等价，成本只有一次线性扫描。
   · 非整数倍率（少见）才退回线性插值；仍然不碰 OfflineAudioContext。
   · 上传用的 WAV 编码按 512K 帧分块 + 让出主线程：分离模式下不会整段冻结界面。
   ========================================================================= */
import { decodeAudioFile } from '../audio/transcribe/index.js';
import { peakEnvelope } from '../audio/transcribe/dsp.js';

export const MODEL_SAMPLE_RATE = 22050;

/** AudioBuffer → 单声道（等权平均）。不构造额外 AudioBuffer。 */
export function monoFromBuffer(buffer){
  const ch = Math.max(1, buffer.numberOfChannels | 0), n = buffer.length;
  const out = new Float32Array(n);
  if (ch === 1) { out.set(buffer.getChannelData(0)); return out }
  for (let c = 0; c < ch; c++){
    const d = buffer.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i];
  }
  const g = 1 / ch;
  for (let i = 0; i < n; i++) out[i] *= g;
  return out;
}

/* 窗函数 sinc 低通（Hamming）。cutoff 以源采样率的 Nyquist 归一化。 */
function lowpassTaps(taps, cutoff){
  const h = new Float32Array(taps);
  const mid = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++){
    const x = i - mid;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const w = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (taps - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

/** 单声道重采样。
 *  整数倍率：先过低通（截止在新奈奎斯特以下）再抽取。**不能只做两点平均**：
 *  44.1k→22.05k 时 11–22kHz 的量化噪声/镲片会折叠进识别频段，实测静音素材会被
 *  Basic Pitch / DSP 误判出音符（回归测试专门盯着这个）。
 *  非整数倍率（少见）：线性插值。 */
export function downsampleMono(src, srcRate, targetRate){
  if (!(targetRate > 0) || srcRate === targetRate) return src;
  const ratio = srcRate / targetRate;
  const k = Math.round(ratio);
  if (k > 1 && Math.abs(ratio - k) < 1e-6 && k <= 8){
    const taps = Math.max(17, 8 * k + 1);
    /* 新奈奎斯特是源奈奎斯特的 1/k；留 10% 过渡带 */
    const h = lowpassTaps(taps, 0.9 / k);
    const half = (taps - 1) / 2;
    const n = Math.max(1, Math.floor((src.length - half) / k));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++){
      const base = i * k - half;
      let acc = 0;
      for (let j = 0; j < taps; j++){
        const idx = base + j;
        if (idx >= 0 && idx < src.length) acc += src[idx] * h[j];
      }
      out[i] = acc;
    }
    return out;
  }
  const n = Math.max(1, Math.round(src.length * targetRate / srcRate));
  const out = new Float32Array(n), step = srcRate / targetRate;
  for (let i = 0; i < n; i++){
    const x = i * step, i0 = Math.floor(x), f = x - i0;
    const a = src[i0] || 0, b = src[i0 + 1] != null ? src[i0 + 1] : a;
    out[i] = a + (b - a) * f;
  }
  return out;
}

/* 22050 输出：优先复用 WebAudio 自己的重采样器。
   为什么不用自写 FIR：识别质量基线（docs/audio-to-score.md 的 P/R/F1）是用浏览器的
   重采样器测出来的；换滤波器的截止/相位会让 Basic Pitch 多出/少掉零星音符（实测同一段
   和弦 23→25 个音），这类差异不该在“性能优化”里悄悄发生。
   优化点改成：先在 JS 里混成单声道，再只把 1 个声道送去离线渲染（旧的路径把立体声整段
   交给 OfflineAudioContext），重采样工作量减半、也不再产生 2 声道中间缓冲。 */
async function renderResampled(buffer, duration){
  const target = MODEL_SAMPLE_RATE;
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(duration * target)), target);
  const src = offline.createBufferSource();
  src.buffer = buffer;
  src.connect(offline.destination);
  src.start();
  const rendered = await offline.startRendering();
  const out = rendered.getChannelData(0).slice();
  try { if (offline.close) await offline.close(); } catch (e) {}
  return out;
}

export async function decodeForTranscription(file, onStage){
  onStage && onStage('decode', 0);
  const dec = await decodeAudioFile(file, onStage);
  const buf = dec.buffer;
  onStage && onStage('resample', 0.4);
  const monoBuf = monoFromBuffer(buf);
  let samples;
  if (buf.sampleRate === MODEL_SAMPLE_RATE){
    samples = monoBuf;
  } else {
    let mono = null;
    try {
      mono = new AudioBuffer({ length: monoBuf.length, sampleRate: buf.sampleRate, numberOfChannels: 1 });
      mono.copyToChannel(monoBuf, 0);
    } catch (e) { mono = null }
    samples = await renderResampled(mono || buf, buf.duration);
  }
  onStage && onStage('resample', 1);
  return {
    samples,
    sampleRate: MODEL_SAMPLE_RATE,
    duration: buf.duration,
    buffer: buf,
    native: dec.native,
    file: dec.file,
    peaks: peakEnvelope(samples, 8192),
    originalPeaks: peakEnvelope(monoBuf, 8192),
    meta: { sourceRate: buf.sampleRate, channels: buf.numberOfChannels }
  };
}

/* =========================================================================
   分块 WAV 编码（PCM16）：用于上传给本地分离服务
   ========================================================================= */
const yieldToUI = () => new Promise(r => setTimeout(r, 0));

export async function encodeWavAsync(buffer, opts){
  const o = opts || {};
  const numCh = Math.min(2, buffer.numberOfChannels || 1);
  const sr = buffer.sampleRate, len = buffer.length;
  const block = numCh * 2, dataSize = len * block;
  const head = new ArrayBuffer(44);
  const hv = new DataView(head);
  const ws = (off, s) => { for (let i = 0; i < s.length; i++) hv.setUint8(off + i, s.charCodeAt(i)) };
  ws(0, 'RIFF'); hv.setUint32(4, 36 + dataSize, true); ws(8, 'WAVE'); ws(12, 'fmt ');
  hv.setUint32(16, 16, true); hv.setUint16(20, 1, true); hv.setUint16(22, numCh, true);
  hv.setUint32(24, sr, true); hv.setUint32(28, sr * block, true); hv.setUint16(32, block, true); hv.setUint16(34, 16, true);
  ws(36, 'data'); hv.setUint32(40, dataSize, true);
  const chs = [];
  for (let c = 0; c < numCh; c++) chs.push(buffer.getChannelData(c));
  const parts = [head];
  const chunk = o.chunkFrames || (1 << 19);
  for (let start = 0; start < len; start += chunk){
    if (o.signal && o.signal.aborted){
      const err = new Error('已取消');
      err.code = 'cancelled';
      throw err;
    }
    const n = Math.min(chunk, len - start);
    const ab = new ArrayBuffer(n * block), dv = new DataView(ab);
    let off = 0;
    for (let i = 0; i < n; i++){
      for (let c = 0; c < numCh; c++){
        let s = chs[c][start + i];
        s = s < -1 ? -1 : (s > 1 ? 1 : s);
        dv.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        off += 2;
      }
    }
    parts.push(ab);
    o.onProgress && o.onProgress((start + n) / len);
    await yieldToUI();
  }
  return new Blob(parts, { type: 'audio/wav' });
}
