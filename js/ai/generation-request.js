/* [ai/generation-request.js] 自然语言 → 生成请求的参数归一化
   ---------------------------------------------------------------------------
   这里只做可解释的“提示词线索 + 结构化控制”传递：
   · 原始自然语言 prompt 原样保留并传给模型；
   · 从 prompt 提取明显的 BPM / 调性 / 拍号 / 乐器 / 风格 / 情绪线索，作为结构化 hints；
   · 面板/调用方显式给出的 controls 优先级高于 hints；
   · 不假装这些启发式解析等于模型真的理解，指令遵循程度必须由评测（含人工试听）判断。
   ========================================================================= */
import { normalizeInstrument } from '../transcribe/musicir.js';

const NOTE_KEYS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const INSTRUMENT_WORDS = [
  ['piano', ['piano', 'keys', 'keyboard', '钢琴']],
  ['guitar', ['guitar', '吉他']],
  ['bass', ['bass', '贝斯', '低音']],
  ['drums', ['drum', 'drums', 'percussion', '鼓', '鼓组', '打击乐']],
  ['strings', ['strings', 'violin', 'cello', 'string ensemble', '弦乐', '提琴']],
  ['synth', ['synth', 'synthesizer', 'synthwave', '合成器']],
  ['vocals', ['vocal', 'vocals', 'voice', 'singing', '人声', '演唱']],
  ['brass', ['brass', 'trumpet', 'trombone', '小号', '铜管']],
  ['woodwind', ['flute', 'clarinet', 'oboe', 'saxophone', 'sax', '长笛', '单簧管', '萨克斯']],
  ['organ', ['organ', '风琴']]
];
const STYLE_WORDS = [
  ['lofi', ['lofi', 'lo-fi', 'lo fi']], ['pop', ['pop', '流行']], ['edm', ['edm', 'electronic dance', '电音']],
  ['rock', ['rock', '摇滚']], ['jazz', ['jazz', '爵士']], ['classical', ['classical', '古典']],
  ['ambient', ['ambient', '氛围']], ['synthwave', ['synthwave', '合成波']], ['cinematic', ['cinematic', 'film score', '电影', '配乐']],
  ['hiphop', ['hip hop', 'hip-hop', 'rap', '说唱']], ['folk', ['folk', '民谣']]
];
const MOOD_WORDS = [
  ['happy', ['happy', 'joyful', 'uplifting', '开心', '快乐', '明亮']], ['sad', ['sad', 'melancholic', '悲伤', '难过']],
  ['calm', ['calm', 'relaxed', 'peaceful', '平静', '放松']], ['energetic', ['energetic', 'upbeat', 'lively', 'energetic', '活力', '动感']],
  ['dark', ['dark', 'tense', '黑暗', '紧张']], ['dreamy', ['dreamy', 'ethereal', '梦幻']],
  ['epic', ['epic', 'grand', '宏伟', '史诗']], ['romantic', ['romantic', 'romance', '浪漫']]
];
const MODE_KEYS = [['major', ['major', '大调']], ['minor', ['minor', '小调']]];

