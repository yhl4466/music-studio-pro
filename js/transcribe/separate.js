/* [transcribe/separate.js] 音源分离（本地服务）—— 客户端 + 协议（v2）
   =========================================================================
   为什么是"本地服务"而不是纯浏览器：
   当前可用的高质量分离模型（Demucs v4 / BS-RoFormer）都是 PyTorch 权重，浏览器里没有
   可用的等价推理路径。需求允许"本地独立推理服务"，因此这里定义一套**与模型解耦**的 HTTP
   协议，浏览器端只做调用与结果整合：

     GET  {base}/health
          → {ok, engine, model, modelLoaded, loading, device, queue, stems:[...]}
     POST {base}/separate  (multipart: audio=<wav>, stems=..., sr=22050, channels=1)
          → {job, cached}
     GET  {base}/jobs/<id>
          → {state:queued|running|done|error|cancelled, progress, stage, queue, error?,
             stems:[{id,name,url,duration,sr,channels,bytes,rmsDb,peak}]}
     GET  {url}（stems[].url）→ 目标采样率 PCM16 WAV（默认 22050 单声道）
     DELETE {base}/jobs/<id> → 取消（服务在推理段间生效）

   v1 的三个性能/体验问题在这里解决：
  1) 每个 stem 下载后都 decodeAudioData + OfflineAudioContext 重采样到 22050 —— 四个 stem、
     整首歌，主线程会被占住多次。现在服务端直接给 22050 单声道 PCM16，客户端用几十行的
     WAV 解析器直接转 Float32，0 次重采样、0 次 AudioBuffer 分配。
  2) stem 串行下载 + 700ms 固定轮询。现在并发 3 下载、轮询间隔随进度自适应（220→900ms），
     取消会 abort 正在进行的请求并 DELETE 任务。
  3) health 每次运行都重测（服务未启动时要白等 5 秒）。现在有 20 秒缓存 + 并发去重。
   ========================================================================= */
import { decodeAudioFile } from '../audio/transcribe/index.js';
import { downsampleMono, monoFromBuffer, MODEL_SAMPLE_RATE } from './audio.js';

import { createEventIR } from './eventir.js';

export class SeparationError extends Error {
  constructor(code, message, detail){
    super(message || code);
    this.name = 'SeparationError';
    this.code = code;
    this.detail = detail || null;
  }
}

export const DEFAULT_SEPARATION_BASE = 'http://127.0.0.1:8787';
export const STEM_IDS = ['vocals', 'drums', 'bass', 'other'];
export const STEM_META = {
  vocals: { label: '人声', role: 'lead', instrument: 'vocal' },
  drums: { label: '鼓组', role: 'drum', instrument: 'drums' },
  bass: { label: '贝斯', role: 'bass', instrument: 'bass' },
  other: { label: '其他', role: 'pad', instrument: 'piano' }
};
const HEALTH_TTL = 20000;      // 成功结果缓存 20s
/* 失败缓存 60s：服务没开时「自动」模式不能每次识别都白等 1.5s 超时。
   用户后来启动了服务，点「检测」（force）或切到「分离后分轨」即可立即重测。 */
const HEALTH_ERR_TTL = 60000;

function trimBase(u){ return String(u || '').trim().replace(/\/+$/, '') }
function sleep(ms){ return new Promise(r => setTimeout(r, ms)) }
function cancelledError(){ return new SeparationError('cancelled', '已取消分离') }

/* =========================================================================
   1. 快速 WAV 解析（PCM16）：不经过 AudioContext
   ========================================================================= */
