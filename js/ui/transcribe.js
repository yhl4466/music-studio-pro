/* [ui/transcribe.js] 音频识别 · 复音转录面板
   =========================================================================
   数据流：音频 → 22050 单声道 → 识别后端（Basic Pitch / 单旋律 DSP）→ Event IR
          → 可逆过滤/人工校正 → 导入适配器 → 工程音轨
   UI **只认 Event IR**，不认任何模型的私有结构；换后端不需要改这里。
   编辑规则：过滤只影响"显示/导入"，不删除原始事件；删除/拖动直接改 Event IR，
   所以调完阈值看不见的音还会回来（可逆）。
   ========================================================================= */
import { proj, SPB } from '../core/state.js';
import { noteNameOf, ENGINE_DEF } from '../core/theory.js';
import { clamp, toast, icon } from '../core/util.js';
import { stopPlay } from '../audio/engine.js';
import { synthVoice } from '../audio/synth.js';
import { transcribeAudioContext, friendlyMessage } from '../audio/transcribe/index.js';
import {
  listBackends, createBackend, decodeForTranscription, filterIR, quantizeIR, irStats, noteEvent, cleanupIR, validateIR
} from '../transcribe/index.js';
import { AiEngineManager, Mt3Adapter, MT3_ENGINE_SPEC } from '../ai/index.js';
import { importEventIR, previewImportIR, stepSeconds, gridFitsPat } from '../io/eventimport.js';
import { GRIDS, gridSeconds, estimateTempo, suggestGrid } from '../transcribe/rhythm.js';
import { SeparationService, DEFAULT_SEPARATION_BASE, STEM_META } from '../transcribe/separate.js';
import { runTranscribePipeline, PIPELINE_MODES } from '../transcribe/pipeline.js';
import { encodeWavAsync } from '../transcribe/audio.js';

const ROLE_OPTS = [['lead','主旋律 Lead'],['custom','自定义 Custom'],['arp','琶音 Arp'],['pad','和弦垫 Pad'],['bass','贝斯 Bass'],['drum','鼓组 Drum']];
const GRID_OPTS = [['1/4','1/4'],['1/8','1/8'],['1/16','1/16'],['1/32','1/32'],['t8','八分三连'],['t16','十六分三连'],['d8','附点八分'],['d16','附点十六分'],['auto','自动'],['off','不量化']];
const PITCH_OPTS = (() => { const a=[]; for(let m=21;m<=108;m++) a.push([m, noteNameOf(m)]); return a; })();
const NOTECOL = ['#ff7ac8','#22ffd6','#7c6cff','#3aa0ff','#ffc46b','#9fe870','#ff6b81','#5ee0ff'];
/* 识别灵敏度预设：直接映射到 Basic Pitch Worker 的阈值（见 basicpitch.worker.js）。
   降噪：提高 onset/frame 阈值 + 最短 15 帧，明显减少泛音/瞬态误检；
   灵敏：给轻声/弱起留更多音，代价是杂音变多。 */
const SENS_PRESET = {
  denoise: { onsetThresh: 0.65, frameThresh: 0.45, minNoteFrames: 15 },
  standard: { onsetThresh: 0.5, frameThresh: 0.3, minNoteFrames: 11 },
  sensitive: { onsetThresh: 0.4, frameThresh: 0.22, minNoteFrames: 8 }
};
const DEFAULT_MT3_URL = 'http://127.0.0.1:8792';

let S = null;
/* 后端实例（含 Worker 与已加载的模型）跨面板复用：
   重开面板秒开、也避开"反复创建/销毁 Worker 后 WASM 偶发卡死"的环境问题。
   内存代价是一个常驻 Worker（模型约 0.9MB，tfjs 运行时数十 MB）。 */
const backendPool = new Map();

export function openAudioTranscribe(){
  if (S) return;
  try { stopPlay() } catch (e) {}
  S = {
    root: null, els: {},
    decoded: null,
    ir: null,                 // Event IR（原始识别结果）
    backendId: 'basicpitch', backend: null, backendCache: {},
    backends: listBackends(),
    filters: { minConfidence: 0.30, minDuration: 0.05, minPitch: 21, maxPitch: 108 },
    timeMap: null,
    sep: null, stems: [], stemAudio: null, stemPick: null, roles: {},
    uploadFile: null, uploadFor: '',
    running: false, cancelRequested: false,
    progress: { pct: 0, label: '', start: 0, raf: 0 },
    quantize: { enabled: false, grid: '1/16', strength: 1 },
    bpm: proj.bpm || 120,
    sel: null, waveDrag: null, playPos: 0,
    view: { a: 0, b: 0 },
    roll: { a: 0, b: 0, lo: 48, hi: 72 },
    audio: null, audioTimer: 0,
    notePlay: null, job: null,
    drag: null, selNote: null, undo: [], nid: 1,
    timings: null, warnings: [], perStem: [],
    mt3: {
      url: DEFAULT_MT3_URL, manager: null, adapter: null, probe: null,
      loaded: false, loading: false, running: false, task: null, modelVersion: '', unsub: []
    }
  };
  buildDom();
  wire();
  window.addEventListener('resize', onResize);
  document.addEventListener('keydown', onKeyDown, true);
  updateAll();
}

function closePanel(){
  if (!S) return;
  const s = S;
  s.cancelRequested = true;
  try { if (s.sep) s.sep.cancel() } catch (e) {}
  try { if (s.stemAudio) s.stemAudio.stop() } catch (e) {}
  try { if (s.backend) s.backend.cancel() } catch (e) {}
  try { if (s.mt3 && s.mt3.task) s.mt3.task.cancel() } catch (e) {}
  /* 注意：这里**不销毁后端**。模型与 Worker 留在 backendPool 里复用（重开秒开）；
     真正释放由浏览器在页面关闭时完成，或用户点「释放模型」。 */
  try { stopAudio() } catch (e) {}
  try { stopNotePlay() } catch (e) {}
  window.removeEventListener('resize', onResize);
  document.removeEventListener('keydown', onKeyDown, true);
  const scrim = s.root.querySelector('.atp-scrim');
  let animated = false;
  try { animated = !!(scrim && getComputedStyle(scrim).animationName && getComputedStyle(scrim).animationName !== 'none') } catch (e) {}
  if (!animated) { s.root.remove(); S = null; return }
  scrim.classList.add('closing');
  scrim.addEventListener('animationend', () => { s.root.remove(); if (S === s) S = null }, { once: true });
  setTimeout(() => { try { s.root.remove() } catch (e) {} if (S === s) S = null }, 700);
}

/* =========================================================================
   DOM
   ========================================================================= */
function buildDom(){
   const backendOpts = S.backends.map(b => '<option value="' + b.id + '">' + esc(b.label) + '</option>').join('');
   const modeOpts = PIPELINE_MODES.map(m => '<option value="' + m.id + '"' + (m.id === 'auto' ? ' selected' : '') + '>' + esc(m.label) + '</option>').join('');
   const roleOpts = ROLE_OPTS.map(r => '<option value="' + r[0] + '">' + r[1] + '</option>').join('');
   const gridOpts = GRID_OPTS.map(g => '<option value="' + g[0] + '">' + g[1] + '</option>').join('');
  const loOpts = PITCH_OPTS.map(p => '<option value="' + p[0] + '"' + (p[0] === 21 ? ' selected' : '') + '>' + p[1] + '</option>').join('');
  const hiOpts = PITCH_OPTS.map(p => '<option value="' + p[0] + '"' + (p[0] === 108 ? ' selected' : '') + '>' + p[1] + '</option>').join('');
  const html =
  '<div class="atp-scrim"><div class="atp-card" role="dialog" aria-modal="true" aria-label="音频识别 · 复音转录">' +
    '<div class="atp-head">' +
      '<div><div class="atp-title">' + icon('wave') + ' 音频识别 · 复音转录</div>' +
      '<div class="atp-sub">本地解码 → Basic Pitch 复音识别 → 可逆过滤与人工校正 → 作为新音轨进入工程（不上传音频）</div></div>' +
      '<button class="atp-x" id="atpX" title="关闭 (Esc)" aria-label="关闭">' + icon('close') + '</button>' +
    '</div>' +
    '<div class="atp-body">' +
      '<div class="atp-drop" id="atpDrop" tabindex="0" role="button" aria-label="选择音频文件">' +
        '<input type="file" id="atpFile" accept=".wav,.wave,.mp3,.m4a,.mp4,.aac,.flac,.ogg,.oga,.opus,.webm">' +
        '<div class="atp-dropIcon">' + icon('tape') + '</div>' +
        '<div class="atp-dropT">选择音频文件 / 把文件拖到这里</div>' +
        '<div class="atp-dropS">WAV · MP3 · FLAC · M4A(AAC) · OGG · 全部在本机解码</div>' +
      '</div>' +
      '<div class="atp-info" id="atpInfo">还没有选择文件。Basic Pitch 擅长钢琴/吉他/人声等复音与单旋律素材。</div>' +
      '<div class="atp-sec" id="atpWaveSec" hidden>' +
        '<div class="atp-secHead"><span>' + icon('wave') + ' 原始音频</span><span class="atp-dim">拖动框选片段（只识别选区）· 点击定位播放头</span></div>' +
        '<canvas class="atp-waveCanvas" id="atpWave"></canvas>' +
        '<div class="atp-bar">' +
          '<button class="btn sm" id="atpPlay">' + icon('play') + ' 试听</button>' +
          '<span class="atp-mono" id="atpTime">0:00.0 / 0:00.0</span>' +
          '<span class="atp-sep"></span>' +
          '<button class="btn sm" id="atpZoomOut" title="缩小时间轴">−</button>' +
          '<button class="btn sm" id="atpZoomIn" title="放大时间轴">＋</button>' +
          '<button class="btn sm" id="atpZoomFit">全曲</button>' +
          '<span class="atp-sep"></span>' +
          '<span class="atp-dim" id="atpSelInfo">未选择片段</span>' +
          '<button class="btn sm" id="atpSelClear" disabled>清除选区</button>' +
        '</div>' +
      '</div>' +
      '<div class="atp-sec" id="atpParamSec" hidden>' +
        '<div class="atp-secHead"><span>' + icon('target') + ' 识别方式与引擎</span><span class="atp-dim" id="atpModelInfo"></span></div>' +
        '<div class="atp-params">' +
          '<label>方式 <select id="atpPipeMode">' + modeOpts + '</select></label>' +
          '<label class="atp-check" id="atpLongSepWrap" title="长曲（>2 分钟）默认分离人声：更干净但慢；取消勾选改为快速直接识别（杂音多）"><input type="checkbox" id="atpLongSep" checked> 长曲也分离</label>' +
          '<label>引擎 <select id="atpBackend">' + backendOpts + '</select></label>' +
          '<label>分块 <select id="atpChunk"><option value="4">4 秒</option><option value="6" selected>6 秒</option><option value="10">10 秒</option></select></label>' +
          '<label title="控制 Basic Pitch 的起音/帧阈值：降噪=少检泛音（可能漏轻声）；标准=官方默认；灵敏=多检弱音但杂音更多">灵敏度 <select id="atpSens"><option value="denoise">降噪</option><option value="standard" selected>标准（推荐）</option><option value="sensitive">灵敏</option></select></label>' +
          '<label>范围 <select id="atpScope"><option value="all">整段音频</option><option value="sel">仅选中片段</option></select></label>' +
          '<span class="atp-dim" id="atpBackendDesc"></span>' +
        '</div>' +
        '<div class="atp-bar">' +
          '<span class="atp-dim">分离服务</span>' +
          '<input type="url" id="atpSepUrl" class="atp-url" value="' + DEFAULT_SEPARATION_BASE + '" title="本地 Demucs 服务地址；不存在也能用直接识别">' +
          '<button class="btn sm" id="atpSepCheck">检测</button>' +
          '<span class="atp-dim" id="atpSepStatus">未检测 · 不启动分离服务也能直接识别</span>' +
        '</div>' +
        '<div class="atp-stems" id="atpStemBox" hidden></div>' +
        '<div class="atp-bar">' +
          '<button class="btn acc" id="atpRun">' + icon('sparkle') + ' 开始识别</button>' +
          '<button class="btn sm" id="atpStop" disabled>停止</button>' +
          '<button class="btn sm" id="atpStemRun" hidden title="不重新分离，直接对已勾选的 stem 再识别一次">重新识别勾选的 stem</button>' +
          '<div class="atp-prog"><div class="atp-progFill" id="atpProg"></div></div>' +
          '<span class="atp-dim" id="atpProgT">尚未识别</span>' +
        '</div>' +
        '<div class="atp-dim" id="atpStemHint" style="margin-top:4px"></div>' +
      '</div>' +
      '<div class="atp-sec" id="atpMt3Sec">' +
        '<div class="atp-secHead"><span>' + icon('sparkle') + ' YourMT3+ 本地服务</span><span class="atp-dim" id="atpMt3Status">未检测</span></div>' +
        '<div class="atp-bar">' +
          '<span class="atp-dim">服务</span>' +
          '<input type="url" id="atpMt3Url" class="atp-url" value="' + DEFAULT_MT3_URL + '" title="YourMT3+ 本地 Python 服务地址；运行 server/ai/mt3/service.py 后点检测">' +
          '<button class="btn sm" id="atpMt3Check">检测</button>' +
          '<button class="btn sm" id="atpMt3Load">加载模型</button>' +
          '<button class="btn sm" id="atpMt3Unload">卸载模型</button>' +
        '</div>' +
        '<div class="atp-bar">' +
          '<button class="btn acc" id="atpMt3Run" disabled>' + icon('sparkle') + ' 用 YourMT3+ 识别</button>' +
          '<button class="btn sm" id="atpMt3Stop" disabled>取消</button>' +
          '<label title="preserve=保留模型程序轨；conservative=仅合并强证据碎片；automatic=自动吸收碎片并去除可追溯的重复音">轨道整理 <select id="atpMt3TrackPolicy"><option value="automatic" selected>自动整理</option><option value="conservative">保守合并</option><option value="preserve">保留原始</option></select></label>' +
          '<label title="先调用现有 Demucs 分离服务（默认 8787）分成 vocals/drums/bass/other，再分别用 YourMT3+ 识别；服务收到 stem 提示后强制每个 stem 单轨，不再按 Program 拆轨。other 用主音色单轨；长任务每个 batch 保存断点，中断后重新识别同一 stem 可续跑。分离服务不可用时回退直接多轨识别。"><input type="checkbox" id="atpMt3StemFirst" checked> 先分轨再识别</label>' +
          '<label title="默认开启：other stem 通常仍含钢琴/吉他/弦乐/管乐等多种乐器，保留 MT3 的多条 Program 轨道（自动轨道整理仍会合并小碎片），不再强行压成一条；Bass/Vocals/Drums 仍强制单轨。关闭则 other 也强制单轨（旧行为，可能合并真实乐器）。"><input type="checkbox" id="atpMt3OtherMulti" checked> other 保留多轨</label>' +
          '<label title="推荐开启：按 stem 过滤串音/不匹配乐器（如 Bass stem 里的 Electric Piano），other 多轨时去掉少于 10 音的碎片轨并去除跨 Program 重复音；被过滤的音符来源仍保留在 Event IR 的 trackOrganization 诊断中。关闭则保留模型原始 Program 输出（更杂乱）。"><input type="checkbox" id="atpMt3Strict" checked> 严格整理</label>' +
        '</div>' +
        '<div class="atp-dim" id="atpMt3AudioInfo" style="margin-top:4px">未载入音频</div>' +
        '<div class="atp-dim" id="atpMt3Hint" style="margin-top:4px">首次加载约 30 秒；3 秒音频约 4 秒。识别结果是 MIDI program 轨道（不是 Demucs 四轨 stem 分离结果）；长音频按约 2.048 秒窗口分段推理。</div>' +
      '</div>' +
      '<div class="atp-sec" id="atpResSec" hidden>' +
        '<div class="atp-secHead"><span>' + icon('note') + ' 识别结果</span><span class="atp-dim" id="atpStat"></span></div>' +
        '<div class="atp-rollBar">' +
          '<label>BPM <input type="number" id="atpBpm" min="40" max="220" step="0.1"></label>' +
          '<button class="btn sm" id="atpDetectBpm" title="用音频起音包络估计 BPM（可手改）">分析 BPM</button>' +
          '<span class="atp-sep"></span>' +
          '<label>置信度 ≥ <input type="range" id="atpConf" min="0" max="95" step="1" value="30"><span class="v" id="atpConfV">0.30</span></label>' +
          '<label>最短 <input type="number" id="atpMinDur" min="0" max="2000" step="10" value="50"> ms</label>' +
          '<label>音域 <select id="atpLo"></select>–<select id="atpHi"></select></label>' +
          '<button class="btn sm" id="atpClean" title="保守去除重复音/八度泛音（可 Ctrl+Z 撤销）">去杂音</button>' +
          '<button class="btn sm" id="atpResetFilter" title="恢复默认过滤">复位过滤</button>' +
        '</div>' +
        '<canvas class="atp-rollCanvas" id="atpRoll"></canvas>' +
        '<div class="atp-rollHint">滚轮平移 · Ctrl+滚轮缩放 · 拖音符改音高/起点 · 拖右边缘改时值 · 双击空白加音 · Delete 删除；过滤只影响显示，不删原始事件</div>' +
        '<div class="atp-rollBar" style="margin-top:8px">' +
          '<button class="btn sm" id="atpZoomFitRoll">适配</button>' +
          '<span class="atp-sep"></span>' +
          '<button class="btn sm" id="atpTransDown">−12</button>' +
          '<button class="btn sm" id="atpTransUp">+12</button>' +
          '<button class="btn sm" id="atpUndo" disabled>撤销</button>' +
          '<button class="btn sm" id="atpNoteDel">' + icon('trash') + ' 删除选中</button>' +
          '<span class="atp-sep"></span>' +
          '<button class="btn sm" id="atpPlayNotes">' + icon('play') + ' 试听音符</button>' +
        '</div>' +
      '</div>' +
      '<div class="atp-sec" id="atpImpSec" hidden>' +
        '<div class="atp-secHead"><span>' + icon('folder') + ' 导入工程</span><span class="atp-dim" id="atpImpInfo"></span></div>' +
        '<div class="atp-params">' +
          '<label>音色角色 <select id="atpRole">' + roleOpts + '</select></label>' +
          '<label>时间 <select id="atpMode"><option value="exact" selected>保留原始时间（精确时值 · 支持复音）</option><option value="quantized">吸附到节奏网格（保留复音 · 时间仍为秒音符）</option></select></label>' +
          '<label>网格 <select id="atpGrid">' + gridOpts + '</select></label>' +
          '<label>量化强度 <input type="range" id="atpStrength" min="0" max="100" step="5" value="100"><span class="v" id="atpStrengthV">100%</span></label>' +
          '<label class="atp-check"><input type="checkbox" id="atpApplyBpm" checked> 应用 BPM</label>' +
          '<label>导入方式 <select id="atpTargetMode"><option value="new">追加为新音轨</option><option value="replace">清除目标旧轨，替换为新识别轨</option><option value="merge">合并到目标音轨</option></select></label>' +
          '<label id="atpTargetWrap" style="display:none">目标 <select id="atpTargetTrack"></select></label>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="atp-foot">' +
      '<span class="atp-status" id="atpStatus">就绪</span>' +
      '<div class="atp-footBtns">' +
        '<button class="btn" id="atpClose">关闭</button>' +
        '<button class="btn acc" id="atpImport" disabled>' + icon('check') + ' 导入为新音轨</button>' +
      '</div>' +
    '</div>' +
  '</div></div>';
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.appendChild(root);
  S.root = root;
  const ids = ['atpX','atpDrop','atpFile','atpInfo','atpWaveSec','atpWave','atpPlay','atpTime','atpZoomOut','atpZoomIn','atpZoomFit','atpSelInfo','atpSelClear',
    'atpParamSec','atpPipeMode','atpLongSepWrap','atpLongSep','atpBackend','atpBackendDesc','atpChunk','atpSens','atpScope','atpModelInfo','atpRun','atpStop','atpProg','atpProgT',
    'atpSepUrl','atpSepCheck','atpSepStatus','atpStemBox','atpStemRun','atpStemHint','atpResSec','atpStat','atpBpm','atpConf','atpConfV','atpMinDur','atpLo','atpHi','atpClean','atpResetFilter','atpRoll','atpZoomFitRoll','atpTransDown','atpTransUp','atpUndo','atpNoteDel','atpPlayNotes',
    'atpImpSec','atpRole','atpMode','atpGrid','atpStrength','atpStrengthV','atpApplyBpm','atpImpInfo','atpTargetMode','atpTargetTrack','atpTargetWrap','atpDetectBpm',
    'atpMt3Sec','atpMt3Url','atpMt3Check','atpMt3Status','atpMt3Load','atpMt3Unload','atpMt3Run','atpMt3Stop','atpMt3Hint','atpMt3TrackPolicy','atpMt3AudioInfo','atpMt3StemFirst','atpMt3OtherMulti','atpMt3Strict',
    'atpStatus','atpClose','atpImport'];
  for (const id of ids) S.els[id] = root.querySelector('#' + id);
  /* 音域下拉选项是动态生成的（省 markup 体积） */
  S.els.atpLo.innerHTML = loOpts;
  S.els.atpHi.innerHTML = hiOpts;
  S.pal = readPalette();
}

