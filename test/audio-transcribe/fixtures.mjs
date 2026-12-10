// [test/audio-transcribe/fixtures.mjs] 生成测试音频（真实合成，不是占位文件）
// ---------------------------------------------------------------------------
// 用法：node test/audio-transcribe/fixtures.mjs
// 产物（fixtures/）：
//   melody.wav   44.1kHz/16bit/立体声，100BPM 的 9 音旋律（C4–C5，已知音高与时间）
//   wide.wav     同参数，跨 3 个八度的单旋律（C3–C6，验证导入时的音域规划）
//   silence.wav  2 秒近似静音（验证"识别不到音符"的提示）
//   melody.mp3 / melody.flac / melody.m4a  ffmpeg 转码（验证各解码路径）
//   broken.wav   扩展名合法但内容不是音频
//   notes.txt    不支持的扩展名
// 需要本机有 ffmpeg；没有时只产出 wav（格式测试会自动跳过）。
import { writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'fixtures');
mkdirSync(OUT, { recursive: true });

const SR = 44100;
const BPM = 100;
const STEP = 60 / BPM / 4;          // 一个 16 分 = 0.15s
const MELODY = [
  [60, 0, 1], [64, 1, 1], [67, 2, 1], [72, 3, 1],
  [71, 4, 1], [67, 5, 1], [64, 6, 1], [60, 7, 1],
  [69, 8, 4],
];
const WIDE = [
  [48, 0, 1], [52, 1, 1], [55, 2, 1], [60, 3, 1],
  [64, 4, 1], [67, 5, 1], [72, 6, 1], [76, 7, 1],
  [79, 8, 1], [84, 9, 2],
];
const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);

function render(melody, totalSteps, amp) {
  const totalSec = totalSteps * STEP + 1.0;
  const N = Math.ceil(totalSec * SR);
  const L = new Float32Array(N), R = new Float32Array(N);
  const addTone = (midi, t0, dur) => {
    const f = hz(midi);
    const s0 = Math.floor(t0 * SR), n = Math.floor(dur * SR);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const env = Math.min(1, t / 0.008) * Math.exp(-t * 2.2) * Math.min(1, (n - i) / (0.02 * SR));
      const v = (Math.sin(2 * Math.PI * f * t) * 0.62 +
                 Math.sin(2 * Math.PI * f * 2 * t) * 0.24 +
                 Math.sin(2 * Math.PI * f * 3 * t) * 0.10 +
                 Math.sin(2 * Math.PI * f * 4 * t) * 0.04) * env * amp;
      const j = s0 + i;
      if (j >= 0 && j < N) { L[j] += v; R[j] += v * 0.94; }
    }
  };
  for (const [m, s, d] of melody) {
    // 每个音留 25ms 间隙：足够区分相邻音，又短于"同音合并"门限
    addTone(m, s * STEP + 0.005, d * STEP - 0.025);
  }
  // 轻微立体声差异 + 噪声底（更接近真实录音，测试静音门限）
  for (let i = 0; i < N; i++) {
    const n = (Math.random() - 0.5) * 0.0015;
    L[i] += n; R[i] += n;
  }
  return { L, R, N, totalSec };
}

function writeWav(path, chL, chR, sampleRate) {
  const n = chL.length, ch = 2, block = ch * 2, dataSize = n * block;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(ch, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * block, 28); buf.writeUInt16LE(block, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataSize, 40);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (const arr of [chL, chR]) {
      const s = Math.max(-1, Math.min(1, arr[i]));
      buf.writeInt16LE(Math.round(s * 32767), o); o += 2;
    }
  }
  writeFileSync(path, buf);
}

const mel = render(MELODY, 16, 0.5);
writeWav(join(OUT, 'melody.wav'), mel.L, mel.R, SR);
console.log('wrote melody.wav', (mel.N / SR).toFixed(2) + 's');
const wide = render(WIDE, 16, 0.5);
writeWav(join(OUT, 'wide.wav'), wide.L, wide.R, SR);
console.log('wrote wide.wav', (wide.N / SR).toFixed(2) + 's');
// 静音：只有 -80dB 级的噪声
{
  const N = Math.ceil(2 * SR);
  const L = new Float32Array(N), R = new Float32Array(N);
  for (let i = 0; i < N; i++) { const v = (Math.random() - 0.5) * 0.0002; L[i] = v; R[i] = v; }
  writeWav(join(OUT, 'silence.wav'), L, R, SR);
  console.log('wrote silence.wav');
}

function ffmpeg(args) {
  const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { encoding: 'utf8' });
  return r.status === 0;
}
const wav = join(OUT, 'melody.wav');
const conversions = [
  ['melody.mp3', ['-codec:a', 'libmp3lame', '-b:a', '192k']],
  ['melody.flac', ['-codec:a', 'flac']],
  ['melody.m4a', ['-codec:a', 'aac', '-b:a', '192k']],
];
for (const [name, codec] of conversions) {
  const out = join(OUT, name);
  if (ffmpeg(['-i', wav, ...codec, out])) console.log('wrote', name);
  else console.log('SKIP (ffmpeg 失败):', name);
}
writeFileSync(join(OUT, 'broken.wav'), Buffer.from('this is definitely not a wave file, just text'.repeat(20)));
writeFileSync(join(OUT, 'notes.txt'), Buffer.from('not audio'));
console.log('wrote broken.wav / notes.txt');

const expect = {
  bpm: BPM, step: STEP, sr: SR,
  notes: MELODY.map(([midi, s, d]) => ({ midi, start: s * STEP, dur: d * STEP })),
  wide: WIDE.map(([midi, s, d]) => ({ midi, start: s * STEP, dur: d * STEP })),
  duration: mel.N / SR,
};
writeFileSync(join(OUT, 'expected.json'), JSON.stringify(expect, null, 2));
console.log('expected.json ok');
