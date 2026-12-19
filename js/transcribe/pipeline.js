/* [transcribe/pipeline.js] 统一识别管线：解码 →（可选）分离 → 逐 stem 识别 → 多轨 Event IR
   =========================================================================
   以前面板里是两套动作：先点「分离音源」，等它跑完，再勾 stem、点「识别选中 Stem」，
   进度条也是两条。现在收敛成一条管线、一个按钮、一条进度：

     auto     有本地分离服务 → 分离 + 分轨识别；没有 → 直接单轨识别（并说明原因）
     separate 强制分离 + 分轨识别（服务不可用就明确报错，不偷偷降级）
     direct   直接单轨识别（Basic Pitch）

   管线只依赖 Event IR 与后端接口，UI 不重复实现任何编排逻辑；
   取消在阶段边界生效（分离轮询里也会 abort），不会让界面卡在一个再也回不来的 awaiting 上。
   ========================================================================= */
import { STEM_META, STEM_IDS } from './separate.js';
import { irStats, createEventIR } from './eventir.js';
import { encodeWavAsync } from './audio.js';
import { transcribeDrums } from './drums.js';

export const PIPELINE_MODES = [
  { id: 'auto', label: '自动（有分离服务就分轨）', hint: '没启动分离服务时自动改为直接识别' },
  { id: 'separate', label: '分离后分轨识别（多轨）', hint: '需要本机 server/separate 服务' },
  { id: 'direct', label: '直接识别（单轨）', hint: '不分离，整段混音直接转成一条音轨' }
];
export const STEM_SKIP_DB = -55;   // 低于此 RMS 的 stem 视为静音，默认不送去识别
/* 「自动」模式下超过这个时长就不自动分离：htdemucs 在 CPU 上约 2.5–8 倍实时，
   4:38 的歌会跑 10–40 分钟（用户实测约 40 分钟）。长曲要看分轨请显式选「分离后分轨」。 */
export const AUTO_SEPARATE_MAX_SEC = 120;

export class PipelineError extends Error {
  constructor(code, message, detail){
    super(message || code);
    this.name = 'PipelineError';
    this.code = code;
    this.detail = detail || null;
  }
}

const STAGE_LABEL = {
  queued: '排队中', load: '加载模型', read: '读取音频', infer: '分离中',
  write: '写出 stem', done: '分离完成', upload: '上传音频', cancelled: '已取消', error: '失败'
};

export function stemLabel(id){ return (STEM_META[id] && STEM_META[id].label) || id }
function fmtSec(sec){ const s=Math.max(0,Math.round(sec||0)); return Math.floor(s/60)+':'+(s%60<10?'0':'')+(s%60) }

/** 默认勾选：
 *  · 有人声且不静音 → **只勾人声**（整首歌里人声旋律最干净，转录也最快）；
 *  · 没有人声（纯器乐）→ 跳过鼓组与近似静音的 stem，其余都识别。
 *  用户可在 stem 行里手动加选贝斯/其他。 */
export function autoSelectStems(stems, opts){
  const o = opts || {};
  const includeDrums = !!o.includeDrums;
  const threshold = o.silenceDb != null ? o.silenceDb : STEM_SKIP_DB;
  const dbOf = st => (st.rmsDb != null ? +st.rmsDb : (st.energy && st.energy.rmsDb != null ? +st.energy.rmsDb : null));
  const hasContent = st => { const db = dbOf(st); return db == null || !isFinite(db) || db >= threshold };
  const vocals = (stems || []).find(st => st.id === 'vocals' && hasContent(st));
  if (vocals) return ['vocals'];
  const picked = [];
  for (const st of stems || []){
    if (st.id === 'drums' && !includeDrums) continue;
    const db = dbOf(st);
    if (db != null && isFinite(db) && db < threshold) continue;
    picked.push(st.id);
  }
  /* 全部近似静音（例如静音测试文件）：不要抛「没有选择任何 stem」，
     仍选一个 stem 去识别（结果就是 0 个音），让界面给出「没有识别到音符」而不是失败。 */
  if (!picked.length){
    const vocalsSilent = (stems || []).find(st => st.id === 'vocals');
    if (vocalsSilent) return ['vocals'];
    const first = (stems || []).find(st => includeDrums || st.id !== 'drums') || (stems || [])[0];
    if (first) return [first.id];
  }
  return picked;
}

