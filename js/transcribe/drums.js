/* [transcribe/drums.js] 打击乐专用识别（用于分离出的 drums stem）。
   为什么不用 Basic Pitch：它是“有音高音符”模型，鼓/镲没有稳定基频，识别结果只有零星几个音。
   这里用短时能量/三频段瞬态检测：先找击打 onset（低频 kick / 中频 snare·tom / 高频 hi-hat·crash），
   再按起音窗口与尾音衰减归类到 KIT 的 8 种打击乐器，输出统一 Event IR（pitch 为对应鼓 MIDI）。 */
import { createEventIR } from './eventir.js';
import { DRUM_KIT_MIDI } from '../core/daw-state.js';

const KIT_IDS = ['kick','snare','clap','hhc','hho','tom','rim','crash'];
const KIT_DUR = [0.14, 0.18, 0.16, 0.07, 0.30, 0.22, 0.06, 1.0];

function emptyIR(duration, src){
  return createEventIR({
    duration,
    source: Object.assign({ backend: 'drum-onset', backendVersion: '1', model: 'onset-band', modelVersion: '1' }, src || {}),
    tracks: [{ id: 'drums-0', name: '鼓组', instrument: 'drums', events: [] }]
  });
}

function classify(subS, lowS, midS, highS, tailS, tailHighS, initHighS, feat){
  const total = lowS + midS + highS + 1e-12;
  const lr = lowS / total, mr = midS / total, hr = highS / total;
  const subRatio = subS / (lowS + 1e-12);
  /* tail ratio = 尾段平均能量 / 起音窗口平均能量（起音 5 块 ≈70ms，尾段 12 块 ≈150ms 起） */
  const tailRatio = (tailS / 12) / (total / 5 + 1e-12);
  const highTailRatio = (tailHighS / 12) / (initHighS / 5 + 1e-12);
  if (feat){ feat.lr = lr; feat.mr = mr; feat.hr = hr; feat.subRatio = subRatio; feat.tailRatio = tailRatio; feat.highTailRatio = highTailRatio; }
  if (lr >= 0.55 && lr >= hr * 0.9 && subRatio >= 0.45) return 0; // 底鼓（低频主体在 80Hz 以下）
  if (lr >= 0.42 && mr >= hr && hr < 0.06) return 5;          // 通鼓（低中频为主、几乎没有高频）
  if (hr >= 0.62 && mr < 0.3){
    if (tailRatio > 0.45 || highTailRatio > 0.30) return 7;   // 吊镲（长尾高频）
    if (tailRatio > 0.08 || highTailRatio > 0.05) return 4;   // 开镲
    return 3;                                                 // 闭镲
  }
  if (mr >= 0.30 || hr >= 0.25){
    if (tailRatio < 0.008 && mr >= hr) return 6;              // 边击（极短，几乎立刻衰减完）
    if (hr > mr * 1.05 && lr < 0.2) return 2;                 // 拍手（高频比例高、低频少）
    return 1;                                                 // 军鼓
  }
  if (mr >= hr) return 5;
  return 1;
}