function readPalette(){
  const cs = getComputedStyle(document.documentElement);
  const v = (n, f) => cs.getPropertyValue(n).trim() || f;
  return {
    well: v('--well', 'rgba(0,0,0,.3)'), line: v('--line', '#23272d'), line2: v('--line2', '#33373d'),
    txt: v('--txt', '#eceef1'), dim: v('--dim', '#80868f'), mut: v('--mut', '#9ba1ab'),
    acc: v('--acc', '#18d1ff'), acc3: v('--acc3', '#77def9'), good: v('--good', '#35c98f'),
    bad: v('--bad', '#e5484d'), card2: v('--card2', '#191d22'), piano: v('--piano', '#0c0d10')
  };
}
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])) }
/* =========================================================================
   事件绑定
   ========================================================================= */
function wire(){
  const E = S.els;
  E.atpX.onclick = closePanel;
  E.atpClose.onclick = closePanel;
  E.atpDrop.onclick = () => E.atpFile.click();
  E.atpDrop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); E.atpFile.click(); } };
  E.atpFile.onchange = e => { const f = e.target.files && e.target.files[0]; if (f) loadFile(f); e.target.value = ''; };
  ['dragenter','dragover'].forEach(t => E.atpDrop.addEventListener(t, e => { e.preventDefault(); E.atpDrop.classList.add('over'); }));
  ['dragleave','drop'].forEach(t => E.atpDrop.addEventListener(t, e => { e.preventDefault(); E.atpDrop.classList.remove('over'); }));
  E.atpDrop.addEventListener('drop', e => { const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) loadFile(f); });
  E.atpPlay.onclick = () => { if (S.audio) stopAudio(); else startAudio(); };
  E.atpZoomIn.onclick = () => { zoomWave(1.6); drawWave(); };
  E.atpZoomOut.onclick = () => { zoomWave(1 / 1.6); drawWave(); };
  E.atpZoomFit.onclick = () => { if (S.decoded) { S.view = { a: 0, b: S.decoded.duration }; drawWave(); } };
  E.atpSelClear.onclick = () => { S.sel = null; updateSelUI(); drawWave(); };
  E.atpBackend.onchange = () => selectBackend(E.atpBackend.value);
  E.atpPipeMode.onchange = () => {
    try { localStorage.setItem('mpPipeMode', E.atpPipeMode.value) } catch (e) {}
    updateRunButton();
  };
  E.atpScope.onchange = () => { updateSelUI(); };
  E.atpRun.onclick = () => {
    /* 已有分离结果时，主按钮也复用它们：之前主按钮会重新走「分离→自动选 stem」，
       而自动选 stem 默认只选人声，于是在 stem 行勾了贝斯/其他再点「开始识别」仍然只转人声。
       这里保持勾选生效；只有重新载入文件（S.stems 被清空）才会重新分离。 */
    const mode = (S && S.els && S.els.atpPipeMode && S.els.atpPipeMode.value) || 'auto';
    const fastLong = mode === 'auto' && S && S.decoded && S.decoded.duration > 120 && S.els.atpLongSep && !S.els.atpLongSep.checked;
    runTranscribe((mode !== 'direct' && !fastLong && S && S.stems && S.stems.length) ? { reuseStems: true } : {});
  };
  E.atpStop.onclick = () => stopTranscribe();
  E.atpBpm.onchange = () => { S.bpm = clamp(+E.atpBpm.value || S.bpm, 40, 220); E.atpBpm.value = S.bpm; drawRoll(); updateResultUI(); };
  E.atpConf.oninput = () => { S.filters.minConfidence = clamp(+E.atpConf.value / 100, 0, 1); E.atpConfV.textContent = S.filters.minConfidence.toFixed(2); applyFilters(); };
  E.atpMinDur.onchange = () => { S.filters.minDuration = clamp((+E.atpMinDur.value || 0) / 1000, 0, 5); applyFilters(); };
  E.atpLo.onchange = () => { S.filters.minPitch = +E.atpLo.value; applyFilters(); };
  E.atpHi.onchange = () => { S.filters.maxPitch = +E.atpHi.value; applyFilters(); };
  E.atpResetFilter.onclick = () => {
    S.filters = { minConfidence: 0.30, minDuration: 0.05, minPitch: 21, maxPitch: 108 };
    E.atpConf.value = 30; E.atpConfV.textContent = '0.30'; E.atpMinDur.value = 50; E.atpLo.value = 21; E.atpHi.value = 108;
    applyFilters();
  };
  E.atpZoomFitRoll.onclick = () => { fitRollView(); drawRoll(); };
  E.atpTransDown.onclick = () => transpose(-12);
  E.atpTransUp.onclick = () => transpose(12);
  E.atpUndo.onclick = undoNotes;
  E.atpNoteDel.onclick = () => deleteSelected();
  E.atpPlayNotes.onclick = () => { if (S.notePlay) stopNotePlay(); else playNotes(); };
  E.atpMode.onchange = () => { S.quantize.enabled = E.atpMode.value !== 'exact'; updateResultUI(); };
  E.atpGrid.onchange = () => { S.quantize.grid = E.atpGrid.value || '1/16'; drawRoll(); updateResultUI(); };
  E.atpTargetMode.onchange = () => { updateTargetUI(); updateResultUI(); };
  E.atpTargetTrack.onchange = () => updateResultUI();
  if (E.atpRole) E.atpRole.onchange = () => { S._targetSig = ''; updateTargetUI(); updateResultUI(); };
  E.atpClean.onclick = () => {
    if (!S || !S.ir) return;
    const r = cleanupIR(S.ir);
    if (!r.dropped){ setStatus('没有发现可清理的重复音/泛音'); return }
    pushUndo();
    S.ir = r.ir;
    S.selNote = null;
    applyFilters();
    setStatus('已去除 ' + r.dropped + ' 个重复/泛音音符（Ctrl+Z 可撤销）', 'ok');
  };
  E.atpDetectBpm.onclick = () => detectBpm();
  E.atpSepCheck.onclick = () => checkSepService(true);
  E.atpSepUrl.onchange = () => { S.sep = null; try { localStorage.setItem('mpSepUrl', E.atpSepUrl.value.trim()) } catch (e) {} };
  E.atpStemRun.onclick = () => runTranscribe({ reuseStems: true, mt3Stem: !!(S && S._mt3StemMode) });
  E.atpLongSep.onchange = () => { try { localStorage.setItem('mpLongSep', E.atpLongSep.checked ? '1' : '0') } catch (e) {} };
  try {
    const u = localStorage.getItem('mpSepUrl');
    if (u) E.atpSepUrl.value = u;
    const mu = localStorage.getItem('mpMt3Url');
    if (mu) {
      E.atpMt3Url.value = mu;
      S.mt3.url = normalizeMt3Url(mu);
    }
    const mp = localStorage.getItem('mpMt3TrackPolicy');
    if (mp && /^(preserve|conservative|automatic)$/.test(mp) && E.atpMt3TrackPolicy) E.atpMt3TrackPolicy.value = mp;
    const sf = localStorage.getItem('mpMt3StemFirst');
    if (sf !== null && E.atpMt3StemFirst) E.atpMt3StemFirst.checked = sf !== '0';
    const om = localStorage.getItem('mpMt3OtherMulti');
    if (om !== null && E.atpMt3OtherMulti) E.atpMt3OtherMulti.checked = om !== '0';
    const st = localStorage.getItem('mpMt3Strict');
    if (st !== null && E.atpMt3Strict) E.atpMt3Strict.checked = st !== '0';
    const ls = localStorage.getItem('mpLongSep');
    if (ls === '0') E.atpLongSep.checked = false;
    const m = localStorage.getItem('mpPipeMode');
    if (m && PIPELINE_MODES.some(x => x.id === m)) E.atpPipeMode.value = m;
  } catch (e) {}
  E.atpStrength.oninput = () => { S.quantize.strength = clamp(+E.atpStrength.value / 100, 0, 1); E.atpStrengthV.textContent = Math.round(S.quantize.strength * 100) + '%'; updateResultUI(); };
  E.atpApplyBpm.onchange = () => { S.quantize.applyBpm = !!E.atpApplyBpm.checked; updateResultUI(); };
  E.atpImport.onclick = () => doImport();
  E.atpMt3Check.onclick = () => probeMt3(true);
  E.atpMt3Load.onclick = () => loadMt3();
  E.atpMt3Unload.onclick = () => unloadMt3();
  E.atpMt3Run.onclick = () => runMt3();
  E.atpMt3Stop.onclick = () => stopMt3();
  E.atpMt3Url.onchange = () => changeMt3Url();
  if (E.atpMt3TrackPolicy) E.atpMt3TrackPolicy.onchange = () => { try { localStorage.setItem('mpMt3TrackPolicy', E.atpMt3TrackPolicy.value) } catch (e) {} };
  if (E.atpMt3StemFirst) E.atpMt3StemFirst.onchange = () => { try { localStorage.setItem('mpMt3StemFirst', E.atpMt3StemFirst.checked ? '1' : '0') } catch (e) {} };
  if (E.atpMt3OtherMulti) E.atpMt3OtherMulti.onchange = () => { try { localStorage.setItem('mpMt3OtherMulti', E.atpMt3OtherMulti.checked ? '1' : '0') } catch (e) {} };
  if (E.atpMt3Strict) E.atpMt3Strict.onchange = () => { try { localStorage.setItem('mpMt3Strict', E.atpMt3Strict.checked ? '1' : '0') } catch (e) {} };
  bindWave();
  bindRoll();
}
function onKeyDown(e){
  if (!S) return;
  if (e.key === 'Escape') { e.preventDefault(); closePanel(); return; }
  const tag = (e.target && e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undoNotes(); }
}
function onResize(){ if (!S) return; drawWave(); drawRoll(); }