/* 主入口 opts: {mode, decoded, file, separation, backend, stemIds, roles, chunkSec,
   contextSec, timeMap, bpm, includeDrums, onStage(info), onPartial(ir), shouldCancel(), reuseStems} */
export async function runTranscribePipeline(opts){
  const o = opts || {};
  const t0 = now();
  const warnings = [];
  const timings = {};
  let lastEmit = 0;
  const emit = (stage, pct, info) => {
    /* 进度只增不减：服务端的 queued→infer 切换、后端的 chunk 边界都可能让 pct 轻微回跳，
       回跳会被 UI 读成"卡住/倒退"，这里统一钳住。 */
    lastEmit = Math.max(lastEmit, Math.max(0, Math.min(1, pct)));
    o.onStage && o.onStage(Object.assign({ stage, pct: lastEmit }, info || {}));
  };
  const check = () => {
    if (o.shouldCancel && o.shouldCancel()) throw new PipelineError('cancelled', '已取消识别');
  };
  const decoded = o.decoded;
  if (!decoded || !decoded.samples || !decoded.samples.length) throw new PipelineError('no-audio', '还没有可识别的音频');
  const backend = o.backend;
  if (!backend && !o.stemBackend) throw new PipelineError('no-backend', '识别引擎未就绪');
  const chunkSec = o.chunkSec || 6;
  const contextSec = o.contextSec != null ? o.contextSec : 0.5;
  /* 后端阈值（灵敏度）：Basic Pitch 的 onset/frame/minNoteFrames 由 UI 预设传入 */
  const backendOpts = Object.assign({ chunkSec, contextSec }, o.backendOpts || {});

  let mode = o.mode || 'auto';
  if (mode === 'auto'){
    if (!o.separation){
      mode = 'direct';
      warnings.push('未配置分离服务，按直接识别处理');
    } else {
      emit('health', 0.01, { label: '检查分离服务' });
      try {
        const info = await o.separation.health({ timeoutMs: o.healthTimeoutMs || 1500 });
        if (info.error && !info.modelLoaded) throw new Error(info.error);
        mode = 'separate';
        if (decoded.duration > (o.autoSeparateMaxSec || AUTO_SEPARATE_MAX_SEC)){
          warnings.push('长曲（' + fmtSec(decoded.duration) + '）分离在 CPU 上约需 ' +
            Math.max(2, Math.round(decoded.duration * 3 / 60)) + '–' +
            Math.max(3, Math.round(decoded.duration * 6 / 60)) + ' 分钟；可在面板取消「长曲也分离」改用直接识别');
        }
      } catch (e){
        mode = 'direct';
        warnings.push('分离服务未启动（' + (e.message || e) + '），已改为直接识别（单轨）');
      }
    }
  }
  check();

  if (mode === 'direct'){
    emit('transcribe', 0.04, { label: '直接识别（单轨）', stemIndex: 0, stemTotal: 1 });
    const tt = now();
    const ir = await backend.transcribe(decoded.samples, backendOpts, {
      onProgress: (p, info) => {
        emit('transcribe', 0.04 + Math.max(0, Math.min(1, p)) * 0.92, {
          label: info && info.doneSec != null
            ? '正在聆听 ' + Math.floor(info.doneSec) + '–' + Math.ceil(info.duration || 0) + ' 秒'
            : '推理中',
          stemIndex: 0, stemTotal: 1, detail: info
        });
      },
      onPartial: (ir2, info) => { if (o.onPartial) o.onPartial(ir2, info) },
      shouldCancel: o.shouldCancel
    });
    timings.transcribeMs = now() - tt;
    ir.timeMap = o.timeMap || { bpm: o.bpm || 120, beats: [], meterN: 4, meterD: 4, source: 'manual' };
    ir.source = Object.assign({}, ir.source, { pipeline: 'direct' });
    if (decoded.duration > 60){
      warnings.push('直接识别整段混音会把鼓/贝斯/泛音也转成音符，杂音较多；要更干净请用「分离后分轨」（CPU 上较慢）');
    }
    emit('done', 1, { label: '识别完成' });
    return { mode, ir, stems: [], perStem: [], warnings, timings, totalMs: now() - t0 };
  }

  /* ---- 分离 + 分轨识别 ---- */
  if (!o.separation) throw new PipelineError('no-service', '分离模式需要本地分离服务（server/separate）');
  const reuse = !!(o.reuseStems && o.reuseStems.length);
  let sepInfo = null;
  if (!reuse){
    try {
      /* 用户明确选了「分离后分轨」：强制重测，不被「自动」模式留下的失败缓存挡住 */
      sepInfo = await o.separation.health({ timeoutMs: o.healthTimeoutMs || 3000, force: o.mode === 'separate' });
      if (sepInfo.error && !sepInfo.modelLoaded) throw new Error(sepInfo.error);
    } catch (e){
      throw new PipelineError('unreachable', e.message || '分离服务不可用');
    }
  }
  check();

  let file = reuse ? null : (o.file || (o.getFile ? await o.getFile() : null));
  if (!file && !reuse){
    emit('encode', 0.02, { label: '准备上传（编码 WAV）' });
    const te = now();
    const blob = await encodeWavAsync(decoded.buffer, {
      onProgress: p => emit('encode', 0.02 + p * 0.03, { label: '准备上传（编码 WAV）' }),
      signal: { get aborted(){ return !!(o.shouldCancel && o.shouldCancel()) } }
    });
    const base = ((decoded.file && decoded.file.name) || 'audio').replace(/\.[a-z0-9]+$/i, '');
    file = new File([blob], base + '.wav', { type: 'audio/wav' });
    timings.encodeMs = now() - te;
  }
  check();

  const stemIds = o.stemIds && o.stemIds.length ? o.stemIds.slice() : STEM_IDS.slice();
  let stems = [];
  if (reuse){
    stems = o.reuseStems;
  } else {
    const ts = now();
    emit('separate', 0.06, { label: '上传音频…' });
    stems = await o.separation.separate(file, {
      stems: stemIds,
      sr: 22050,
      channels: 1,
      shouldCancel: o.shouldCancel,
      onProgress: (p, info) => {
        const stage = (info && info.stage) || 'infer';
        const q = info && info.queue ? ('（队列 ' + info.queue + '）') : '';
        let label = STAGE_LABEL[stage] || '分离中';
        if (info && info.cached) label = '读取缓存';
        if (stage === 'infer') label = '分离中';
        emit('separate', 0.06 + p * 0.52, { label: label + q, sepStage: stage, queue: info && info.queue });
      }
    });
    timings.separateMs = now() - ts;
  }
  check();
  if (!stems.length) throw new PipelineError('no-stems', '分离服务没有返回任何 stem');

  const wanted = (o.stemIds && o.stemIds.length ? o.stemIds : autoSelectStems(stems, { includeDrums: o.includeDrums }));
  const chosen = stems.filter(s => wanted.indexOf(s.id) >= 0);
  if (!chosen.length) throw new PipelineError('no-stems', '没有选择任何 stem');
  const autoWanted = !(o.stemIds && o.stemIds.length);
  if (autoWanted && wanted.length === 1 && wanted[0] === 'vocals'){
    warnings.push('默认只识别人声；鼓组/贝斯/其他可在 stem 行勾选后点「重新识别勾选的 stem」（鼓组用打击乐专用识别）');
  } else {
    for (const s of stems){
      if (wanted.indexOf(s.id) < 0){
        const db = s.rmsDb != null ? +s.rmsDb : null;
        warnings.push('跳过 stem「' + stemLabel(s.id) + '」' + (db != null ? '（能量 ' + db.toFixed(1) + ' dB）' : ''));
      }
    }
  }

  /* 下载全部 stem（不是只下载本次要识别的）：体积已经很小（22050 单声道），
     这样面板能列出完整四路、改勾选后可以「重新识别」而不用再分离/再下载。 */
  let loaded = [];
  if (reuse){
    loaded = stems.map(s => Object.assign({}, s));
    emit('download', 0.62, { label: '使用已加载的 stem' });
  } else {
    const td = now();
    loaded = await o.separation.fetchStems(stems, {
      concurrency: 3,
      shouldCancel: o.shouldCancel,
      onProgress: ev => {
        const frac = (ev.done + (ev.pct || 0)) / Math.max(1, ev.total);
        emit('download', 0.60 + frac * 0.12, { label: '下载 stem ' + Math.min(ev.total, ev.done + 1) + '/' + ev.total + '（' + stemLabel(ev.id) + '）' });
      }
    });
    timings.downloadMs = now() - td;
  }
  check();
  const runList = loaded.filter(s => wanted.indexOf(s.id) >= 0);
  if (!runList.length) throw new PipelineError('no-stems', '没有选择任何 stem');

  const perStem = [];
  const tt = now();
  for (let i = 0; i < runList.length; i++){
    check();
    const st = runList[i];
    const span = 0.98 - 0.72;
    emit('transcribe', 0.72 + (i / runList.length) * span, {
      label: '识别 stem ' + (i + 1) + '/' + runList.length + '（' + stemLabel(st.id) + '）',
      stemIndex: i, stemTotal: runList.length
    });
    const isDrumStem = st.id === 'drums' || st.instrument === 'drums';
    let ir;
    if (o.stemBackend){
      /* MT3 stem-first mode: caller runs the recognition engine per separated stem;
         the engine service receives a stem hint and must return the stem's single track. */
      const label = '识别 stem ' + (i + 1) + '/' + runList.length + '（' + stemLabel(st.id) + ' · 分轨优先）';
      emit('transcribe', 0.72 + (i / runList.length) * span, { label, stemIndex: i, stemTotal: runList.length });
      ir = await o.stemBackend({
        stem: st, index: i, total: runList.length,
        onProgress: p => emit('transcribe', 0.72 + ((i + Math.max(0, Math.min(1, p))) / runList.length) * span, {
          label, stemIndex: i, stemTotal: runList.length
        }),
        shouldCancel: o.shouldCancel
      });
      if (ir && Array.isArray(ir.warnings)) {
        for (const w of ir.warnings) {
          const sw = String(w);
          if (warnings.indexOf(sw) < 0) warnings.push(sw);
        }
      }
    } else if (isDrumStem){
      /* 鼓组 stem 走专用打击乐识别（onset + 频段分类），不走 Basic Pitch 音高模型 */
      const label = '识别 stem ' + (i + 1) + '/' + runList.length + '（' + stemLabel(st.id) + ' · 鼓点）';
      emit('transcribe', 0.72 + (i / runList.length) * span, { label, stemIndex: i, stemTotal: runList.length });
      ir = await transcribeDrums(st.samples, {
        sampleRate: st.sampleRate || 22050,
        onProgress: p => emit('transcribe', 0.72 + ((i + Math.max(0, Math.min(1, p))) / runList.length) * span, {
          label, stemIndex: i, stemTotal: runList.length
        }),
        shouldCancel: o.shouldCancel
      });
    } else {
      ir = await backend.transcribe(st.samples, backendOpts, {
        onProgress: p => emit('transcribe', 0.72 + ((i + Math.max(0, Math.min(1, p))) / runList.length) * span, {
          label: '识别 stem ' + (i + 1) + '/' + runList.length + '（' + stemLabel(st.id) + '）',
          stemIndex: i, stemTotal: runList.length
        }),
        onPartial: ir2 => {
          if (o.onPartial) o.onPartial(ir2, { stemIndex: i, stemTotal: runList.length, stemId: st.id });
        },
        shouldCancel: o.shouldCancel
      });
    }
    const stats = irStats(ir);
    const metaFrom = (typeof o.stemMeta === 'function') ? (o.stemMeta(st, ir) || {}) : {};
    const entry = {
      id: st.id,
      name: metaFrom.name || stemLabel(st.id),
      instrument: metaFrom.instrument || (STEM_META[st.id] || {}).instrument,
      ir, stats, samples: st.samples,
      organization: (ir.source && ir.source.trackOrganization) || null
    };
    perStem.push(entry);
    if (!stats.notes) warnings.push('stem「' + stemLabel(st.id) + '」没有识别到音符');
  }
  timings.transcribeMs = now() - tt;
  check();

  const merged = buildMergedIR(perStem, {
    roles: o.roles, timeMap: o.timeMap || { bpm: o.bpm || 120, beats: [], meterN: 4, meterD: 4, source: 'manual' },
    warnings, sepInfo, duration: decoded.duration
  });
  emit('done', 1, { label: '识别完成' });
  return { mode, ir: merged, stems, loadedStems: loaded, transcribedIds: runList.map(s => s.id), perStem, warnings, timings, totalMs: now() - t0, sepInfo };
}