export function decodeWavPcm16(input){
  const buf = input instanceof ArrayBuffer
    ? input
    : (input && input.buffer instanceof ArrayBuffer ? input.buffer : null);
  if (!buf || buf.byteLength < 44) throw new SeparationError('wav-format', '不是有效的 WAV');
  const v = new DataView(buf, 0, buf.byteLength);
  const ascii = (o, n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(v.getUint8(o + i)); return s };
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') throw new SeparationError('wav-format', '不是 RIFF/WAVE 文件');
  let p = 12, fmt = null, dataOff = 0, dataLen = 0;
  while (p + 8 <= buf.byteLength){
    const id = ascii(p, 4);
    const size = v.getUint32(p + 4, true);
    if (id === 'fmt '){
      let tag = v.getUint16(p + 8, true);
      if (tag === 0xFFFE && size >= 40) tag = v.getUint16(p + 8 + 24, true); // WAVE_FORMAT_EXTENSIBLE
      fmt = { tag, ch: v.getUint16(p + 10, true), sr: v.getUint32(p + 12, true), bits: v.getUint16(p + 22, true) };
    } else if (id === 'data'){
      dataOff = p + 8;
      dataLen = Math.min(size, buf.byteLength - dataOff);
      break;
    }
    p += 8 + size + (size & 1);
  }
  if (!fmt || !dataLen) throw new SeparationError('wav-format', 'WAV 缺少 fmt/data 块');
  if (fmt.tag !== 1 || fmt.bits !== 16) throw new SeparationError('wav-format', '只支持 PCM16 WAV');
  const ch = Math.max(1, fmt.ch | 0);
  const frames = Math.floor(dataLen / (2 * ch));
  let int16;
  if (dataOff % 2 === 0) int16 = new Int16Array(buf, dataOff, frames * ch);
  else int16 = new Int16Array(buf.slice(dataOff, dataOff + frames * ch * 2));
  const samples = new Float32Array(frames);
  if (ch === 1){
    for (let i = 0; i < frames; i++) samples[i] = int16[i] / 32768;
  } else {
    const g = 1 / (32768 * ch);
    for (let i = 0, k = 0; i < frames; i++){
      let s = 0;
      for (let c = 0; c < ch; c++) s += int16[k++];
      samples[i] = s * g;
    }
  }
  return { samples, sampleRate: fmt.sr, channels: ch };
}

async function readBody(res, onProgress, signal){
  const total = +res.headers.get('content-length') || 0;
  if (!res.body || !res.body.getReader){
    const ab = await res.arrayBuffer();
    onProgress && onProgress(1, ab.byteLength);
    return new Uint8Array(ab);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;){
    if (signal && signal.aborted) throw cancelledError();
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.byteLength;
    onProgress && onProgress(total ? Math.min(1, got / total) : 0, got);
  }
  const out = new Uint8Array(got);
  let off = 0;
  for (const c of chunks){ out.set(c, off); off += c.byteLength; }
  return out;
}