/* =========================================================================
   文件载入
   ========================================================================= */
function setStatus(msg, kind){
  if (!S) return;
  const el = S.els.atpStatus;
  el.className = 'atp-status' + (kind ? (' ' + kind) : '');
  el.textContent = msg || '';
  el.title = msg || '';
}
function setInfo(html, isErr){
  const el = S.els.atpInfo;
  el.className = 'atp-info' + (isErr ? ' err' : '');
  el.innerHTML = html;
}
const BP_CP_PREFIX = 'mpAtpCpV1:';
function basicPitchResumeOptions(){
  const E = S && S.els ? S.els : {};
  const sens = SENS_PRESET[E.atpSens && E.atpSens.value] || SENS_PRESET.denoise;
  return Object.assign({ chunkSec: +(E.atpChunk && E.atpChunk.value) || 6, contextSec: 0.5 }, sens);
}
function sampleFingerprint(samples){
  try {
    let h = 2166136261 >>> 0;
    const n = samples ? samples.length : 0;
    const step = Math.max(1, Math.floor(n / 20000));
    for (let i = 0; i < n; i += step) {
      h ^= (Math.round((+samples[i] || 0) * 32767) & 0xffff);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(16);
  } catch (e) { return '0'; }
}
function basicPitchCheckpointKey(opts){
  if (!S || !S.decoded) return '';
  const o = opts || basicPitchResumeOptions();
  const f = S.sourceFile || {};
  const df = S.decoded.file || {};
  const d = S.decoded;
  return BP_CP_PREFIX + [
    S.backendId || '', f.name || df.name || '', (f.size != null ? f.size : (df.size || 0)),
    f.lastModified || 0, (+d.duration || 0).toFixed(3), sampleFingerprint(d.samples),
    o.chunkSec, o.contextSec, o.onsetThresh, o.frameThresh, o.minNoteFrames
  ].join(':');
}
function readBasicPitchCheckpoint(opts){
  try {
    const key = basicPitchCheckpointKey(opts || basicPitchResumeOptions());
    if (!key) return null;
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const cp = JSON.parse(raw);
    if (!cp || cp.v !== 1 || !cp.ir || !(cp.doneSec > 0.01)) return null;
    const chk = validateIR(cp.ir);
    if (!chk.ok) return null;
    return cp;
  } catch (e) { return null; }
}
function writeBasicPitchCheckpoint(cp, opts){
  try {
    const key = basicPitchCheckpointKey(opts || basicPitchResumeOptions());
    if (!key) return;
    const payload = Object.assign({ v: 1, key }, cp, { savedAt: Date.now() });
    const text = JSON.stringify(payload);
    if (text.length > 4.5 * 1024 * 1024) return;
    localStorage.setItem(key, text);
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.indexOf(BP_CP_PREFIX) === 0) keys.push(k);
    }
    if (keys.length > 6) {
      keys.map(k => { let tm = 0; try { tm = JSON.parse(localStorage.getItem(k) || '{}').savedAt || 0; } catch (e) {} return [k, tm]; })
        .sort((a, b) => a[1] - b[1]).slice(0, keys.length - 6)
        .forEach(([k]) => { try { localStorage.removeItem(k); } catch (e) {} });
    }
  } catch (e) { try { console.warn('[atp checkpoint] save failed', e); } catch (_) {} }
}
function clearBasicPitchCheckpoint(opts){
  try {
    const key = basicPitchCheckpointKey(opts || basicPitchResumeOptions());
    if (key) localStorage.removeItem(key);
  } catch (e) {}
}
function mergeBasicPitchIR(base, add, cutoffSec, fullDuration){
  const b = base || { version: 2, tracks: [], warnings: [], source: {} };
  const baseTracks = (b.tracks || []).map(tr => Object.assign({}, tr, { events: (tr.events || []).slice() }));
  const addTracks = (add && add.tracks) || [];
  const seen = new Set();
  baseTracks.forEach(tr => (tr.events || []).forEach(e => seen.add([e.pitch, (+e.onset).toFixed(3), (+e.offset).toFixed(3)].join('|'))));
  const extras = [];
  addTracks.forEach(tr => (tr.events || []).forEach(e => {
    if (+e.onset < cutoffSec - 0.001) return;
    const k = [e.pitch, (+e.onset).toFixed(3), (+e.offset).toFixed(3)].join('|');
    if (seen.has(k)) return;
    seen.add(k);
    extras.push(e);
  }));
  if (!baseTracks.length && addTracks.length) baseTracks.push(Object.assign({}, addTracks[0], { events: [] }));
  const host = baseTracks[0];
  if (!host) return add || b;
  host.events = host.events.concat(extras).sort((x, y) => (+x.onset - +y.onset) || (+x.pitch - +y.pitch) || (+x.offset - +y.offset));
  const out = Object.assign({}, b, {
    duration: Math.max(+fullDuration || 0, +b.duration || 0, +((add && add.duration) || 0)),
    tracks: baseTracks,
    warnings: Array.from(new Set([].concat(b.warnings || [], (add && add.warnings) || []))),
    source: Object.assign({}, b.source || {}, { resumed: true })
  });
  if (!out.timeMap && add && add.timeMap) out.timeMap = add.timeMap;
  return out;
}
function restoreBasicPitchCheckpoint(){
  if (!S || !S.decoded || S.backendId !== 'basicpitch') return null;
  const opts = basicPitchResumeOptions();
  const cp = readBasicPitchCheckpoint(opts);
  if (!cp || !cp.ir) return null;
  S.ir = cp.ir;
  S.els.atpResSec.hidden = false;
  S.els.atpImpSec.hidden = false;
  S.els.atpImport.disabled = false;
  if (!S.roll) S.roll = { a: 0, b: S.decoded.duration, lo: 48, hi: 72 };
  S.roll.a = 0; S.roll.b = S.decoded.duration;
  fitRollView();
  applyFilters();
  return cp;
}
async function loadFile(file){
  if (!S) return;
  setStatus('正在解码 ' + file.name + ' …');
  setInfo('正在解码…');
  try{
    const dec = await decodeForTranscription(file, (stage, p) => {
      if (stage === 'resample') S.els.atpInfo.textContent = '正在重采样到 22050Hz 单声道…';
    });
    if (!S) return;
    S.decoded = dec;
    S.sourceFile = file;      // 分离服务需要原始文件（不解码/不转码）
    S.ir = null; S.undo = []; S.selNote = null; S.playPos = 0; S.timeMap = null; S._targetSig = null;
    S.view = { a: 0, b: dec.duration };
    S.bpm = proj.bpm || 120;
    S.els.atpBpm.value = S.bpm;
    const b = dec.buffer, native = dec.native || {};
    const parts = [
      '<b>' + esc(file.name) + '</b>',
      '时长 ' + fmtTime(dec.duration),
      '解码 ' + (b.sampleRate / 1000).toFixed(2) + ' kHz',
      '声道 ' + b.numberOfChannels
    ];
    if (native.sampleRate && native.sampleRate !== b.sampleRate) parts.push('源 ' + (native.sampleRate / 1000) + ' kHz');
    if (native.bits) parts.push(native.bits + ' bit');
    if (native.codec) parts.push(esc(native.codec));
    parts.push('识别用 22050Hz 单声道');
    if (dec.duration > 120) {
      parts.push('<span style="color:var(--warn)">长曲：自动模式会直接识别（快，但会混入伴奏/泛音）；要干净请选「分离后分轨」，默认只识别人声</span>');
    }
    setInfo(parts.join(' · '));
    S.els.atpWaveSec.hidden = false;
    S.els.atpParamSec.hidden = false;
    /* 新文件：清空 stem / 角色 / 上传缓存（分离结果与文件内容绑定） */
    S.stems = []; S.stemPick = null; S.roles = {}; S.stemAudio = null;
    S.uploadFile = null; S.uploadFor = '';
    S.perStem = []; S.timings = null; S.warnings = [];
    renderStems();
    setSepStatus('未检测 · 不启动分离服务也能直接识别');
    checkSepService(false);
    S.els.atpResSec.hidden = true;
    S.els.atpImpSec.hidden = true;
    S.els.atpStemRun.hidden = true;
    S.els.atpImport.disabled = true;
    updateMt3Buttons();
    updateMt3AudioInfo();
    updateSelUI();
    drawWave();
    const restored = restoreBasicPitchCheckpoint();
    if (restored) {
      const pct = Math.max(0, Math.min(100, Math.round(100 * restored.doneSec / Math.max(0.001, dec.duration))));
      setStatus('已恢复上次 Basic Pitch 进度 ' + pct + '%（' + restored.doneSec.toFixed(1) + 's / ' + dec.duration.toFixed(1) + 's）；点「开始识别」从断点继续，或选择新文件重新开始');
    } else {
      setStatus('已载入音频，点「开始识别」');
    }
  } catch (e){
    S.decoded = null;
    setInfo(esc(friendlyMessage(e)), true);
    setStatus('载入失败', 'err');
    S.els.atpWaveSec.hidden = true;
    S.els.atpParamSec.hidden = true;
    toast('音频载入失败', 'err');
  }
}
function fmtTime(sec){
  sec = Math.max(0, sec || 0);
  const m = Math.floor(sec / 60), s = sec - m * 60;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}

/* =========================================================================
   波形 + 选区 + 试听
   ========================================================================= */
function fitCanvas(cv){
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, cv.clientWidth || 0), h = Math.max(1, cv.clientHeight || 0);
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}
function tAtX(x, w){ return S.view.a + (x / w) * (S.view.b - S.view.a) }
function xAtT(t, w){ return (t - S.view.a) / Math.max(1e-6, S.view.b - S.view.a) * w }

function drawWave(){
  if (!S || S.els.atpWaveSec.hidden) return;
  const cv = S.els.atpWave;
  if (!cv || cv.clientWidth < 20) return;
  const { ctx, w, h } = fitCanvas(cv);
  const P = S.pal;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = P.well; ctx.fillRect(0, 0, w, h);
  if (!S.decoded) return;
  if (S.sel){
    const x0 = clamp(xAtT(S.sel.start, w), 0, w), x1 = clamp(xAtT(S.sel.end, w), 0, w);
    ctx.fillStyle = 'rgba(24,209,255,.14)';
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
  }
  const env = S.decoded.originalPeaks || S.decoded.peaks;
  const buckets = env.buckets;
  const per = S.decoded.buffer.length / buckets;
  const sr = S.decoded.buffer.sampleRate;
  ctx.strokeStyle = P.acc3; ctx.globalAlpha = .85; ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < w; x++){
    const t0 = tAtX(x, w), t1 = tAtX(x + 1, w);
    let i0 = Math.floor(t0 * sr / per), i1 = Math.ceil(t1 * sr / per);
    if (i1 <= i0) i1 = i0 + 1;
    i0 = clamp(i0, 0, buckets - 1); i1 = clamp(i1, 1, buckets);
    let lo = 1, hi = -1;
    for (let i = i0; i < i1; i++){ if (env.min[i] < lo) lo = env.min[i]; if (env.max[i] > hi) hi = env.max[i]; }
    if (hi < lo){ lo = 0; hi = 0; }
    ctx.moveTo(x + .5, h / 2 - lo * h / 2 * 0.94);
    ctx.lineTo(x + .5, h / 2 - hi * h / 2 * 0.94);
  }
  ctx.stroke(); ctx.globalAlpha = 1;
  ctx.strokeStyle = P.line2; ctx.beginPath(); ctx.moveTo(0, h / 2 + .5); ctx.lineTo(w, h / 2 + .5); ctx.stroke();
  if (S.audio || S.playPos > 0){
    const x = xAtT(S.playPos, w);
    if (x >= 0 && x <= w){
      ctx.strokeStyle = P.good; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      ctx.fillStyle = P.good;
      ctx.beginPath(); ctx.moveTo(x - 4, 0); ctx.lineTo(x + 4, 0); ctx.lineTo(x, 6); ctx.closePath(); ctx.fill();
    }
  }
  ctx.strokeStyle = P.line; ctx.lineWidth = 1; ctx.strokeRect(.5, .5, w - 1, h - 1);
}
function updateSelUI(){
  if (!S) return;
  const has = !!S.sel;
  const sp = S.els.atpScope;
  const selOpt = sp.querySelector('option[value="sel"]');
  if (selOpt) selOpt.disabled = !has;
  if (!has && sp.value === 'sel') sp.value = 'all';
  S.els.atpSelInfo.textContent = has
    ? ('选区 ' + fmtTime(S.sel.start) + ' – ' + fmtTime(S.sel.end) + '（' + (S.sel.end - S.sel.start).toFixed(2) + 's）')
    : '未选择片段';
  S.els.atpSelClear.disabled = !has;
  S.els.atpTime.textContent = fmtTime(S.playPos) + ' / ' + fmtTime(S.decoded ? S.decoded.duration : 0);
}
function bindWave(){
  const cv = S.els.atpWave;
  cv.addEventListener('pointerdown', ev => {
    if (!S.decoded) return;
    const r = cv.getBoundingClientRect(), x = ev.clientX - r.left;
    S.waveDrag = { x0: x, x1: x, moved: false, id: ev.pointerId, width: r.width };
    try { cv.setPointerCapture(ev.pointerId); } catch (e) {}
    ev.preventDefault();
  });
  cv.addEventListener('pointermove', ev => {
    if (!S.waveDrag || ev.pointerId !== S.waveDrag.id) return;
    const r = cv.getBoundingClientRect(), x = clamp(ev.clientX - r.left, 0, r.width);
    S.waveDrag.x1 = x;
    if (Math.abs(x - S.waveDrag.x0) > 3) S.waveDrag.moved = true;
    if (S.waveDrag.moved){
      const a = tAtX(S.waveDrag.x0, r.width), b = tAtX(x, r.width);
      S.sel = { start: Math.max(0, Math.min(a, b)), end: Math.min(S.decoded.duration, Math.max(a, b)) };
      updateSelUI(); drawWave();
    }
  });
  const finish = () => {
    if (!S || !S.waveDrag) return;
    const r = cv.getBoundingClientRect();
    const d = S.waveDrag; S.waveDrag = null;
    if (!d.moved){
      const t = clamp(tAtX(d.x0, r.width), 0, S.decoded ? S.decoded.duration : 0);
      if (S.audio) stopAudio();
      S.playPos = t; updateSelUI(); drawWave();
    } else if (S.sel && S.sel.end - S.sel.start < 0.05){
      S.sel = null; updateSelUI(); drawWave();
    }
  };
  cv.addEventListener('pointerup', finish);
  cv.addEventListener('pointercancel', () => { S.waveDrag = null; });
  cv.addEventListener('wheel', ev => {
    if (!S.decoded) return;
    ev.preventDefault();
    const r = cv.getBoundingClientRect(), x = ev.clientX - r.left;
    if (ev.ctrlKey || ev.metaKey) zoomWave(ev.deltaY < 0 ? 1.25 : 1 / 1.25, tAtX(x, r.width));
    else {
      const span = S.view.b - S.view.a, dt = (ev.deltaY + ev.deltaX) * span / 900;
      const na = clamp(S.view.a + dt, 0, Math.max(0, S.decoded.duration - span));
      S.view = { a: na, b: na + span };
    }
    drawWave();
  }, { passive: false });
}
function zoomWave(factor, anchor){
  if (!S.decoded) return;
  const dur = S.decoded.duration, span = S.view.b - S.view.a;
  const ns = clamp(span / factor, 0.2, dur);
  const at = anchor != null ? anchor : (S.view.a + S.view.b) / 2;
  let na = at - ((at - S.view.a) / span) * ns;
  na = clamp(na, 0, Math.max(0, dur - ns));
  S.view = { a: na, b: na + ns };
  updateSelUI();
}
function startAudio(){
  if (!S || !S.decoded) return;
  try{
    const ctx = transcribeAudioContext();
    if (ctx.state === 'suspended') ctx.resume();
    let from = S.playPos || 0;
    if (S.sel && (from < S.sel.start || from >= S.sel.end)) from = S.sel.start;
    if (from >= S.decoded.duration - 0.02) from = 0;
    const src = ctx.createBufferSource();
    src.buffer = S.decoded.buffer;
    const g = ctx.createGain(); g.gain.value = 0.9;
    src.connect(g); g.connect(ctx.destination);
    const when = ctx.currentTime + 0.03;
    if (S.sel) src.start(when, from, Math.max(0.05, S.sel.end - from));
    else src.start(when, from);
    S.audio = { src, g, from, when };
    src.onended = () => { if (S && S.audio && S.audio.src === src){ S.audio = null; S.playPos = S.sel ? S.sel.end : 0; afterAudioStop(); } };
    S.els.atpPlay.innerHTML = icon('close') + ' 停止';
    tickAudio();
    if (S.audioTimer) clearInterval(S.audioTimer);
    S.audioTimer = setInterval(tickAudio, 40);
  } catch (e){ setStatus('试听失败：' + (e.message || e), 'err'); }
}
function tickAudio(){
  if (!S || !S.audio) return;
  const ctx = transcribeAudioContext();
  S.playPos = clamp(S.audio.from + Math.max(0, ctx.currentTime - S.audio.when), 0, S.decoded.duration);
  S.els.atpTime.textContent = fmtTime(S.playPos) + ' / ' + fmtTime(S.decoded.duration);
  drawWave();
}
function stopAudio(){
  if (!S || !S.audio) return;
  const a = S.audio; S.audio = null;
  try { a.g.disconnect(); } catch (e) {}
  try { a.src.stop(); } catch (e) {}
  if (S.audioTimer){ clearInterval(S.audioTimer); S.audioTimer = 0; }
  afterAudioStop();
}
function afterAudioStop(){
  if (!S) return;
  S.els.atpPlay.innerHTML = icon('play') + ' 试听';
  updateSelUI(); drawWave();
}
/* =========================================================================
   后端与识别
   ========================================================================= */