export function buildMergedIR(perStem, opts){
  const o = opts || {};
  const roles = {};
  const tracks = [];
  let duration = o.duration || 0;
  perStem.forEach((s, i) => {
    const meta = STEM_META[s.id] || {};
    const role = (o.roles && o.roles[s.id]) || meta.role || 'lead';
    roles[s.id] = role;
    const irTracks = (s.ir && s.ir.tracks) || [];
    if (!irTracks.length) return;
    if (s.ir.duration > duration) duration = s.ir.duration;
    const useTrackMeta = irTracks.length > 1;
    irTracks.forEach((t, j) => {
      tracks.push({
        id: 'stem-' + i + '-' + j,
        name: useTrackMeta ? ((s.name ? s.name + ' · ' : '') + (t.name || ('Stem ' + (i + 1)))) : (s.name || meta.label || t.name || ('Stem ' + (i + 1))),
        instrument: useTrackMeta ? (t.instrument || s.instrument || meta.instrument || 'unknown') : (s.instrument || meta.instrument || t.instrument || 'unknown'),
        role: useTrackMeta ? (t.role || role) : role,
        sourceRole: s.id,
        source: Object.assign({}, (t && t.source) || {}, {
          stem: s.id,
          backend: (s.ir && s.ir.source && s.ir.source.backend) || '',
          model: (s.ir && s.ir.source && s.ir.source.model) || ''
        }),
        events: t.events
      });
    });
  });
  const sep = o.sepInfo || {};
  return createEventIR({
    duration,
    source: {
      backend: 'multi-stem+transcribe', backendVersion: '2',
      model: sep.model || '', modelVersion: sep.version || '',
      device: sep.device || '', engine: sep.engine || '',
      recognizer: (perStem[0] && perStem[0].ir && perStem[0].ir.source && perStem[0].ir.source.model) || '',
      stemOrganizations: perStem.map(s => ({ id: s.id, organization: s.organization || null })),
      createdAt: new Date().toISOString(),
      stems: perStem.map(s => ({ id: s.id, notes: s.stats ? s.stats.notes : 0, role: roles[s.id] }))
    },
    tracks,
    warnings: (o.warnings || []).slice(),
    timeMap: o.timeMap
  });
}

function now(){ return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now() }