export class SeparationService {
  constructor(baseUrl){
    this.base = trimBase(baseUrl || DEFAULT_SEPARATION_BASE);
    this.status = 'idle';          // idle | checking | ready | running | error
    this.info = null;
    this.error = '';
    this.jobId = null;
    this._healthAt = 0;
    this._healthPromise = null;
    this._healthError = '';
    this._healthErrorAt = 0;
    this._cancelled = false;
    this._abort = null;
  }
  getStatus(){
    return { status: this.status, base: this.base, info: this.info, error: this.error || '', jobId: this.jobId };
  }
  /** 健康检查（20 秒缓存 + 并发去重）；force=true 强制重测 */
  async health(opts){
    const o = opts || {};
    if (!o.force && this.info && Date.now() - this._healthAt < HEALTH_TTL) return this.info;
    if (!o.force && this._healthError && Date.now() - this._healthErrorAt < HEALTH_ERR_TTL){
      throw new SeparationError('unreachable', this._healthError + '（是否已启动 server/separate/app.py？）');
    }
    if (this._healthPromise) return this._healthPromise;
    const timeoutMs = o.timeoutMs || 4000;
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => { try { ctl && ctl.abort() } catch (e) {} }, timeoutMs);
    this.status = 'checking';
    this._healthPromise = (async () => {
      try {
        const res = await fetch(this.base + '/health', { signal: ctl ? ctl.signal : undefined, cache: 'no-store' });
        if (!res.ok) throw new SeparationError('bad-health', '分离服务返回 HTTP ' + res.status);
        const j = await res.json();
        if (!j || !j.ok) throw new SeparationError('bad-health', (j && j.error) || '分离服务未就绪');
        this.info = j;
        this._healthAt = Date.now();
        this.status = 'ready';
        this.error = '';
        this._healthError = '';
        return j;
      } catch (e){
        this.status = 'error';
        this.info = null;
        this._healthErrorAt = Date.now();
        this.error = e && e.name === 'AbortError'
          ? ('连接分离服务超时（' + Math.round(timeoutMs / 1000) + 's）')
          : (e.message || String(e));
        this._healthError = this.error;
        throw new SeparationError('unreachable', this.error + '（是否已启动 server/separate/app.py？）');
      } finally {
        clearTimeout(timer);
        this._healthPromise = null;
      }
    })();
    return this._healthPromise;
  }
  /** 分离：onProgress(pct, {stage, queue, cached})，返回 stems 元信息数组 */
  async separate(file, opts){
    const o = opts || {};
    if (!this.info) await this.health({ timeoutMs: o.healthTimeoutMs || 4000 });
    const stems = (o.stems && o.stems.length ? o.stems : (this.info.stems || STEM_IDS));
    const targetSr = o.sr || MODEL_SAMPLE_RATE;
    const channels = o.channels || 1;
    this._cancelled = false;
    this.status = 'running';
    this.error = '';
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    this._abort = ctl;
    const form = new FormData();
    form.append('audio', file, file.name || 'audio.wav');
    form.append('stems', stems.join(','));
    form.append('sr', String(targetSr));
    form.append('channels', String(channels));
    const t0 = Date.now();
    let jobId = '';
    try {
      o.onProgress && o.onProgress(0.01, { stage: 'upload' });
      const res = await fetch(this.base + '/separate', {
        method: 'POST', body: form, signal: ctl ? ctl.signal : undefined
      });
      if (!res.ok){
        const txt = await res.text().catch(() => '');
        let msg = txt;
        try { const j = JSON.parse(txt); msg = j.error || j.detail || txt } catch (e) {}
        throw new SeparationError('separate-failed',
          '分离服务返回 HTTP ' + res.status + (msg ? '：' + String(msg).slice(0, 240) : ''));
      }
      const jr = await res.json();
      jobId = jr && jr.job;
      if (!jobId) throw new SeparationError('separate-failed', '分离服务没有返回任务 id');
      this.jobId = jobId;
      o.onProgress && o.onProgress(0.02, { stage: 'queued', queue: jr.queue || 0, cached: !!jr.cached });
      let lastPct = -1, lastChange = Date.now(), stall = 0;
      let interval = jr.cached ? 0 : 220;
      for (;;){
        if (this._cancelled || (o.shouldCancel && o.shouldCancel())){
          await this.cancel();
          throw cancelledError();
        }
        const r = await fetch(this.base + '/jobs/' + encodeURIComponent(jobId), { cache: 'no-store' });
        if (!r.ok){
          if (r.status === 404) throw new SeparationError('job-lost', '分离任务丢失（HTTP 404）——服务可能重启了');
          throw new SeparationError('job-lost', '无法获取分离任务状态（HTTP ' + r.status + '）');
        }
        const st = await r.json();
        const pct = Math.max(0, Math.min(1, st.progress || 0));
        o.onProgress && o.onProgress(pct, {
          stage: st.stage || st.state, queue: st.queue || 0, cached: !!st.cached, elapsedMs: st.elapsedMs
        });
        if (st.state === 'error' || st.state === 'cancelled'){
          throw st.state === 'cancelled'
            ? cancelledError()
            : new SeparationError('separate-failed', st.error || '分离失败');
        }
        if (st.state === 'done'){
          if (!st.stems || !st.stems.length) throw new SeparationError('separate-failed', '分离完成但没有返回任何 stem');
          this.status = 'ready';
          this.jobId = null;
          return st.stems;
        }
        if (pct > lastPct + 1e-4){ lastPct = pct; lastChange = Date.now(); stall = 0 }
        else stall++;
        if (Date.now() - lastChange > (o.stallTimeoutMs || 240000)){
          await this.cancel();
          throw new SeparationError('timeout', '分离服务长时间没有进度（可能卡死），已取消');
        }
        if (Date.now() - t0 > (o.timeoutMs || 30 * 60 * 1000)){
          await this.cancel();
          throw new SeparationError('timeout', '分离超时（' + Math.round((o.timeoutMs || 30 * 60 * 1000) / 60000) + ' 分钟）');
        }
        interval = stall >= 3 ? Math.min(900, interval + 120) : 220;
        await sleep(interval || 200);
      }
    } catch (e){
      this.status = e && e.code === 'cancelled' ? 'ready' : 'error';
      if (e && e.code !== 'cancelled') this.error = e.message || String(e);
      if (e && e.name === 'AbortError') throw new SeparationError('cancelled', '已取消分离');
      throw e;
    } finally {
      this._abort = null;
    }
  }
  async cancel(){
    this._cancelled = true;
    try { this._abort && this._abort.abort() } catch (e) {}
    const id = this.jobId;
    this.jobId = null;
    if (!id) return;
    try { await fetch(this.base + '/jobs/' + encodeURIComponent(id), { method: 'DELETE', keepalive: true }) } catch (e) {}
    this.status = 'ready';
  }
  /** 下载并解析一个 stem → {id,name,duration,samples(22050 mono),sampleRate,energy,bytes} */
  async fetchStem(stem, opts){
    const o = opts || {};
    const url = /^https?:/i.test(stem.url) ? stem.url : this.base + stem.url;
    const res = await fetch(url, { cache: 'force-cache', signal: o.signal });
    if (!res.ok) throw new SeparationError('stem-fetch', '下载 stem 失败：HTTP ' + res.status);
    const bytes = await readBody(res, o.onProgress, o.signal);
    let samples, sr = stem.sr || MODEL_SAMPLE_RATE;
    try {
      const w = decodeWavPcm16(bytes);
      samples = w.samples;
      sr = w.sampleRate;
    } catch (e){
      /* 服务端格式变了（例如非 PCM16）：退回浏览器解码，保证可用性 */
      const dec = await decodeAudioFile(new File([bytes], (stem.id || 'stem') + '.wav'), o.onStage);
      samples = downsampleMono(monoFromBuffer(dec.buffer), dec.buffer.sampleRate, MODEL_SAMPLE_RATE);
      sr = MODEL_SAMPLE_RATE;
    }
    if (sr !== MODEL_SAMPLE_RATE) samples = downsampleMono(samples, sr, MODEL_SAMPLE_RATE);
    const energy = { rmsDb: stem.rmsDb != null ? +stem.rmsDb : null, peak: stem.peak != null ? +stem.peak : null };
    return {
      id: stem.id || 'stem', name: stem.name || stem.id || 'stem',
      duration: stem.duration != null ? +stem.duration : samples.length / MODEL_SAMPLE_RATE,
      sampleRate: MODEL_SAMPLE_RATE, samples, energy, bytes: bytes.byteLength
    };
  }
  /** 并发下载多个 stem（默认 3 路），保持顺序 */
  async fetchStems(stems, opts){
    const o = opts || {};
    const limit = Math.max(1, Math.min(4, o.concurrency || 3));
    const out = new Array(stems.length);
    let next = 0, done = 0;
    const worker = async () => {
      for (;;){
        const i = next++;
        if (i >= stems.length) return;
        if (o.shouldCancel && o.shouldCancel()) throw cancelledError();
        out[i] = await this.fetchStem(stems[i], {
          signal: o.signal,
          onProgress: p => o.onProgress && o.onProgress({ index: i, id: stems[i].id, pct: p, done, total: stems.length })
        });
        done++;
        o.onProgress && o.onProgress({ index: i, id: stems[i].id, pct: 1, done, total: stems.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, stems.length) }, worker));
    return out;
  }
}