function backendSpec(id){
  return S.backends.find(b => b.id === id) || S.backends[0];
}
function selectBackend(id){
  if (!S || S.backendId === id) return;
  S.backendId = id;
  const spec = backendSpec(id);
  S.els.atpBackendDesc.textContent = spec ? spec.description : '';
  S.els.atpModelInfo.textContent = '';
  updateRunButton();
}
function updateRunButton(){
  if (!S) return;
  const cap = backendSpec(S.backendId).capabilities || {};
  S.els.atpBackendDesc.textContent = (backendSpec(S.backendId).description || '') +
    (cap.polyphonic ? ' · 支持复音/和弦' : ' · 仅单声部');
  const m = PIPELINE_MODES.find(x => x.id === S.els.atpPipeMode.value) || PIPELINE_MODES[0];
  if (S.els.atpRun) S.els.atpRun.title = m.label + ' —— ' + m.hint;
}
async function ensureBackend(){
  const id = S.backendId;
  S.backendCache = S.backendCache || {};
  if (!S.backendCache[id] && backendPool.has(id)) S.backendCache[id] = backendPool.get(id);
  if (S.backendCache[id]) {
    S.backend = S.backendCache[id];
    if (S.backend.status !== 'ready') await S.backend.initialize(p => {
      setRunProgress(p * 0.03, '加载模型 ' + Math.round(p * 100) + '%');
    });
    return S.backend;
  }
  const b = createBackend(id);
  S.backendCache[id] = b;
  backendPool.set(id, b);
  S.backend = b;
  const info = await b.initialize(p => {
    setRunProgress(p * 0.03, '加载模型 ' + Math.round(p * 100) + '%');
  });
  const mb = info && info.modelBytes ? (info.modelBytes / 1048576).toFixed(1) + ' MB' : '';
  const dev = info && info.backend ? info.backend.toUpperCase() : '';
  S.els.atpModelInfo.textContent = '模型 ' + (info && info.modelVersion ? info.modelVersion : '') + (dev ? ' · ' + dev : '') + (mb ? ' · ' + mb : '');
  return b;
}
/* =========================================================================
   统一识别：直接识别 / 分离后分轨识别 —— 一条管线、一个按钮、一条进度
   ========================================================================= */
const RUN_MODE_LABEL = { auto: '自动分轨', separate: '分离 + 分轨识别', direct: '直接识别' };
function fmtDur(sec){
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? (m + ':' + (s < 10 ? '0' : '') + s) : (s + 's');
}
/* 进度更新用 rAF 合并：分离服务/Worker 一轮可能发几十条消息，直接写 style 会反复触发布局 */
function setRunProgress(pct, label){
  if (!S) return;
  const p = S.progress;
  p.pct = Math.max(0, Math.min(1, +pct || 0));
  if (label != null && label !== '') p.label = label;
  if (p.raf) return;
  p.raf = requestAnimationFrame(() => {
    if (!S) return;
    const st = S.progress;
    st.raf = 0;
    if (S.els.atpProg) S.els.atpProg.style.width = (st.pct * 100).toFixed(1) + '%';
    const t = S.els.atpProgT;
    if (!t) return;
    const elapsed = (performance.now() - st.start) / 1000;
    const eta = st.pct > 0.04 && st.pct < 0.999 ? elapsed / st.pct - elapsed : 0;
    let s = (st.label || '识别中') + ' · ' + Math.round(st.pct * 100) + '%';
    if (eta > 1 && st.pct < 0.999) s += ' · 约剩 ' + fmtDur(eta);
    t.textContent = s;
  });
}
function resetRunProgress(label){
  if (!S) return;
  S.progress.start = performance.now();
  S.progress.pct = 0;
  S.progress.label = label || '准备中…';
  if (S.els.atpProg) S.els.atpProg.style.width = '0%';
  if (S.els.atpProgT) S.els.atpProgT.textContent = S.progress.label;
}
/* 上传用的 WAV 只编码一次：同一段音频重跑/改勾选时直接复用（分离服务按内容哈希缓存，双方都省） */
async function prepareUploadFile(){
  const d = S.decoded;
  const sig = [d.file && d.file.name, d.file && d.file.size, d.buffer.sampleRate, d.buffer.length, d.buffer.numberOfChannels].join('|');
  if (S.uploadFile && S.uploadFor === sig) return S.uploadFile;
  const blob = await encodeWavAsync(d.buffer, {
    onProgress: p => setRunProgress(0.02 + p * 0.03, '准备上传（编码 WAV）'),
    signal: { get aborted(){ return !!(S && S.cancelRequested) } }
  });
  const base = ((d.file && d.file.name) || 'audio').replace(/\.[a-z0-9]+$/i, '');
  const file = new File([blob], base + '.wav', { type: 'audio/wav' });
  S.uploadFile = file;
  S.uploadFor = sig;
  return file;
}
function defaultStemRoles(stems){
  const out = {};
  (stems || []).forEach(s => {
    const meta = STEM_META[s.id] || {};
    out[s.id] = s.role || meta.role || 'lead';
  });
  return out;
}
async function runTranscribe(o){
  o = o || {};
  if (!S || !S.decoded || S.running) return;
  const E = S.els;
  const reuse = !!(o.reuseStems && S.stems.length);
  const mt3Stem = !!(o && o.mt3Stem);
  const bpOpts = basicPitchResumeOptions();
  let resumeBase = null, resumeOffset = 0;
  let mode = reuse ? 'separate' : (mt3Stem ? 'separate' : (E.atpPipeMode.value || 'auto'));
  /* 长曲默认走分离（更干净）；取消「长曲也分离」= 快速直接识别 */
  if (!reuse && mode === 'auto' && S.decoded.duration > 120 && E.atpLongSep && !E.atpLongSep.checked) mode = 'direct';
  stopAudio(); stopNotePlay();
  S.running = true;
  S.cancelRequested = false;
  const t0 = performance.now();
  resetRunProgress(reuse ? '重新识别已分离的 stem…' : '准备识别…');
  E.atpRun.disabled = true; E.atpStop.disabled = false; E.atpStemRun.disabled = true;
  setStatus(reuse ? '正在重新识别勾选的 stem…' : '正在识别…');
  if (!reuse && mode !== 'direct' && S.decoded.duration > 120){
    const lo=Math.max(2,Math.round(S.decoded.duration*3/60)), hi=Math.max(lo+1,Math.round(S.decoded.duration*6/60));
    setStatus('长曲分离（' + fmtTime(S.decoded.duration) + '）在 CPU 上预计 ' + lo + '–' + hi + ' 分钟；可随时点「停止」，或改用「直接识别」');
  }
  try {
    const backend = mt3Stem ? null : await ensureBackend();
    if (mt3Stem) {
      if (!S.mt3 || !S.mt3.loaded) throw new Error('请先加载 YourMT3+ 模型（点“加载模型”）');
      S.mt3.running = true;
      S.mt3.cancelRequested = false;
      S.mt3.task = null;
      S._stemPipeline = true;
      updateMt3Buttons();
    }
    /* 分离按整段文件处理（stem 是整个文件的时间轴），选区只对直接识别有意义 */
    let region = null;
    if (!reuse && mode === 'direct' && E.atpScope.value === 'sel' && S.sel){
      region = { start: S.sel.start, end: S.sel.end };
    } else if (!reuse && E.atpScope.value === 'sel'){
      E.atpScope.value = 'all';
      updateSelUI();
    }
    let decoded = S.decoded;
    if (region){
      const a = Math.floor(region.start * 22050), b = Math.max(a + 1, Math.ceil(region.end * 22050));
      decoded = Object.assign({}, S.decoded, {
        samples: S.decoded.samples.slice(a, b),
        duration: (b - a) / 22050
      });
    }
    if (!decoded.samples.length) throw new Error('选中的片段太短，无法识别');
    const fullDuration = S.decoded.duration;
    /* Basic Pitch 直接识别支持断点续跑：只重跑上次 partial 之后的音频，取出尚未包含的尾部；
       结果按绝对时间合并。其它后端/分离/选区不启用此缓存。 */
    if (mode === 'direct' && !reuse && !mt3Stem && !region && S.backendId === 'basicpitch') {
      const cp = readBasicPitchCheckpoint(bpOpts);
      if (cp && cp.doneSec > 0.01 && cp.doneSec < fullDuration - 0.05) {
        const a = Math.floor(cp.doneSec * 22050);
        if (a > 0 && a < decoded.samples.length) {
          resumeBase = cp;
          resumeOffset = cp.doneSec;
          S.ir = cp.ir;
          decoded = Object.assign({}, decoded, {
            samples: decoded.samples.slice(a),
            duration: (decoded.samples.length - a) / 22050
          });
        }
      }
    }
    /* 重新分离时总是请求全部 stem（服务端本来就要算四路）；复用已分离结果或已有 stem 时按勾选裁剪。
       之前完全忽略勾选 → 勾了贝斯/其他也只转人声。 */
    const picked = selectedStemIds();
    if (reuse && !picked.length && !mt3Stem){
      setStatus('请先勾选至少一个 stem');
      S.running = false;
      E.atpRun.disabled = false; E.atpStop.disabled = true;
      return;
    }
    const stemIds = mt3Stem
      ? ((reuse && picked.length) ? picked : ['vocals','drums','bass','other'])
      : ((S.stems && S.stems.length) ? picked : null);
    const timeMap = S.timeMap
      ? { bpm: S.timeMap.bpm, beats: S.timeMap.beats || [], meterN: 4, meterD: 4, source: 'detected' }
      : { bpm: S.bpm, beats: [], meterN: 4, meterD: 4, source: 'manual' };
    const res = await runTranscribePipeline({
      mode,
      decoded,
      separation: mode === 'direct' ? null : sepService(),
      backend,
      stemBackend: mt3Stem ? makeMt3StemBackend() : undefined,
      stemMeta: mt3Stem ? makeMt3StemMeta : undefined,
      stemIds: stemIds || undefined,
      roles: S.roles,
      chunkSec: +E.atpChunk.value || 6,
      contextSec: 0.5,
      backendOpts: SENS_PRESET[E.atpSens.value] || SENS_PRESET.denoise,
      bpm: S.bpm,
      timeMap,
      reuseStems: reuse ? S.stems : null,
      getFile: mode === 'direct' ? null : prepareUploadFile,
      shouldCancel: () => !S || S.cancelRequested,
      onStage: info => {
        if (!S) return;
        let pct = info.pct;
        if (resumeOffset > 0 && fullDuration > 0) {
          const base = Math.min(1, resumeOffset / fullDuration);
          pct = base + Math.max(0, Math.min(1, pct)) * (1 - base);
        }
        setRunProgress(pct, (resumeOffset > 0 ? '续跑 · ' : '') + (info.label || ''));
      },
      onPartial: (ir, info) => {
        if (!S) return;
        const relDone = info && info.doneSec != null ? +info.doneSec : null;
        let cumulative = ir;
        if (resumeBase) cumulative = mergeBasicPitchIR(resumeBase.ir, shiftIRTimes(ir, resumeOffset), resumeOffset, fullDuration);
        const doneSec = (resumeBase ? resumeBase.doneSec : 0) + (relDone != null ? relDone : 0);
        if (relDone != null && mode === 'direct' && !mt3Stem && S.backendId === 'basicpitch' && !region) {
          writeBasicPitchCheckpoint({
            doneSec: Math.max(0, Math.min(fullDuration, doneSec)),
            duration: fullDuration,
            name: S.sourceFile && S.sourceFile.name ? S.sourceFile.name : '',
            ir: cumulative
          }, bpOpts);
        }
        onPartialIR(cumulative, info);
      }
    });
    if (!S) return;
    if (mt3Stem) {
      const chk = validateIR(res.ir);
      if (!chk.ok) throw new Error('YourMT3+ 分轨结果 Event IR v2 校验失败：' + (chk.errors || []).slice(0, 4).join('；'));
    }
    if (resumeBase) {
      res.ir = mergeBasicPitchIR(resumeBase.ir, shiftIRTimes(res.ir, resumeOffset), resumeOffset, fullDuration);
    }
    if (mode === 'direct' && !mt3Stem && S.backendId === 'basicpitch' && !region) clearBasicPitchCheckpoint(bpOpts);
    S.ir = res.ir;
    S.undo = [];
    S.selNote = null;
    S.timings = res.timings || {};
    S.warnings = res.warnings || [];
    S.perStem = res.perStem || [];
    if (res.mode === 'separate' && res.loadedStems && res.loadedStems.length){
      /* 复用模式下保留完整的 stem 列表（用户可能下次想换一个勾选），否则用本次分离结果 */
      if (!reuse) S.stems = res.loadedStems;
      if (!S.roles || !Object.keys(S.roles).length) S.roles = defaultStemRoles(S.stems);
      /* 勾选框反映本次实际送去识别的 stem（默认跳过鼓组/静音），之后可以改勾选再重识别 */
      S.stemPick = (res.transcribedIds && res.transcribedIds.length)
        ? res.transcribedIds.slice()
        : res.loadedStems.map(s => s.id);
      renderStems();
    }
    E.atpStemRun.hidden = !(S.stems && S.stems.length);
    E.atpResSec.hidden = false;
    E.atpImpSec.hidden = false;
    const detected = res.ir.source && res.ir.source.detectedBpm;
    if (detected > 0){ S.bpm = detected; E.atpBpm.value = detected; }
    S.roll = { a: region ? region.start : 0, b: region ? region.end : S.decoded.duration, lo: 48, hi: 72 };
    fitRollView();
    refreshTargets();
    updateTargetUI();
    const st = irStats(res.ir);
    const drumOnly = irIsDrumOnly(res.ir);
    const unit = drumOnly ? '鼓点' : '音';
    S._mt3StemMode = mt3Stem;
    const elapsed = (performance.now() - t0) / 1000;
    const tm = res.timings || {};
    const parts = [];
    if (tm.separateMs) parts.push('分离 ' + (tm.separateMs / 1000).toFixed(1) + 's');
    if (tm.downloadMs) parts.push('下载 ' + (tm.downloadMs / 1000).toFixed(1) + 's');
    if (tm.transcribeMs) parts.push('识别 ' + (tm.transcribeMs / 1000).toFixed(1) + 's');
    parts.push('总计 ' + elapsed.toFixed(1) + 's');
    setRunProgress(1, '完成 · ' + res.ir.tracks.length + ' 轨 / ' + st.notes + ' 个' + unit + ' · ' + parts.join(' + '));
    applyFilters();
    const warn = (S.warnings || []).slice(0, 2).join('；');
    if (!st.notes){
      setStatus('没有识别到音符：可换更清晰的片段、切换引擎或放宽过滤', 'err');
      toast('没有识别到音符', 'err');
    } else {
      const modeLabel = mt3Stem ? 'YourMT3+ 分轨优先 · 已知 stem 单轨 / other 可多轨' : (RUN_MODE_LABEL[res.mode] || res.mode);
      setStatus('识别完成：' + st.notes + ' 个' + unit + ' / ' + res.ir.tracks.length + ' 轨（' + modeLabel + '）' + (warn ? ' · ' + warn : ''), 'ok');
      toast('识别完成：' + st.notes + ' 个' + unit + ' · ' + res.ir.tracks.length + ' 轨', 'ok', 'music');
    }
  } catch (e){
    if (!S) return;
    if (e && e.code === 'cancelled'){
      setStatus('已取消识别' + (S.ir ? '（保留已识别的结果）' : ''));
      if (E.atpProgT) E.atpProgT.textContent = '已取消';
      if (S.ir){ E.atpResSec.hidden = false; E.atpImpSec.hidden = false; applyFilters(); }
    } else {
      const msg = friendlyMessage(e);
      setStatus('识别失败：' + msg, 'err');
      if (E.atpProgT) E.atpProgT.textContent = '失败';
      toast('识别失败', 'err');
      try { console.error('[transcribe]', e); } catch (_) {}
      if (mode !== 'direct' && e && (e.code === 'unreachable' || /分离服务/.test(msg))){
        setStatus(msg + ' —— 可把「方式」改为「直接识别（单轨）」继续', 'err');
      }
    }
  } finally {
    if (S){
      S.running = false;
      S.cancelRequested = false;
      E.atpRun.disabled = false;
      E.atpStop.disabled = true;
      E.atpStemRun.disabled = !(S.stems && S.stems.length);
      if (mt3Stem) {
        S._stemPipeline = false;
        if (S.mt3) { S.mt3.running = false; S.mt3.cancelRequested = false; S.mt3.task = null; }
        updateMt3Buttons();
      }
    }
  }
}
function stopTranscribe(){
  if (!S) return;
  if (S.mt3 && S.mt3.running) { stopMt3(); return; }
  if (!S.running) return;
  S.cancelRequested = true;
  try { if (S.backend) S.backend.cancel() } catch (e) {}
  try { if (S.sep) S.sep.cancel() } catch (e) {}
  setStatus('正在停止…');
  setRunProgress(S.progress.pct, '正在停止…');
}
/* =========================================================================
   YourMT3+ 本地 HTTP 服务（复用现有 AI Engine Manager / Mt3Adapter 协议）
   ========================================================================= */