function normKey(v){
  if (v == null) return '';
  let s = String(v).trim();
  const m = /^([A-Ga-g])([#b♯♭]?)(.*)$/.exec(s);
  if (!m) return '';
  let accidental = m[2] === '♯' ? '#' : m[2] === '♭' ? 'b' : m[2];
  const note = m[1].toUpperCase() + accidental;
  /* 支持 A# / Bb 两种写法；规范化为常见升号（Bb -> A#），保留用户可用 Db 等 */
  const flatMap = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#', Cb: 'B', Fb: 'E' };
  return flatMap[note] || note;
}
function normMode(v){
  const s = String(v || '').trim().toLowerCase();
  if (s === 'major' || s === '大调') return 'major';
  if (s === 'minor' || s === '小调') return 'minor';
  return '';
}

export function normalizeGenerationControls(controls){
  const c = controls || {};
  const out = {};
  if (c.style != null && c.style !== '') out.style = String(c.style).trim().toLowerCase();
  if (c.mood != null && c.mood !== '') out.mood = String(c.mood).trim().toLowerCase();
  if (Array.isArray(c.instruments)) out.instruments = Array.from(new Set(c.instruments.map(normalizeInstrument).filter(x => x && x !== 'unknown')));
  if (c.bpm != null && isFinite(+c.bpm)) out.bpm = Math.max(40, Math.min(220, Math.round(+c.bpm)));
  const key = normKey(c.key || c.tonic);
  if (key) out.key = key;
  const mode = normMode(c.mode || c.scale);
  if (mode) out.mode = mode;
  if (c.meterN != null && isFinite(+c.meterN)) out.meterN = Math.max(1, Math.min(16, Math.round(+c.meterN)));
  if (c.meterD != null && isFinite(+c.meterD)) {
    const d = Math.round(+c.meterD);
    if ([1, 2, 4, 8, 16].indexOf(d) >= 0) out.meterD = d;
  }
  if (c.bars != null && isFinite(+c.bars)) out.bars = Math.max(1, Math.min(256, Math.round(+c.bars)));
  if (c.durationSec != null && isFinite(+c.durationSec)) out.durationSec = Math.max(1, Math.min(900, +c.durationSec));
  if (c.temperature != null && isFinite(+c.temperature)) out.temperature = Math.max(0.1, Math.min(2, +c.temperature));
  if (c.seed != null && isFinite(+c.seed)) out.seed = Math.trunc(+c.seed);
  if (c.maxTokens != null && isFinite(+c.maxTokens)) out.maxTokens = Math.max(64, Math.min(4096, Math.round(+c.maxTokens)));
  if (c.extra && typeof c.extra === 'object') out.extra = Object.assign({}, c.extra);
  return out;
}

export function parsePromptHints(prompt){
  const text = String(prompt || '');
  const lower = text.toLowerCase();
  const hints = {};
  const bpmM = /(?:\b|^)(\d{2,3})\s*(?:bpm|beats per minute|拍\/分|拍每分钟)/i.exec(text);
  if (bpmM){ const b = +bpmM[1]; if (b >= 40 && b <= 220) hints.bpm = b; }
  /* 调性：C major / in G minor / C大调 / a小调 */
  let keyM = /\b([A-Ga-g][#b♯♭]?)\s*(major|minor)\b/.exec(text);
  if (!keyM) keyM = /([A-Ga-g][#b♯♭]?)\s*(大调|小调)/.exec(text);
  if (keyM){ const k = normKey(keyM[1]); const m = normMode(keyM[2]); if (k){ hints.key = k; if (m) hints.mode = m; } }
  const meterM = /(?:^|\s)(\d{1,2})\s*\/\s*(\d{1,2})(?:\s|$|拍)/.exec(text);
  if (meterM){ const n = +meterM[1], d = +meterM[2]; if (n >= 1 && n <= 16 && [1,2,4,8,16].indexOf(d) >= 0){ hints.meterN = n; hints.meterD = d; } }
  const instruments = [];
  for (const [id, words] of INSTRUMENT_WORDS) if (words.some(w => lower.includes(w))) instruments.push(id);
  if (instruments.length) hints.instruments = instruments;
  for (const [id, words] of STYLE_WORDS) if (words.some(w => lower.includes(w))){ hints.style = id; break; }
  for (const [id, words] of MOOD_WORDS) if (words.some(w => lower.includes(w))){ hints.mood = id; break; }
  return hints;
}

/* 请求体：{prompt, controls, hints, constraints}；controls 覆盖 hints。
   constraints 是给模型的显式强约束（与可自由描述的 prompt 分开），适配器/服务必须原样传递。 */
export function buildGenerationRequest(input){
  const o = input || {};
  const prompt = String(o.prompt == null ? '' : o.prompt).trim();
  if (!prompt) throw new Error('请输入音乐描述');
  const hints = parsePromptHints(prompt);
  const explicit = normalizeGenerationControls(o.controls);
  const merged = Object.assign({}, hints, explicit);
  if (Array.isArray(explicit.instruments)) merged.instruments = explicit.instruments;
  const constraints = {};
  for (const k of ['bpm', 'key', 'mode', 'meterN', 'meterD', 'bars', 'durationSec', 'instruments', 'style', 'mood']) {
    if (merged[k] != null && !(Array.isArray(merged[k]) && !merged[k].length)) constraints[k] = merged[k];
  }
  return { prompt, hints, controls: merged, constraints, explicit };
}

export { NOTE_KEYS };
