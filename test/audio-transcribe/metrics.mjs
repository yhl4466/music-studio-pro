// [test/audio-transcribe/metrics.mjs] 音符级评测（mir_eval 口径的简化实现）
// ---------------------------------------------------------------------------
// 参考集 ref / 识别结果 est 都是 {onset, offset, pitch}（秒 / 秒 / MIDI）。
// 两个指标分开算，避免"音高错了但因为凑上 onset 被算成命中"：
//   · onset-only 匹配（±50ms，唯一配对）→ Pitch Accuracy
//   · onset+pitch 匹配（±50ms 且同音高）→ Note Precision / Recall / F1
//   · 在 onset+pitch 匹配上统计 onset / offset 误差（offset 容差 = max(50ms, 20% 时长)）
export function matchByOnset(ref, est, tol = 0.05) {
  const pairs = [];
  for (let i = 0; i < ref.length; i++) for (let j = 0; j < est.length; j++) {
    const d = Math.abs(ref[i].onset - est[j].onset);
    if (d <= tol) pairs.push({ i, j, d });
  }
  pairs.sort((a, b) => a.d - b.d);
  const usedR = new Set(), usedE = new Set(), out = [];
  for (const p of pairs) {
    if (usedR.has(p.i) || usedE.has(p.j)) continue;
    usedR.add(p.i); usedE.add(p.j); out.push(p);
  }
  return out;
}
export function evaluate(refNotes, estNotes, opts = {}) {
  const onsetTol = opts.onsetTol != null ? opts.onsetTol : 0.05;
  const ref = refNotes.slice().sort((a, b) => a.onset - b.onset);
  const est = estNotes.slice().sort((a, b) => a.onset - b.onset);
  /* onset-only → 音高准确率 */
  const onsetPairs = matchByOnset(ref, est, onsetTol);
  let pitchOK = 0;
  for (const p of onsetPairs) if (Math.round(ref[p.i].pitch) === Math.round(est[p.j].pitch)) pitchOK++;
  /* onset+pitch → 音符 P/R/F1 */
  const pairs = onsetPairs.filter(p => Math.round(ref[p.i].pitch) === Math.round(est[p.j].pitch));
  const tp = pairs.length;
  const precision = est.length ? tp / est.length : 0;
  const recall = ref.length ? tp / ref.length : 0;
  const f1 = (precision + recall) ? 2 * precision * recall / (precision + recall) : 0;
  let onsetErr = 0, offsetErr = 0, offsetOK = 0;
  for (const p of pairs) {
    const r = ref[p.i], e = est[p.j];
    onsetErr += Math.abs(r.onset - e.onset);
    const dOff = Math.abs(r.offset - e.offset);
    offsetErr += dOff;
    if (dOff <= Math.max(onsetTol, 0.2 * (r.offset - r.onset))) offsetOK++;
  }
  return {
    refCount: ref.length, estCount: est.length, matched: tp,
    precision: round(precision), recall: round(recall), f1: round(f1),
    pitchAccuracy: round(onsetPairs.length ? pitchOK / onsetPairs.length : 0),
    onsetErrorMs: pairs.length ? Math.round(onsetErr / pairs.length * 1000) : null,
    offsetErrorMs: pairs.length ? Math.round(offsetErr / pairs.length * 1000) : null,
    offsetAccuracy: round(pairs.length ? offsetOK / pairs.length : 0)
  };
}
function round(x){ return Math.round(x * 1000) / 1000 }
/* 生成一段合成复音测试信号 + 精确标注（钢琴式和弦 + 旋律） */
export function synthPolyphonic(SR = 22050) {
  const dur = 12;
  const buf = new Float32Array(SR * dur);
  const truth = [];
  const hz = m => 440 * Math.pow(2, (m - 69) / 12);
  const tone = (midi, t0, len, amp) => {
    const f = hz(midi), s0 = Math.floor(t0 * SR), n = Math.floor(len * SR);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const env = Math.min(1, t / 0.004) * Math.exp(-t * 1.1) * Math.min(1, (n - i) / (0.03 * SR));
      /* 钢琴式：基频 + 2/3/4 次谐波，带轻微非谐性 */
      const v = (Math.sin(2 * Math.PI * f * t) * 0.55 +
                 Math.sin(2 * Math.PI * f * 2.002 * t) * 0.22 +
                 Math.sin(2 * Math.PI * f * 3.01 * t) * 0.09 +
                 Math.sin(2 * Math.PI * f * 4.02 * t) * 0.04) * env * amp;
      const j = s0 + i;
      if (j >= 0 && j < buf.length) buf[j] += v;
    }
    truth.push({ onset: t0, offset: t0 + len, pitch: midi });
  };
  const chords = [
    [[60, 64, 67], 0.2, 1.6], [[53, 57, 60], 2.0, 1.6], [[55, 59, 62], 3.8, 1.6],
    [[57, 60, 64], 5.6, 1.4], [[60, 64, 67, 72], 7.2, 1.8], [[53, 57, 60, 65], 9.2, 1.6],
    [[60, 64, 67], 11.0, 0.7]
  ];
  for (const [ns, t0, len] of chords) for (const m of ns) tone(m, t0, len, 0.20);
  /* 叠一层旋律（测试复音中的上方旋律线） */
  const mel = [[72, 0.4], [74, 1.2], [76, 2.2], [74, 3.0], [72, 4.0], [71, 5.8], [72, 6.6], [67, 7.4], [69, 8.2], [72, 9.4], [76, 10.2]];
  for (const [m, t0] of mel) tone(m, t0, 0.55, 0.16);
  return { samples: buf, sampleRate: SR, truth };
}