function normalizeMt3Url(raw){
  return String(raw || DEFAULT_MT3_URL).trim().replace(/\/+$/, '') || DEFAULT_MT3_URL;
}
function setMt3Status(text, kind){
  if (!S || !S.els || !S.els.atpMt3Status) return;
  const el = S.els.atpMt3Status;
  el.textContent = text || '';
  el.title = text || '';
  el.style.color = kind === 'err' ? 'var(--bad)' : (kind === 'ok' ? 'var(--good)' : '');
}
function updateMt3Buttons(){
  if (!S || !S.els || !S.els.atpMt3Load) return;
  const m = S.mt3, E = S.els;
  const busy = !!(S.running || m.running || m.loading);
  const offline = !!(m.probe && m.probe.available === false);
  E.atpMt3Check.disabled = busy;
  E.atpMt3Url.disabled = busy;
  E.atpMt3Load.disabled = busy || m.loaded || offline;
  E.atpMt3Unload.disabled = busy || !m.loaded || offline;
  E.atpMt3Run.disabled = busy || !S.decoded || !m.loaded || !(S.decoded.samples && S.decoded.samples.length);
  E.atpMt3Stop.disabled = !m.running;
  if (E.atpMt3TrackPolicy) E.atpMt3TrackPolicy.disabled = busy;
  if (E.atpMt3StemFirst) E.atpMt3StemFirst.disabled = busy;
  if (E.atpMt3OtherMulti) E.atpMt3OtherMulti.disabled = busy;
  if (E.atpMt3Strict) E.atpMt3Strict.disabled = busy;
}
function updateMt3AudioInfo(region){
  if (!S || !S.els || !S.els.atpMt3AudioInfo) return;
  const d = S.decoded;
  if (!d) { S.els.atpMt3AudioInfo.textContent = '未载入音频'; return; }
  let dur = d.duration;
  if (region && region.end > region.start) dur = region.end - region.start;
  const segs = Math.max(1, Math.ceil(dur * 16000 / 32767));
  let tail = ' · 实际分段数见任务进度';
  if (dur > 60) tail += ' · 长任务按 batch 保存断点，中断/重开后重试可从已完成分段续跑';
  S.els.atpMt3AudioInfo.textContent = '音频 ' + dur.toFixed(2) + 's · 预计 ' + segs + ' 个 2.048s 模型窗口（16kHz）' + (region ? '（仅选区）' : '') + tail;
}
function changeMt3Url(){
  if (!S) return;
  const m = S.mt3;
  const url = normalizeMt3Url(S.els.atpMt3Url.value);
  if (m.running || m.loading) {
    S.els.atpMt3Url.value = m.url;
    setMt3Status('任务进行中，不能切换服务地址', 'err');
    return;
  }
  m.url = url;
  S.els.atpMt3Url.value = url;
  try { localStorage.setItem('mpMt3Url', url); } catch (e) {}
  if (m.unsub) { for (const off of m.unsub) { try { off(); } catch (e) {} } m.unsub = []; }
  m.manager = null; m.adapter = null; m.loaded = false; m.loading = false; m.probe = null; m.modelVersion = '';
  setMt3Status('未检测');
  if (S.els.atpMt3Hint) S.els.atpMt3Hint.textContent = '已切换服务地址；点“检测”确认服务在线。';
  updateMt3Buttons();
}
function ensureMt3Manager(){
  if (!S) return null;
  const m = S.mt3;
  const inputUrl = (S.els.atpMt3Url && S.els.atpMt3Url.value) || m.url || DEFAULT_MT3_URL;
  const url = normalizeMt3Url(inputUrl);
  if (m.manager && m.url === url) return m;
  if (m.unsub) { for (const off of m.unsub) { try { off(); } catch (e) {} } m.unsub = []; }
  m.url = url;
  if (S.els.atpMt3Url) S.els.atpMt3Url.value = url;
  const manager = new AiEngineManager({ maxLoaded: 1, maxMemoryMB: 4096, autoLoad: false });
  const adapter = new Mt3Adapter({ baseUrl: url, pollMs: 300 });
  manager.register(Object.assign({}, MT3_ENGINE_SPEC, { create: () => adapter }));
  m.manager = manager;
  m.adapter = adapter;
  m.loaded = false;
  m.probe = null;
  m.modelVersion = '';
  m.unsub.push(manager.on('task.progress', ev => {
    if (!S || S.mt3 !== m || ev.engineId !== 'mt3' || !m.running) return;
    setRunProgress(ev.progress, ev.label || 'YourMT3+ 识别中');
  }));
  m.unsub.push(manager.on('task.finished', ev => {
    if (!S || S.mt3 !== m || ev.engineId !== 'mt3') return;
    updateMt3Buttons();
  }));
  return m;
}
async function probeMt3(force){
  if (!S) return null;
  const m = ensureMt3Manager();
  if (!m) return null;
  if (m.running || m.loading) return m.probe;
  setMt3Status('检测中…');
  let info = null;
  try {
    info = await m.manager.probe('mt3');
  } catch (e) {
    info = { available: false, error: (e && e.message) || String(e), code: e && e.code };
  }
  if (!S || S.mt3 !== m) return info;
  m.probe = info || { available: false, error: 'no response' };
  m.loaded = !!(m.probe.available && m.probe.modelLoaded);
  if (m.probe.modelVersion) m.modelVersion = m.probe.modelVersion;
  updateMt3Buttons();
  if (!m.probe.available) {
    setMt3Status('未连接：' + String(m.probe.error || '请启动本地服务').slice(0, 90), 'err');
    S.els.atpMt3Hint.textContent = '服务未启动或地址不对。请运行 server/ai/mt3/service.py，再点“检测”。';
  } else if (m.loaded) {
    setMt3Status('在线 · 模型已加载 · CPU' + (m.modelVersion ? ' · ' + String(m.modelVersion).slice(0, 8) : ''), 'ok');
    S.els.atpMt3Hint.textContent = '模型已加载。选择音频后点“用 YourMT3+ 识别”。';
  } else if (m.probe.loading) {
    setMt3Status('在线 · 模型加载中…', 'ok');
    S.els.atpMt3Hint.textContent = '服务端正在加载模型，请稍候。';
  } else {
    setMt3Status('在线 · 模型未加载', 'ok');
    S.els.atpMt3Hint.textContent = '模型尚未加载；点“加载模型”（首次约 30 秒，加载前会检查可用内存）。';
  }
  return m.probe;
}
async function loadMt3(){
  if (!S || S.running || S.mt3.loading) return;
  const m = ensureMt3Manager();
  const E = S.els;
  const info = await probeMt3(true);
  if (!info || !info.available) { toast('YourMT3+ 服务未连接', 'err'); return; }
  if (m.loaded) { setMt3Status('在线 · 模型已加载 · CPU', 'ok'); return; }
  if (m.probe && m.probe.loading) { setMt3Status('服务端正在加载模型，请稍候', 'ok'); return; }
  // Reset a stale manager entry if the service was restarted and now reports unloaded.
  try {
    if (m.manager.has('mt3') && m.manager.getStatus('mt3').loaded) await m.manager.unload('mt3');
  } catch (e) {}
  m.loading = true;
  E.atpRun.disabled = true;
  updateMt3Buttons();
  setMt3Status('加载模型中（首次约 30 秒，等待内存检查）…');
  try {
    const lr = await m.manager.load('mt3');
    m.loaded = true;
    m.modelVersion = (lr && lr.modelVersion) || m.modelVersion || '';
    try { m.probe = await m.manager.probe('mt3'); } catch (e) {}
    setMt3Status('在线 · 模型已加载 · CPU' + (m.modelVersion ? ' · ' + String(m.modelVersion).slice(0, 8) : ''), 'ok');
    if (S.els.atpMt3Hint) S.els.atpMt3Hint.textContent = '模型已加载。选择音频后点“用 YourMT3+ 识别”。';
    toast('YourMT3+ 模型已加载', 'ok', 'check');
  } catch (e) {
    m.loaded = false;
    let msg = (e && e.message) || String(e);
    msg = msg.replace(/^模型加载失败：/, '');
    setMt3Status('模型加载失败：' + msg, 'err');
    if (S.els.atpMt3Hint) S.els.atpMt3Hint.textContent = msg;
    toast('YourMT3+ 模型加载失败', 'err');
    try { console.error('[mt3 load]', e); } catch (_) {}
  } finally {
    m.loading = false;
    if (S) E.atpRun.disabled = !!S.running;
    updateMt3Buttons();
  }
}
async function unloadMt3(){
  if (!S || S.running || S.mt3.loading) return;
  const m = ensureMt3Manager();
  const E = S.els;
  const info = await probeMt3(true);
  if (!info || !info.available) { toast('YourMT3+ 服务未连接', 'err'); return; }
  if (!m.loaded) { setMt3Status('模型未加载', 'ok'); return; }
  m.loading = true;
  E.atpRun.disabled = true;
  updateMt3Buttons();
  setMt3Status('卸载模型中…');
  try {
    try { await m.manager.unload('mt3'); } catch (e) {}
    let after = null;
    try { after = await m.manager.probe('mt3'); } catch (e) {}
    if (!S || S.mt3 !== m) return;
    m.probe = after || m.probe;
    m.loaded = !!(after && after.available && after.modelLoaded);
    if (m.loaded) {
      setMt3Status('卸载失败：服务仍报告模型已加载（可能有任务执行中）', 'err');
      toast('YourMT3+ 模型卸载失败', 'err');
    } else if (after && after.available === false) {
      setMt3Status('服务离线', 'err');
    } else {
      m.modelVersion = '';
      setMt3Status('在线 · 模型未加载（系统内存可能不会立即全部归还）', 'ok');
      toast('YourMT3+ 模型已卸载', 'ok', 'check');
    }
  } finally {
    m.loading = false;
    if (S) E.atpRun.disabled = !!S.running;
    updateMt3Buttons();
  }
}
function stopMt3(){
  if (!S || !S.mt3 || !S.mt3.running) return;
  const m = S.mt3;
  if (S._stemPipeline) {
    S.cancelRequested = true;
    setMt3Status('已请求取消分轨识别…');
    setStatus('正在停止分轨识别…');
    setRunProgress(S.progress.pct, '已请求取消');
    try { if (S.sep) S.sep.cancel(); } catch (e) {}
    try { if (m.task) m.task.cancel(); } catch (e) {}
    return;
  }
  setMt3Status('已请求取消（运行中的推理需等待服务端当前推理结束）');
  if (S.els.atpMt3Hint) S.els.atpMt3Hint.textContent = '已请求取消：排队任务立即取消；运行中的长音频会在当前分段批次结束后停止并丢弃结果（最迟一个批次，约 8 个窗口）。';
  setStatus('已请求取消 YourMT3+ 任务…');
  setRunProgress(S.progress.pct, '已请求取消');
  if (S.els.atpMt3Stop) S.els.atpMt3Stop.disabled = true;
  try { if (m.task) m.task.cancel(); } catch (e) {}
}
function shiftIRTimes(ir, offset){
  if (!offset) return ir;
  const tracks = (ir.tracks || []).map(t => Object.assign({}, t, {
    events: (t.events || []).map(e => Object.assign({}, e, { onset: e.onset + offset, offset: e.offset + offset }))
  }));
  return Object.assign({}, ir, {
    tracks,
    duration: Math.max(0, +ir.duration || 0) + offset,
    source: Object.assign({}, ir.source || {}, { regionStart: offset })
  });
}
function applyMt3IR(ir, info){
  if (!S || !ir) return;
  const E = S.els;
  S.ir = ir;
  S.undo = [];
  S.selNote = null;
  S.perStem = [];
  S.warnings = Array.isArray(ir.warnings) ? ir.warnings.slice() : [];
  S.timings = { mt3Ms: Math.round(((info && info.elapsed) || 0) * 1000) };
  const tm = ir.timeMap;
  if (tm && isFinite(tm.bpm) && tm.bpm > 0) { S.bpm = tm.bpm; E.atpBpm.value = tm.bpm; S.timeMap = tm; } else { S.timeMap = null; }
  const regionStart = (info && info.regionStart) || 0;
  S.roll = { a: regionStart, b: regionStart + (ir.duration || (S.decoded ? S.decoded.duration : 0)), lo: 48, hi: 72 };
  // MT3 returns MIDI program tracks, NOT Demucs stems; clear stem UI to avoid mislabeling.
  S.stems = []; S.stemPick = null; S.roles = {};
  renderStems();
  E.atpStemBox.hidden = true;
  E.atpStemRun.hidden = true;
  E.atpResSec.hidden = false;
  E.atpImpSec.hidden = false;
  fitRollView();
  refreshTargets();
  updateTargetUI();
  const st = irStats(ir);
  const drumOnly = irIsDrumOnly(ir);
  const unit = drumOnly ? '鼓点' : '音';
  setRunProgress(1, 'YourMT3+ 完成 · ' + ir.tracks.length + ' 轨 / ' + st.notes + ' 个' + unit);
  applyFilters();
  const warn = (S.warnings || []).slice(0, 2).join('；');
  if (!st.notes) {
    setStatus('YourMT3+ 没有识别到音符（可换更清晰的音频或缩短选区）', 'err');
    toast('没有识别到音符', 'err');
  } else {
    setStatus('YourMT3+ 识别完成：' + st.notes + ' 个' + unit + ' / ' + ir.tracks.length + ' 轨 · ' + (((info && info.elapsed) || 0).toFixed(1)) + 's（program 轨道，非 Demucs stem 分离）' + (warn ? ' · ' + warn : ''), 'ok');
    toast('YourMT3+ 识别完成：' + st.notes + ' 个' + unit, 'ok', 'music');
  }
}
function makeMt3StemBackend(){
  return async ({ stem, onProgress, shouldCancel }) => {
    if (!S || !S.mt3 || !S.mt3.loaded) throw new Error('请先加载 YourMT3+ 模型');
    const m = S.mt3;
    const d = S.decoded || {};
    const base = ((d.file && d.file.name) || 'audio').replace(/\.[a-z0-9]+$/i, '');
    const strictOn = !S.els.atpMt3Strict || !!S.els.atpMt3Strict.checked;
    const otherMultiOn = !S.els.atpMt3OtherMulti || !!S.els.atpMt3OtherMulti.checked;
    const taskObj = m.manager.run('mt3', {
      samples: stem.samples,
      sampleRate: stem.sampleRate || 22050,
      filename: base + '.' + stem.id + '.wav',
      options: {
        sampleRate: stem.sampleRate || 22050,
        trackPolicy: (S.els.atpMt3TrackPolicy && S.els.atpMt3TrackPolicy.value) || 'automatic',
        stem: stem.id,
        stemMode: (stem.id === 'other' && otherMultiOn) ? 'multi' : 'force',
        stemFilter: strictOn,
        minTrackNotes: (stem.id === 'other' && otherMultiOn && strictOn) ? 10 : 0,
        dedupeCrossTrack: (stem.id === 'other' && otherMultiOn && strictOn)
      }
    }, { autoLoad: false });
    m.task = taskObj;
    let cancelSent = false;
    const off = m.manager.on('task.progress', ev => {
      if (!S || ev.engineId !== 'mt3' || ev.taskId !== taskObj.taskId) return;
      if (onProgress) onProgress(ev.progress, { label: ev.label || ('识别 stem ' + stem.id) });
    });
    const timer = setInterval(() => {
      if (!cancelSent && shouldCancel && shouldCancel()) {
        cancelSent = true;
        try { taskObj.cancel(); } catch (e) {}
      }
    }, 200);
    try {
      const ir = await taskObj.promise;
      return ir;
    } catch (e) {
      if ((e && e.code === 'cancelled') || (shouldCancel && shouldCancel())) {
        const ce = new Error('已取消分轨识别');
        ce.code = 'cancelled';
        throw ce;
      }
      throw e;
    } finally {
      clearInterval(timer);
      try { off(); } catch (e) {}
      if (m.task === taskObj) m.task = null;
    }
  };
}
function makeMt3StemMeta(stem, ir){
  const t = ir && ir.tracks && ir.tracks[0];
  const meta = STEM_META[stem.id] || {};
  const multi = !!(ir && ir.tracks && ir.tracks.length > 1);
  return {
    name: (meta.label || stem.id) + (!multi && t && t.name ? ' · ' + t.name : ''),
    instrument: !multi && t ? t.instrument : undefined
  };
}
async function runMt3(){
  if (!S || !S.decoded || S.running) return;
  const m = ensureMt3Manager();
  if (!m) return;
  const E = S.els;
  const d = S.decoded;
  if (!d || !d.samples || !d.samples.length) { setStatus('没有可识别的音频', 'err'); return; }
  if (m.loading) return;
  if (!m.loaded) {
    const info = await probeMt3(true);
    if (!m.loaded) { setStatus('请先加载 YourMT3+ 模型（点“加载模型”）', 'err'); return; }
  }
  /* 分轨优先（默认勾选）：所有时长均允许（长任务按 stem 分别保存断点）；选区仍走直接识别。分离服务不可用时明确回退并在状态栏提示。 */
  if (E.atpMt3StemFirst && E.atpMt3StemFirst.checked && !(E.atpScope && E.atpScope.value === 'sel' && S.sel)) {
    let sepReady = false;
    try {
      const si = await sepService().health({ timeoutMs: 1500, force: true });
      sepReady = !!(si && !si.error && si.modelLoaded);
    } catch (e) { sepReady = false; }
    const stemCapable = !!(m.probe && m.probe.limits && m.probe.limits.stem_hint_supported === true);
    if (sepReady && stemCapable) {
      try {
        return await runTranscribe({ mt3Stem: true });
      } catch (e) {
        if (!S) return;
        const msg = friendlyMessage ? friendlyMessage(e) : ((e && e.message) || String(e));
        setStatus('YourMT3+ 分轨识别失败：' + msg, 'err');
        toast('YourMT3+ 分轨识别失败', 'err');
        try { console.error('[mt3 stem run]', e); } catch (_) {}
        return;
      }
    }
    setStatus(sepReady ? '当前 MT3 服务不支持 stem 强制单轨，请重启/更新服务；已回退直接多轨识别' : '分离服务未就绪，已回退直接多轨识别（启动 server/separate 后可先分轨再识别）');
  }
  let samples = d.samples;
  let regionStart = 0;
  let regionInfo = null;
  if (E.atpScope && E.atpScope.value === 'sel' && S.sel) {
    const a = Math.floor(S.sel.start * 22050);
    const b = Math.max(a + 1, Math.ceil(S.sel.end * 22050));
    if (b <= a) { setStatus('选中的片段太短，无法识别', 'err'); return; }
    samples = d.samples.slice(a, b);
    regionStart = S.sel.start;
    regionInfo = { start: S.sel.start, end: S.sel.end };
  }
  updateMt3AudioInfo(regionInfo);
  stopAudio(); stopNotePlay();
  S.running = true;
  S.cancelRequested = false;
  m.running = true;
  m.cancelRequested = false;
  m.task = null;
  const t0 = performance.now();
  resetRunProgress('提交到 YourMT3+ 本地服务…');
  E.atpRun.disabled = true;
  E.atpStop.disabled = false;
  E.atpStemRun.disabled = true;
  E.atpMt3Stop.disabled = false;
  E.atpMt3Run.disabled = true;
  setStatus('正在本地 YourMT3+ 识别（CPU）…');
  let taskObj = null;
  try {
    taskObj = m.manager.run('mt3', {
      samples,
      sampleRate: d.sampleRate || 22050,
      filename: ((d.file && d.file.name) || 'audio').replace(/\.[a-z0-9]+$/i, '') + '.mt3.wav',
      options: { sampleRate: d.sampleRate || 22050, trackPolicy: (E.atpMt3TrackPolicy && E.atpMt3TrackPolicy.value) || 'automatic' }
    }, { autoLoad: false });
    m.task = taskObj;
    let ir = await taskObj.promise;
    if (!S) return;
    if (regionStart > 0) ir = shiftIRTimes(ir, regionStart);
    const chk = validateIR(ir);
    if (!chk.ok) throw new Error('YourMT3+ 返回的 Event IR v2 校验失败：' + (chk.errors || []).slice(0, 4).join('；'));
    applyMt3IR(ir, { elapsed: (performance.now() - t0) / 1000, regionStart });
  } catch (e) {
    if (!S) return;
    if (e && e.code === 'cancelled') {
      setStatus('已取消 YourMT3+ 识别' + (S.ir ? '（保留已有结果）' : '') + '；若推理已开始，服务端会在当前分段批次结束后停止（分段边界可取消，不返回部分结果）');
      if (E.atpProgT) E.atpProgT.textContent = '已取消';
      if (S.ir) { E.atpResSec.hidden = false; E.atpImpSec.hidden = false; applyFilters(); }
      setMt3Status('在线 · 模型已加载 · CPU');
      if (S.els.atpMt3Hint) S.els.atpMt3Hint.textContent = '取消已请求；运行中的长音频会在当前分段批次结束后转为 cancelled 并丢弃结果。';
    } else {
      const msg = friendlyMessage ? friendlyMessage(e) : ((e && e.message) || String(e));
      setStatus('YourMT3+ 识别失败：' + msg, 'err');
      if (E.atpProgT) E.atpProgT.textContent = '失败';
      toast('YourMT3+ 识别失败', 'err');
      try { console.error('[mt3 run]', e); } catch (_) {}
    }
  } finally {
    if (S) {
      S.running = false;
      S.cancelRequested = false;
      m.running = false;
      m.cancelRequested = false;
      m.task = null;
      E.atpRun.disabled = false;
      E.atpStop.disabled = true;
      E.atpStemRun.disabled = !(S.stems && S.stems.length);
      updateMt3Buttons();
    }
  }
}
/* 识别中的中间结果只做轻量绘制：不跑过滤/量化/导入预估（那是 O(n) 的全量拷贝） */
function onPartialIR(ir, info){
  if (!S || !ir) return;
  if (info && info.stemTotal > 1) return;
  S.ir = ir;
  if (S.els.atpResSec.hidden){ S.els.atpResSec.hidden = false; S.els.atpImpSec.hidden = false; }
  if (S._drawRaf) return;
  S._drawRaf = requestAnimationFrame(() => {
    if (!S) return;
    S._drawRaf = 0;
    drawRoll();
    const n = S.ir ? S.ir.tracks.reduce((a, t) => a + t.events.length, 0) : 0;
    if (S.els.atpStat) S.els.atpStat.textContent = n + ' 个音（识别中…）';
  });
}