export async function transcribeDrums(samples, opts){
  const o = opts || {};
  const sr = Math.max(8000, +o.sampleRate || 22050);
  const n = (samples && samples.length) ? samples.length : 0;
  const duration = n / sr;
  if (!n) return emptyIR(duration, o.source);
  const BLOCK = 256;
  const blocks = Math.ceil(n / BLOCK);
  const lowE = new Float32Array(blocks), subE = new Float32Array(blocks), midE = new Float32Array(blocks), highE = new Float32Array(blocks), totalE = new Float32Array(blocks);
  const aLow = 1 - Math.exp(-2 * Math.PI * 180 / sr);
  const aSub = 1 - Math.exp(-2 * Math.PI * 80 / sr);
  const aMid = 1 - Math.exp(-2 * Math.PI * 1800 / sr);
  let lpLow = 0, lpSub = 0, lpMid = 0;
  for (let b = 0; b < blocks; b++){
    const s0 = b * BLOCK, s1 = Math.min(n, s0 + BLOCK);
    let le = 0, se = 0, me = 0, he = 0, te = 0;
    for (let i = s0; i < s1; i++){
      const x = samples[i] || 0;
      lpLow += aLow * (x - lpLow);
      lpSub += aSub * (x - lpSub);
      lpMid += aMid * (x - lpMid);
      const lo = lpLow, md = lpMid - lpLow, hi = x - lpMid;
      le += lo * lo; se += lpSub * lpSub; me += md * md; he += hi * hi; te += x * x;
    }
    lowE[b] = le / BLOCK; subE[b] = se / BLOCK; midE[b] = me / BLOCK; highE[b] = he / BLOCK; totalE[b] = te / BLOCK;
    if ((b & 255) === 0){
      if (o.shouldCancel && o.shouldCancel()){ const err = new Error('已取消识别'); err.code = 'cancelled'; throw err; }
      if (o.onProgress) { try{ o.onProgress(Math.min(1, b / blocks)); }catch(e){} }
      await new Promise(r => setTimeout(r, 0));
    }
  }
  const flux = new Float32Array(blocks);
  let maxFlux = 0, maxTotal = 0;
  for (let b = 1; b < blocks; b++){
    const fl = Math.max(0, lowE[b] - lowE[b-1]) + Math.max(0, midE[b] - midE[b-1]) + Math.max(0, highE[b] - highE[b-1]);
    flux[b] = fl; if (fl > maxFlux) maxFlux = fl;
  }
  for (let b = 0; b < blocks; b++) if (totalE[b] > maxTotal) maxTotal = totalE[b];
  if (!(maxFlux > 1e-9) || !(maxTotal > 1e-9)) return emptyIR(duration, Object.assign({}, o.source, { silent: true }));
  const prefix = new Float64Array(blocks + 1);
  for (let b = 0; b < blocks; b++) prefix[b+1] = prefix[b] + flux[b];
  const thGlobal = maxFlux * (o.threshold != null ? +o.threshold : 0.01);
  const floorTotal = maxTotal * 0.004;
  const onsets = [];
  let lastOnset = -99;
  for (let b = 2; b < blocks - 1; b++){
    const fl = flux[b];
    if (fl < thGlobal || totalE[b] < floorTotal) continue;
    const from = Math.max(0, b - 24);
    const local = (prefix[b] - prefix[from]) / Math.max(1, b - from);
    if (fl < local * 1.4) continue;
    if (fl < flux[b-1] || fl < flux[b+1]) continue;
    if (b - lastOnset < 4) continue;
    onsets.push(b); lastOnset = b;
  }
  const events = [];
  for (const b of onsets){
    let subS = 0, lowS = 0, midS = 0, highS = 0;
    for (let k = b; k <= Math.min(blocks - 1, b + 4); k++){ subS += subE[k]; lowS += lowE[k]; midS += midE[k]; highS += highE[k]; }
    let tailS = 0, tailHighS = 0;
    for (let k = Math.min(blocks - 1, b + 6); k <= Math.min(blocks - 1, b + 17); k++){ tailS += totalE[k]; tailHighS += highE[k]; }
    const feat = o.debug ? {} : null;
    const kitIdx = classify(subS, lowS, midS, highS, tailS, tailHighS, highS, feat);
    const rel = Math.min(1, Math.sqrt(Math.max(0, flux[b] / maxFlux)));
    const onset = b * BLOCK / sr;
    const offset = Math.min(duration, onset + KIT_DUR[kitIdx]);
    if (!(offset > onset)) continue;
    events.push({
      type: 'note', onset, offset, pitch: DRUM_KIT_MIDI[kitIdx],
      velocity: Math.max(1, Math.min(127, Math.round(62 + 58 * rel))),
      confidence: Math.max(0.35, Math.min(0.98, 0.5 + 0.45 * rel)),
      extra: feat ? { kit: KIT_IDS[kitIdx], features: feat } : { kit: KIT_IDS[kitIdx] }
    });
  }
  return createEventIR({
    duration,
    source: Object.assign({ backend: 'drum-onset', backendVersion: '1', model: 'onset-band', modelVersion: '1' }, o.source || {}),
    tracks: [{ id: 'drums-0', name: '鼓组', instrument: 'drums', events }]
  });
}