/* 多轨事件合并：每个 stem 一条 IR 轨，时间原点一致；track 上带来源信息（sourceRole/instrument/role） */
export function stemsToEventIR(stemIRs, opts){
  const o = opts || {};
  const roles = o.roles || {};
  const tracks = [];
  let duration = 0;
  stemIRs.forEach((s, i) => {
    const ir = s.ir;
    if (!ir || !ir.tracks || !ir.tracks.length) return;
    if (ir.duration > duration) duration = ir.duration;
    const meta = STEM_META[s.id] || {};
    ir.tracks.forEach((t, j) => {
      tracks.push({
        id: 'stem-' + i + '-' + j,
        name: s.name || t.name || ('Stem ' + (i + 1)),
        instrument: s.instrument || meta.instrument || t.instrument || 'unknown',
        role: roles[s.id] || s.role || meta.role || 'lead',
        sourceRole: s.id || '',
        source: {
          stem: s.id || '',
          backend: (ir.source && ir.source.backend) || '',
          model: (ir.source && ir.source.model) || ''
        },
        events: t.events
      });
    });
  });
  return createEventIR({
    duration,
    source: Object.assign({ backend: 'multi-stem', backendVersion: '2' }, o.source || {}),
    tracks,
    warnings: o.warnings || [],
    timeMap: o.timeMap
  });
}