/* =========================================================================
   过滤（只影响显示/导入，不删原始事件）
   ========================================================================= */
function isDrumTrack(t){
  return !!(t && (t.kind === 'drum' || t.instrument === 'drums' || t.role === 'drum' || t.sourceRole === 'drums'));
}
function eventPass(e, isDrum){
  const f = S.filters;
  return e.confidence >= f.minConfidence
    && (isDrum || (e.offset - e.onset) >= f.minDuration)
    && e.pitch >= f.minPitch && e.pitch <= f.maxPitch;
}
function visibleTracks(){
  if (!S.ir) return [];
  return S.ir.tracks.map(t => ({ id: t.id, name: t.name, events: t.events.filter(e => eventPass(e, isDrumTrack(t))) })).filter(t => t.events.length);
}
/* 过滤/量化/导入预览都是 O(n) 的全量拷贝：用 rAF 合并滑杆连续输入，避免拖动即掉帧 */
function applyFilters(){
  if (!S) return;
  if (S._uiRaf) return;
  S._uiRaf = requestAnimationFrame(() => {
    if (!S) return;
    S._uiRaf = 0;
    drawRoll();
    updateResultUI();
  });
}
/* =========================================================================
   复音钢琴卷帘
   ========================================================================= */
function fitRollView(){
  if (!S) return;
  const vis = visibleTracks();
  let lo = 127, hi = 0;
  vis.forEach(t => t.events.forEach(e => { if (e.pitch < lo) lo = e.pitch; if (e.pitch > hi) hi = e.pitch; }));
  if (hi < lo) { lo = 60; hi = 72; }
  const pad = 2;
  S.roll.lo = clamp(lo - pad, 21, 108);
  S.roll.hi = clamp(Math.max(hi + pad, S.roll.lo + 17), S.roll.lo + 11, 108);
  const dur = S.decoded ? S.decoded.duration : 1;
  S.roll.a = clamp(S.roll.a, 0, Math.max(0, dur - 0.5));
  S.roll.b = clamp(S.roll.b, S.roll.a + 0.5, dur);
}
function rollGeom(){
  const cv = S.els.atpRoll;
  const g = fitCanvas(cv);
  const gutter = 38, ruler = 16;
  const w = g.w, h = g.h;
  const rows = S.roll.hi - S.roll.lo + 1;
  const rowH = Math.max(3, (h - ruler) / Math.max(1, rows));
  const plotW = Math.max(10, w - gutter);
  const view = S.roll;
  const xAt = t => gutter + ((t - view.a) / Math.max(1e-6, view.b - view.a)) * plotW;
  const tAt = x => view.a + ((x - gutter) / plotW) * (view.b - view.a);
  const yAt = m => ruler + ((S.roll.hi - m) * rowH);
  const mAt = y => S.roll.hi - Math.floor((y - ruler) / rowH);
  return { ctx: g.ctx, w, h, gutter, ruler, rowH, xAt, tAt, yAt, mAt, plotW };
}
function drawRoll(){
  if (!S || S.els.atpResSec.hidden) return;
  const cv = S.els.atpRoll;
  if (!cv || cv.clientWidth < 20) return;
  const R = rollGeom(), ctx = R.ctx, w = R.w, h = R.h, P = S.pal;
  const vis = visibleTracks();
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = P.well; ctx.fillRect(0, 0, w, h);
  for (let m = S.roll.lo; m <= S.roll.hi; m++){
    const pc = ((m % 12) + 12) % 12;
    if ([1,3,6,8,10].indexOf(pc) >= 0) {
      ctx.fillStyle = 'rgba(0,0,0,.20)';
      ctx.fillRect(R.gutter, R.yAt(m), w - R.gutter, Math.max(1, R.rowH));
    }
  }
  ctx.font = '9px ui-monospace,Consolas,monospace';
  for (let m = S.roll.lo; m <= S.roll.hi; m++){
    const y = R.yAt(m), isC = ((m % 12) + 12) % 12 === 0;
    ctx.strokeStyle = isC ? 'rgba(255,255,255,.14)' : 'rgba(255,255,255,.05)';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(R.gutter, Math.round(y) + .5); ctx.lineTo(w, Math.round(y) + .5); ctx.stroke();
    if (isC){ ctx.fillStyle = P.dim; ctx.fillText(noteNameOf(m), 3, y + R.rowH - 1); }
  }
  /* 时间网格（16 分），拍/小节加粗 */
  const stepSec = stepSeconds(S.bpm);
  if (stepSec > 0.001){
    const from = Math.ceil(R.tAt(R.gutter) / stepSec), to = Math.floor(R.tAt(w) / stepSec);
    if (to - from < 1200){
      for (let k = from; k <= to; k++){
        const x = Math.round(R.xAt(k * stepSec)) + .5;
        if (x < R.gutter) continue;
        const isBar = (k % 16 === 0), isBeat = (k % 4 === 0);
        ctx.strokeStyle = isBar ? 'rgba(255,255,255,.18)' : (isBeat ? 'rgba(255,255,255,.10)' : 'rgba(255,255,255,.045)');
        ctx.beginPath(); ctx.moveTo(x, R.ruler); ctx.lineTo(x, h); ctx.stroke();
      }
    }
  }
  /* 音符（复音：同一时刻任意多个） */
  let ti = 0;
  for (const t of vis){
    for (const e of t.events){
      const x0 = R.xAt(e.onset), x1 = R.xAt(e.offset);
      const y = R.yAt(e.pitch);
      const ww = Math.max(2, x1 - x0), hh = Math.max(2, R.rowH - 1);
      const sel = (S.selNote === e);
      const col = NOTECOL[(((e.pitch % NOTECOL.length) + ti) % NOTECOL.length + NOTECOL.length) % NOTECOL.length];
      ctx.globalAlpha = sel ? 1 : 0.30 + 0.65 * Math.max(0, Math.min(1, e.velocity / 127));
      ctx.fillStyle = sel ? P.acc3 : col;
      ctx.fillRect(x0, y + .5, ww, hh);
      ctx.globalAlpha = 1;
      if (sel){ ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.strokeRect(x0 + .5, y + 1, ww - 1, hh - 1); }
    }
    ti++;
  }
  /* 顶部时间标尺 */
  ctx.fillStyle = P.card2; ctx.fillRect(0, 0, w, R.ruler);
  ctx.strokeStyle = P.line; ctx.beginPath(); ctx.moveTo(0, R.ruler + .5); ctx.lineTo(w, R.ruler + .5); ctx.stroke();
  ctx.fillStyle = P.dim; ctx.font = '9px ui-monospace,Consolas,monospace';
  const bt = stepSec * 4;
  if (bt > 0.05){
    const k0 = Math.ceil(R.tAt(R.gutter) / bt), k1 = Math.floor(R.tAt(w) / bt);
    if (k1 - k0 < 80) for (let k = k0; k <= k1; k++){
      const x = R.xAt(k * bt);
      if (x < R.gutter) continue;
      if (k % 4 === 0){ ctx.fillStyle = P.mut; ctx.fillText('第 ' + (k / 4 + 1) + ' 小节', x + 2, 10); }
      else { ctx.fillStyle = P.dim; ctx.fillText(String(k % 4 + 1), x + 2, 10); }
    }
  }
  ctx.strokeStyle = P.line2; ctx.beginPath(); ctx.moveTo(R.gutter + .5, 0); ctx.lineTo(R.gutter + .5, h); ctx.stroke();
  if (S.notePlay){
    const t = S.notePlay.startTime + (transcribeAudioContext().currentTime - S.notePlay.t0);
    const x = R.xAt(t);
    if (x >= R.gutter && x <= w){
      ctx.strokeStyle = P.good; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
  }
  ctx.strokeStyle = P.line; ctx.lineWidth = 1; ctx.strokeRect(.5, .5, w - 1, h - 1);
}
function hitNote(x, y){
  const R = rollGeom();
  const vis = visibleTracks();
  for (let ti = vis.length - 1; ti >= 0; ti--){
    const evs = vis[ti].events;
    for (let i = evs.length - 1; i >= 0; i--){
      const e = evs[i];
      const x0 = R.xAt(e.onset), x1 = R.xAt(e.offset), y0 = R.yAt(e.pitch), y1 = y0 + Math.max(2, R.rowH - 1);
      if (x >= Math.min(x0, x1) - 1 && x <= Math.max(x0, x1) + 1 && y >= y0 - 1 && y <= y1 + 1){
        return { e, edge: Math.abs(x - Math.max(x0, x1)) <= 5 };
      }
    }
  }
  return null;
}
function snapTime(t){
  if (!S.quantize.enabled || S.quantize.strength <= 0) return Math.max(0, t);
  const step = gridSeconds(S.quantize.grid, S.bpm);
  if (!(step > 0)) return Math.max(0, t);
  const q = Math.round(t / step) * step;
  return Math.max(0, t + (q - t) * S.quantize.strength);
}
function bindRoll(){
  const cv = S.els.atpRoll;
  cv.addEventListener('pointerdown', ev => {
    if (!S.ir) return;
    const r = cv.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
    const R = rollGeom();
    if (x < R.gutter) return;
    const hit = hitNote(x, y);
    if (!hit){ S.selNote = null; drawRoll(); return; }
    S.selNote = hit.e;
    pushUndo();
    S.drag = { mode: hit.edge ? 'resize' : 'move', e: hit.e, x0: x, y0: y, m0: R.mAt(y), orig: { onset: hit.e.onset, offset: hit.e.offset, pitch: hit.e.pitch } };
    try { cv.setPointerCapture(ev.pointerId); } catch (e) {}
    drawRoll();
    ev.preventDefault();
  });
  cv.addEventListener('pointermove', ev => {
    if (!S || !S.drag) return;
    const r = cv.getBoundingClientRect(), R = rollGeom();
    const x = ev.clientX - r.left, y = ev.clientY - r.top;
    const e = S.drag.e;
    const dt = R.tAt(x) - R.tAt(S.drag.x0);
    if (S.drag.mode === 'move'){
      const onset = snapTime(S.drag.orig.onset + dt);
      const dur = S.drag.orig.offset - S.drag.orig.onset;
      e.onset = onset; e.offset = onset + dur;
      const dm = R.mAt(y) - S.drag.m0;
      if (dm) e.pitch = clamp(S.drag.orig.pitch + dm, 21, 108);
    } else {
      e.offset = Math.max(e.onset + 0.02, snapTime(S.drag.orig.offset + dt));
    }
    drawRoll();   // 拖动过程只重绘；统计/导入预估在 pointerup 时再算，避免每帧全量拷贝 IR
  });
  const endDrag = () => { if (!S) return; if (S.drag){ S.drag = null; updateResultUI(); } };
  cv.addEventListener('pointerup', endDrag);
  cv.addEventListener('pointercancel', endDrag);
  cv.addEventListener('dblclick', ev => {
    if (!S.ir) return;
    const r = cv.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
    const R = rollGeom();
    if (x < R.gutter) return;
    pushUndo();
    const step = gridSeconds(S.quantize.grid, S.bpm) || 0.125;
    const e = noteEvent({ onset: snapTime(R.tAt(x)), offset: snapTime(R.tAt(x)) + Math.max(step, 0.08), pitch: R.mAt(y), velocity: 100, confidence: 1 });
    S.ir.tracks[0].events.push(e);
    S.ir.tracks[0].events.sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
    S.selNote = e;
    drawRoll(); updateResultUI();
  });
  cv.addEventListener('wheel', ev => {
    if (!S || !S.ir) return;
    ev.preventDefault();
    const r = cv.getBoundingClientRect(), x = ev.clientX - r.left;
    const span = S.roll.b - S.roll.a;
    if (ev.ctrlKey || ev.metaKey){
      const ns = clamp(span * (ev.deltaY < 0 ? 0.85 : 1.18), 0.2, Math.max(0.5, S.decoded.duration));
      const at = rollGeom().tAt(x);
      let na = at - ((at - S.roll.a) / span) * ns;
      na = clamp(na, 0, Math.max(0, S.decoded.duration - ns));
      S.roll.a = na; S.roll.b = na + ns;
    } else {
      const dt = (ev.deltaY + ev.deltaX) * span / 900;
      S.roll.a = Math.max(0, S.roll.a + dt); S.roll.b = S.roll.a + span;
    }
    drawRoll();
  }, { passive: false });
}
function pushUndo(){
  if (!S || !S.ir) return;
  const snap = JSON.stringify(S.ir.tracks.map(t => t.events));
  if (S.undo.length && S.undo[S.undo.length - 1] === snap) return;
  S.undo.push(snap);
  if (S.undo.length > 30) S.undo.shift();
  S.els.atpUndo.disabled = false;
}
function undoNotes(){
  if (!S || !S.undo.length) return;
  try {
    const arr = JSON.parse(S.undo.pop());
    S.ir.tracks.forEach((t, i) => { if (arr[i]) t.events = arr[i].map(e => noteEvent(e)); });
  } catch (e) { return }
  S.els.atpUndo.disabled = !S.undo.length;
  S.selNote = null;
  drawRoll(); updateResultUI();
  setStatus('已撤销上一步编辑');
}
function deleteSelected(){
  if (!S || !S.selNote) return;
  pushUndo();
  S.ir.tracks.forEach(t => { const i = t.events.indexOf(S.selNote); if (i >= 0) t.events.splice(i, 1); });
  S.selNote = null;
  drawRoll(); updateResultUI();
}
function transpose(semi){
  if (!S || !S.ir) return;
  pushUndo();
  S.ir.tracks.forEach(t => t.events.forEach(e => { e.pitch = clamp(e.pitch + semi, 21, 108); }));
  fitRollView();
  drawRoll(); updateResultUI();
}
/* =========================================================================
   试听识别结果（复用工程合成器）
   ========================================================================= */
function playNotes(){
  if (!S || !S.ir) return;
  try{
    const ctx = transcribeAudioContext();
    if (ctx.state === 'suspended') ctx.resume();
    stopAudio();
    const def = ENGINE_DEF['pluck'] || ENGINE_DEF.lead;
    const t0 = ctx.currentTime + 0.08;
    const from = (S.playPos > 0 && S.playPos < (S.decoded ? S.decoded.duration : 999)) ? S.playPos : 0;
    const evs = [];
    visibleTracks().forEach(t => t.events.forEach(e => { if (e.offset >= from) evs.push(e); }));
    if (!evs.length) return;
    const pg = ctx.createGain(); pg.gain.value = 1; pg.connect(ctx.destination);
    for (const e of evs){
      synthVoice(ctx, pg, t0 + Math.max(0, e.onset - from), {
        freq: 440 * Math.pow(2, (e.pitch - 69) / 12),
        vel: Math.max(0.2, Math.min(1, e.velocity / 127)),
        durSec: Math.max(0.06, e.offset - e.onset),
        engine: 'pluck', osc: def.osc, cut: def.cut, res: def.res, env: def.env,
        detune: def.detune, nOsc: def.nOsc, vol: 0.7
      });
    }
    const last = evs.reduce((a, e) => Math.max(a, e.offset - from), 0);
    S.notePlay = { t0, startTime: from, pg };
    S.els.atpPlayNotes.innerHTML = icon('close') + ' 停止试听';
    const tick = () => { if (!S || !S.notePlay) return; drawRoll(); };
    tick();
    S.notePlay.timer = setInterval(tick, 40);
    setTimeout(() => { if (S && S.notePlay && S.notePlay.t0 === t0) stopNotePlay(); }, (last + 0.4) * 1000);
  } catch (e){ setStatus('试听失败：' + (e.message || e), 'err'); }
}
function stopNotePlay(){
  if (!S) return;
  const np = S.notePlay;
  if (np && np.timer) clearInterval(np.timer);
  if (np && np.pg){
    try{
      const ctx = transcribeAudioContext(), now = ctx.currentTime;
      np.pg.gain.cancelScheduledValues(now);
      np.pg.gain.setValueAtTime(Math.max(np.pg.gain.value, 0.0001), now);
      np.pg.gain.linearRampToValueAtTime(0.0001, now + 0.06);
      setTimeout(() => { try { np.pg.disconnect(); } catch (e) {} }, 160);
    } catch (e) {}
  }
  S.notePlay = null;
  if (S.els.atpPlayNotes) S.els.atpPlayNotes.innerHTML = icon('play') + ' 试听音符';
  try { drawRoll(); } catch (e) {}
}

/* =========================================================================
   统计 / 导入（追加 / 替换 / 合并）
   ========================================================================= */
function importMode(){ return S.els.atpMode ? S.els.atpMode.value : 'exact' }
function targetMode(){ return S.els.atpTargetMode ? S.els.atpTargetMode.value : 'new' }
function targetIndex(){ const raw = S.els.atpTargetTrack ? S.els.atpTargetTrack.value : ''; const v = +raw; return raw !== '' && isFinite(v) ? v : -1 }
function irIsDrumOnly(ir){
  const src = ir || (S && S.ir);
  const tracks = ((src && src.tracks) || []).filter(t => t && t.events && t.events.length);
  if (!tracks.length) return false;
  const roleDrum = !!(S && S.els && S.els.atpRole && S.els.atpRole.value === 'drum');
  return tracks.every(t => t.instrument === 'drums' || t.role === 'drum' || t.sourceRole === 'drums' || t.kind === 'drum') || (tracks.length === 1 && roleDrum);
}
function refreshTargets(){
  if (!S) return;
  const sel = S.els.atpTargetTrack;
  const wantDrum = irIsDrumOnly();
  const sig = proj.tracks.map(t => t.id + ':' + t.name + ':' + t.kind).join('|') + '|' + (wantDrum ? 'drum' : 'mel');
  if (S._targetSig === sig) return;
  S._targetSig = sig;
  const cur = sel.value;
  /* 识别结果如果是鼓组，只列鼓组轨；旋律结果只列旋律轨（避免把音高音符误写进 KIT 行） */
  const choices = proj.tracks.map((t, i) => ({ t, i })).filter(x => (x.t.kind === 'drum') === wantDrum);
  sel.innerHTML = choices.map(x => '<option value="' + x.i + '">' + esc(x.t.name) + '</option>').join('');
  if (cur && sel.querySelector('option[value="' + cur + '"]')) sel.value = cur;
  else if (proj.sel >= 0 && proj.tracks[proj.sel] && (proj.tracks[proj.sel].kind === 'drum') === wantDrum) sel.value = String(proj.sel);
  else if (choices.length) sel.value = String(choices[0].i);
}
function updateTargetUI(){
  if (!S) return;
  /* 多轨识别结果只能追加为新音轨（替换/合并会丢轨） */
  if (S.ir && S.ir.tracks.length > 1 && S.els.atpTargetMode.value !== 'new') S.els.atpTargetMode.value = 'new';
  const m = targetMode();
  S.els.atpTargetWrap.style.display = m === 'new' ? 'none' : '';
  if (m !== 'new') refreshTargets();
}
function detectBpm(){
  if (!S || !S.decoded) return;
  try{
    const r = estimateTempo(S.decoded.samples, 22050, {});
    if (!(r.bpm > 0)){ setStatus('没能从这段音频估计出稳定节拍，请手动填 BPM', 'err'); return }
    S.bpm = r.bpm; S.timeMap = r;
    S.els.atpBpm.value = r.bpm;
    let hint = '';
    if (S.ir){
      const evs = visibleTracks().flatMap(t => t.events);
      const g = suggestGrid(evs, r.bpm);
      if (g && g.avgErr < gridSeconds('1/16', r.bpm) * 0.35){
        S.quantize.grid = g.grid; S.els.atpGrid.value = g.grid;
        hint = '，建议网格 ' + (GRIDS[g.grid] ? GRIDS[g.grid].label : g.grid);
      }
    }
    setStatus('检测到 BPM ' + r.bpm + '（置信度 ' + Math.round(r.confidence * 100) + '%）' + hint + '；可手动修改');
    drawRoll(); updateResultUI();
  } catch (e){ setStatus('BPM 分析失败：' + (e.message || e), 'err') }
}
function updateResultUI(){
  if (!S) return;
  const E = S.els;
  const vis = visibleTracks();
  const shown = vis.reduce((a, t) => a + t.events.length, 0);
  const total = S.ir ? S.ir.tracks.reduce((a, t) => a + t.events.length, 0) : 0;
  E.atpUndo.disabled = !S.undo.length;
  if (!S.ir || !total){
    E.atpStat.textContent = '';
    E.atpImpInfo.textContent = '';
    E.atpImport.disabled = true;
    return;
  }
  let lo = 127, hi = 0;
  vis.forEach(t => t.events.forEach(e => { if (e.pitch < lo) lo = e.pitch; if (e.pitch > hi) hi = e.pitch; }));
  const dev = S.ir.source && S.ir.source.device ? (' · ' + S.ir.source.device.toUpperCase()) : '';
  const drumOnly = irIsDrumOnly();
  E.atpStat.textContent = shown + ' / ' + total + ' 个' + (drumOnly ? '鼓点' : '音') +
    (shown ? (drumOnly ? ' · 鼓组（按打击乐器分类）' : (' · ' + noteNameOf(lo) + '–' + noteNameOf(hi))) : '') + dev;
  const bpm = clamp(+E.atpBpm.value || S.bpm, 40, 220);
  const mode = importMode();
  const convBpm = E.atpApplyBpm.checked ? bpm : (proj.bpm || 120);
  let filtered = filterIR(S.ir, S.filters);
  if (mode !== 'exact') filtered = quantizeIR(filtered, { bpm: convBpm, grid: S.quantize.grid, strength: S.quantize.strength });
  let pv = null;
  try {
    pv = previewImportIR(filtered, {
      bpm, applyBpm: !!E.atpApplyBpm.checked,
      targetMode: targetMode(), targetIndex: targetIndex()
    });
  } catch (e) {}
  let info = '';
  if (pv){
    info = '将导入 ' + shown + ' 个' + (drumOnly ? '鼓点（鼓组轨）' : '音') + ' · 约 ' + pv.bars + ' 小节' + ((pv.maxEnd || 0) > (+proj.duration || 0) + 0.01 ? ('（曲长扩展到 ' + pv.bars + ' 小节）') : '');
    if (pv.truncated) info += ' · ⚠ 超出曲长上限，尾部会被截断';
    if (targetMode() === 'replace' && pv.targetName) info += ' · ⚠ 将清除「' + pv.targetName + '」原音轨并插入新的识别音轨';
    if (targetMode() === 'merge' && pv.targetName) info += ' · 合并进「' + pv.targetName + '」（保留其 ' + pv.existingNotes + ' 个音）';
  }
  E.atpImpInfo.textContent = info;
  E.atpImpInfo.style.color = (pv && pv.truncated) || (targetMode() === 'replace' && pv && pv.willReplace > 0) ? 'var(--warn)' : '';
  E.atpImport.disabled = shown === 0;
}
function doImport(){
  if (!S || !S.ir) return;
  const bpm = clamp(+S.els.atpBpm.value || S.bpm, 40, 220);
  const mode = importMode();
  const grid = S.quantize.grid;
  const tm = targetMode();
  const drumOnly = irIsDrumOnly();
  let ir = filterIR(S.ir, S.filters);
  if (mode !== 'exact') ir = quantizeIR(ir, { bpm: S.els.atpApplyBpm.checked ? bpm : (proj.bpm || 120), grid, strength: S.quantize.strength });
  const name = '识别 · ' + ((S.decoded && S.decoded.file && S.decoded.file.name) || '音频').replace(/\.[a-z0-9]+$/i, '').slice(0, 18);
  const oldTarget = tm !== 'new' && targetIndex() >= 0 ? proj.tracks[targetIndex()] : null;
  const targetName = oldTarget ? ('「' + oldTarget.name + '」') : '';
  try{
    const r = importEventIR(ir, {
      bpm, applyBpm: !!S.els.atpApplyBpm.checked,
      representation: 'exact',
      grid, role: S.els.atpRole.value, name,
      targetMode: tm, targetIndex: targetIndex()
    });
    const unit = drumOnly ? '个鼓点' : '个音';
    let msg = tm === 'replace' ? ('已清除音轨' + targetName + ' 并替换为新识别音轨：' + r.placed + ' ' + unit)
      : tm === 'merge' ? ('已合并进' + targetName + '：+' + r.placed + ' ' + unit + (r.outOfRange ? '，' + r.outOfRange + ' 个越界跳过' : ''))
      : ('已追加 ' + r.tracks.length + ' 条音轨 / ' + r.placed + ' ' + unit);
    if (r.precNotes) msg += '（' + r.precNotes + ' 个时间' + (drumOnly ? '鼓点' : '音符') + '）';
    msg += r.truncated ? ' · ⚠ 尾部截断' : ' · Ctrl+Z 可撤销';
    toast(msg, 'ok', 'check');
    try { if (S.audio) stopAudio(); if (S.notePlay) stopNotePlay(); } catch (e) {}
    closePanel();
  } catch (e){
    setStatus('导入失败：' + (e.message || e), 'err');
    toast('导入失败', 'err');
  }
}
/* =========================================================================
   分离服务状态 / stem 列表（分离本身由 pipeline.js 编排，这里只管展示与勾选）
   ========================================================================= */
function sepService(){
  const url = String(S.els.atpSepUrl.value || DEFAULT_SEPARATION_BASE).trim().replace(/\/+$/, '');
  if (!S.sep || S.sep.base !== url) S.sep = new SeparationService(url);
  try { localStorage.setItem('mpSepUrl', url) } catch (e) {}
  return S.sep;
}
function setSepStatus(t, kind){
  const el = S.els.atpSepStatus;
  if (!el) return;
  el.textContent = t || '';
  el.style.color = kind === 'err' ? 'var(--bad)' : (kind === 'ok' ? 'var(--good)' : '');
}
async function checkSepService(force){
  if (!S) return false;
  const svc = sepService();
  setSepStatus('检测中…');
  try {
    const info = await svc.health({ force: !!force, timeoutMs: 2500 });
    if (info.error && !info.modelLoaded){
      setSepStatus('模型未就绪：' + String(info.error).slice(0, 80) + ' · 可直接识别', 'err');
      return false;
    }
    const state = info.modelLoaded
      ? ('模型就绪 · ' + String(info.device || 'cpu').toUpperCase())
      : (info.loading ? '模型加载中…' : '服务已连接（模型待加载）');
    setSepStatus('可用 · ' + (info.engine || 'demucs') + ' · ' + state + (info.queue ? ' · 队列 ' + info.queue : ''), 'ok');
    return true;
  } catch (e){
    const msg = String((e && e.message) || e || '连接失败').replace(/（是否已启动.*$/, '');
    setSepStatus(msg.slice(0, 90) + ' · 可直接识别', 'err');
    return false;
  }
}
/* stem 行：勾选 + 名称 + 时长/能量 + 角色 + 试听 */
function renderStems(){
  if (!S) return;
  const box = S.els.atpStemBox;
  const picks = selectedStemIds();
  if (!S.stems.length){
    box.hidden = true;
    box.innerHTML = '';
    S.els.atpStemRun.hidden = true;
    updateStemHint();
    return;
  }
  box.hidden = false;
  box.innerHTML = S.stems.map((st, i) => {
    const meta = STEM_META[st.id] || {};
    const db = st.rmsDb != null ? +st.rmsDb : (st.energy && st.energy.rmsDb != null ? +st.energy.rmsDb : null);
    const role = (S.roles && S.roles[st.id]) || meta.role || 'lead';
    const checked = picks.indexOf(st.id) >= 0;
    return '<div class="atp-stemRow">' +
      '<label class="atp-check"><input type="checkbox" data-stem="' + i + '"' + (checked ? ' checked' : '') + '> ' +
        '<span class="nm">' + esc(meta.label || st.name || st.id) + '</span></label>' +
      '<span class="db">' + esc(st.id) + (st.duration ? ' · ' + fmtTime(st.duration) : '') +
        (db != null && isFinite(db) ? ' · ' + db.toFixed(1) + ' dB' : '') + '</span>' +
      '<span class="sp"></span>' +
      '<select data-role="' + i + '" title="导入工程时的音色角色">' +
        ROLE_OPTS.map(r => '<option value="' + r[0] + '"' + (r[0] === role ? ' selected' : '') + '>' + r[1] + '</option>').join('') +
      '</select>' +
      '<button type="button" class="btn sm" data-play="' + i + '">' + icon('play') + ' 试听</button>' +
      '</div>';
  }).join('');
  box.querySelectorAll('input[data-stem]').forEach(cb => {
    cb.onchange = () => { S.stemPick = selectedStemIds(); updateStemHint(); };
  });
  box.querySelectorAll('select[data-role]').forEach(sel => {
    sel.onchange = () => {
      const st = S.stems[+sel.dataset.role];
      if (!st) return;
      S.roles[st.id] = sel.value;
      /* 结果已经合并成 IR 了：改角色要同步到对应轨，否则导入仍用旧角色 */
      if (S.ir) S.ir.tracks.forEach(t => { if (t.sourceRole === st.id) t.role = sel.value; });
    };
  });
  box.querySelectorAll('button[data-play]').forEach(btn => {
    btn.onclick = ev => { ev.preventDefault(); previewStem(S.stems[+btn.dataset.play]); };
  });
  S.els.atpStemRun.hidden = false;
  updateStemHint();
}
function selectedStemIds(){
  if (!S) return [];
  const box = S.els.atpStemBox;
  if (!box || box.hidden) return (S.stemPick || []).slice();
  const out = [];
  box.querySelectorAll('input[data-stem]').forEach(cb => {
    if (cb.checked && S.stems[+cb.dataset.stem]) out.push(S.stems[+cb.dataset.stem].id);
  });
  return out;
}
function updateStemHint(){
  if (!S) return;
  const n = selectedStemIds().length, total = S.stems.length;
  const onlyVocals = total > 1 && n === 1 && selectedStemIds()[0] === 'vocals';
  S.els.atpStemHint.textContent = total
    ? ('已选 ' + n + '/' + total + ' 个 stem · 每个 stem 生成基础音轨（other 默认保留多轨），角色可在右侧改' +
        (onlyVocals ? ' · 默认只识别人声（最干净）；要鼓组/贝斯/其他请勾选后点「重新识别勾选的 stem」（鼓组会用打击乐专用识别，导入为鼓组轨）' : '') +
        (n === 0 ? '（先勾选，再点「重新识别勾选的 stem」）' : ''))
    : '';
  if (S.els.atpStemRun) S.els.atpStemRun.disabled = !n || S.running;
}
/* 试听单个 stem（22050 单声道，直接建 AudioBuffer，不重采样） */
function previewStem(st){
  if (!S || !st) return;
  try {
    const ctx = transcribeAudioContext();
    if (ctx.state === 'suspended') ctx.resume();
    if (S.stemAudio){
      try { S.stemAudio.stop() } catch (e) {}
      S.stemAudio = null;
      setStatus('已停止 stem 试听');
      return;
    }
    stopAudio();
    const buf = ctx.createBuffer(1, st.samples.length, 22050);
    buf.copyToChannel(st.samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = 0.9;
    src.connect(g); g.connect(ctx.destination);
    src.onended = () => { if (S && S.stemAudio === src) S.stemAudio = null };
    src.start();
    S.stemAudio = src;
    setStatus('试听 stem：' + (st.name || st.id) + '（再点一次停止）');
  } catch (e){ setStatus('试听失败：' + (e.message || e), 'err') }
}

function updateAll(){
  if (!S) return;
  updateSelUI(); drawWave(); drawRoll(); updateResultUI(); updateRunButton(); updateMt3Buttons(); updateMt3AudioInfo();
}
