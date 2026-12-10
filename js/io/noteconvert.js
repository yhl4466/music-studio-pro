/* [noteconvert.js] 识别结果 → 工程音符数据的**唯一转换器**
   =========================================================================
   这一层是整个"音频识别"功能与原有工作站之间的接缝，也是它最重要的部分：
   识别出来的音符不是另一套乐谱数据，而是被翻译成工程原生结构：

     · 落在 16 分网格上的音  → t.pat[step][row] = 力度   （与手画/AI 生成的音完全同构）
     · 不在网格上的音        → t.prec[] = {row,u,durU,vel}（与 MIDI 导入的精确时值同一字段）
     · 调外音/半音           → t.acc[step][row] = ±1      （与 ♯/♭ 标记同一字段）

   于是导入之后：钢琴卷帘（时间线）能直接编辑、能播放、能保存、能导 MIDI、能撤销 ——
   全部由既有模块负责，本文件不重复实现其中任何一项。

   与 io/midi.js 的关系：MIDI 导入的"MIDI 音高 → 音阶行 + 升降号"反解逻辑与本文件
   同源（同为"最近自然音级 + 半音差"），但**不改动 midi.js**（保持其接口与行为不变），
   这里按同一口径独立实现一份，并额外支持"按识别音域自动规划 keyOct/rows"。
   ========================================================================= */
import { proj, newTrack, allocPat, ensurePatSizes, rowMidi, SPB, MAX_BARS } from '../core/state.js';
import { trackRows, octRowsOf, keyBaseMidi, degSemi, setAcc, PREC_U_PER_STEP } from '../core/theory.js';
import { hooks } from '../core/util.js';
import { beginEdit, commitEdit, markDirtyUI, setPendingPre } from './project.js';
import { rebuildEvents } from '../audio/engine.js';

export const DEFAULT_STEPS_PER_BEAT=4;          // 与 state.js 的 stepsPerQuarter 一致（16 分网格）
/* 一"步"的秒数：BPM 按**四分音符**计（工程里 barSeconds 是按拍号分母拍的，
   但 4/4 下两者一致；识别面板固定按 4/4 十六分网格换算，导入时若拍号不是 4/4，
   由调用方用工程自身 SPB() 决定小节长度，音符位置仍以"步"为准，不会错位）。 */
export function stepSeconds(bpm){return 60/Math.max(20,bpm||120)/DEFAULT_STEPS_PER_BEAT}

/* =========================================================================
   1. 音域规划：让识别出的音高一定能落到某条行上
   ---------------------------------------------------------------------------
   行 = 音阶度数，音高范围由 keyOct（基音八度）+ rows（行数）决定。
   识别出的旋律可能跨 2~3 个八度，默认的 15 行（2 八度）+ 某个 shift 未必盖得住，
   所以这里从最低音反推基音八度、从最高音反推行数，导入即可完整显示（不会"丢音"）。
   ========================================================================= */
export function planTrackRange(notes,opts={
}){
  const key=opts.key||proj.key||'C';
  const mode=opts.mode||proj.mode||'major';
  let lo=Infinity,hi=-Infinity;
  for(const n of notes){
    const m=Math.round(n.midi);
    if(!isFinite(m))continue;
    if(m<lo)lo=m;
    if(m>hi)hi=m;
  }
  if(!isFinite(lo)){lo=60;hi=72}
  /* 基音八度：先按 C 基准估，再按实际调名/调式回退到 <= 最低音 */
  let oct=Math.max(1,Math.min(7,Math.floor(lo/12)-1));
  let base=keyBaseMidi(key,oct);
  let guard=0;
  while(base>lo&&oct>1&&guard++<8){oct--;base=keyBaseMidi(key,oct)}
  /* 行数：覆盖到最高音（以八度为粒度，最少 2 个八度） */
  let octs=Math.max(2,Math.ceil((hi-base)/12));
  octs=Math.max(2,Math.min(8,octs));
  let rows=octRowsOf(octs);
  while(base+degSemi(mode,rows-1)<hi&&octs<8){octs++;rows=octRowsOf(octs)}
  return {keyOct:oct,rows,shift:0,base,octs,lo,hi};
}
/* 在一条轨里找"最近自然音级行 + 半音差"（与 io/midi.js 的 findRowWithAcc 同口径） */
export function findRowWithAcc(t,midi){
  const rows=trackRows(t);
  let best=0,bd=99,bacc=0;
  for(let r=0;r<rows;r++){
    const nat=rowMidi(t,r),d=Math.abs(midi-nat),a=midi-nat;
    if(d<bd||(d===bd&&bacc<0&&a>0)){bd=d;best=r;bacc=a}
  }
  return {row:best,acc:bacc,dist:bd};
}

/* =========================================================================
   2. 音符 → 轨道（不碰 proj，纯构造）
   ---------------------------------------------------------------------------
   opts: {
     bpm,            // 换算用的 BPM（必须与导入后工程 BPM 一致，见 importTranscribedNotes）
     role='lead', name,
     quantize=true,  // true=尽量落到网格（pat）；false=保留原始时间（prec）
     gridSteps=1,    // 量化粒度（1=1/16、2=1/8、4=1/4）
     steps,          // 轨道列数（调用方按最晚结束音算好）
     keyOct, rows,   // 可覆盖自动规划
     minGapSec=0.02  // 同格同行的重复音判定
   }
   返回 {track, placed, gridNotes, precNotes, skipped, maxStep, range}
   ========================================================================= */
export function buildTrackFromNotes(notes,opts={}){
  const bpm=opts.bpm>0?opts.bpm:(proj.bpm||120);
  const stepSec=stepSeconds(bpm);
  const grid=Math.max(1,Math.round(opts.gridSteps||1));
  const quantize=opts.quantize!==false;
  const range=planTrackRange(notes,opts);
  const rows=opts.rows&&opts.rows>=7?opts.rows:range.rows;
  const keyOct=opts.keyOct&&opts.keyOct>=1?opts.keyOct:range.keyOct;
  const steps=Math.max(16,Math.round(opts.steps||16));
  const t=newTrack('mel',opts.role||'lead',{
    name:opts.name||'音频识别 · 旋律',
    rows,keyOct,shift:0
  });
  allocPat(t,steps,rows);
  const cellStep=stepSec*grid;
  let placed=0,gridNotes=0,precNotes=0,skipped=0,maxStep=0;
  const seen=new Set();
  for(const n of notes){
    const midi=Math.round(n.midi);
    if(!isFinite(midi)||!(n.dur>0)){skipped++;continue}
    const hit=findRowWithAcc(t,midi);
    if(hit.dist>1.5){skipped++;continue}                 // 超出音域（正常情况下不会发生）
    const acc=(hit.acc===1||hit.acc===-1)?hit.acc:0;
    const row=hit.row;
    const vel=Math.min(1,Math.max(0.3,n.vel==null?0.8:n.vel));
    const st=n.start/stepSec;                            // 起始（步，含小数）
    const du=n.dur/stepSec;                              // 时值（步，含小数）
    if(quantize){
      const s0=Math.round(st/grid)*grid;
      const durS=Math.max(grid,Math.round(du/grid)*grid);
      if(s0<0||s0>=steps){skipped++;continue}
      if(seen.has('g'+s0+'|'+row)){skipped++;continue}    // 同格同行重复 → 丢一个
      seen.add('g'+s0+'|'+row);
      const n2=Math.min(durS,steps-s0);
      for(let k=0;k<n2;k+=grid){
        const s=s0+k;
        if(s>=steps)break;
        t.pat[s][row]=Math.max(t.pat[s][row]||0,k===0?vel:vel*0.9);
      }
      if(acc)setAcc(t,s0,row,acc);
      maxStep=Math.max(maxStep,s0+n2);
      placed++;gridNotes++;
    }else{
      if(st<0||st>=steps){skipped++;continue}
      const step=Math.floor(st);
      const u=step*PREC_U_PER_STEP+Math.round((st-step)*PREC_U_PER_STEP);
      const durU=Math.max(1,Math.round(du*PREC_U_PER_STEP));
      if(u+durU>steps*PREC_U_PER_STEP){skipped++;continue}
      const key='p'+u+'|'+row;
      if(seen.has(key)){skipped++;continue}
      seen.add(key);
      if(t.pat[step]&&t.pat[step][row]>0){skipped++;continue} // 与网格音冲突：网格音优先
      t.prec.push({row,u,durU,vel});
      if(acc)setAcc(t,step,row,acc);
      maxStep=Math.max(maxStep,Math.ceil((u+durU)/PREC_U_PER_STEP));
      placed++;precNotes++;
    }
  }
  return {track:t,placed,gridNotes,precNotes,skipped,maxStep,range:{keyOct,rows,...range}};
}

/* 一段音符需要多少列（步）：按最晚结束音 + 向上取整到小节 */
export function stepsForNotes(notes,bpm,gridSteps=1){
  const stepSec=stepSeconds(bpm),grid=Math.max(1,gridSteps||1);
  let last=0;
  for(const n of notes){
    const e=(n.start+Math.max(0,n.dur))/stepSec;
    if(e>last)last=e;
  }
  const spb=SPB();
  return Math.max(spb,Math.ceil((last+1)/spb)*spb);
}

/* =========================================================================
   3. 导入工程（唯一会改 proj 的入口；走既有撤销事务）
   ---------------------------------------------------------------------------
   opts: {bpm, applyBpm=true, role, name, quantize, gridSteps, replace=false}
   返回 {ok, track, placed, gridNotes, precNotes, skipped, steps, bars, bpmApplied}
   ========================================================================= */
export function importTranscribedNotes(notes,opts={}){
  if(!notes||!notes.length)throw new Error('没有可导入的音符');
  if(!proj||!Array.isArray(proj.tracks))throw new Error('工程尚未载入');
  const applyBpm=opts.applyBpm!==false;
  const bpm=opts.bpm>0?opts.bpm:(proj.bpm||120);
  const gridSteps=Math.max(1,Math.round(opts.gridSteps||1));
  /* 先算出需要的列数（用将要生效的 BPM） */
  const need=stepsForNotes(notes,bpm,gridSteps);
  const limit=MAX_BARS*SPB();
  const steps=Math.max(16,Math.min(limit,need));
  /* 1) 先纯构造，任何错误都在动 proj 之前抛出 */
  const built=buildTrackFromNotes(notes,Object.assign({},opts,{bpm,steps,gridSteps}));
  if(!built.placed)throw new Error('没有音符能落进当前调式/音域，请调整调性或音域后重试');
  /* 2) 事务式写入 */
  beginEdit();
  const prevSteps=proj.steps,prevSel=proj.sel,prevBpm=proj.bpm;
  try{
    if(applyBpm)proj.bpm=bpm;
    if(steps>proj.steps)proj.steps=steps;
    const track=built.track;
    proj.tracks.push(track);
    proj.sel=proj.tracks.length-1;
    ensurePatSizes();                 // 曲长变长时按既有规则补齐所有轨（复制保留原数据）
    rebuildEvents();
    hooks.ui?.structural?.(true);     // 时间线重建（与"添加音轨"同一入口）
    hooks.ui?.syncBpmUI?.();
    markDirtyUI();
    commitEdit();
    const truncated=need>limit;
    return {
      ok:true,track,
      placed:built.placed,gridNotes:built.gridNotes,precNotes:built.precNotes,skipped:built.skipped,
      steps:proj.steps,bars:Math.round(proj.steps/SPB()),bpmApplied:applyBpm?bpm:(proj.bpm||120),
      range:built.range,truncated
    };
  }catch(e){
    /* 回滚：只回滚本函数动过的三个字段 + 刚 push 的轨（不重建，避免二次伤害） */
    proj.steps=prevSteps;proj.sel=prevSel;proj.bpm=prevBpm;
    if(proj.tracks[proj.tracks.length-1]===built.track)proj.tracks.pop();
    setPendingPre(null);
    throw e;
  }
}
/* 供 UI 预估"导入后会占多少小节 / 会不会被 MAX_BARS 截断" */
export function previewImport(notes,bpm,gridSteps=1){
  const need=stepsForNotes(notes,bpm,gridSteps);
  const limit=MAX_BARS*SPB();
  return {needSteps:need,steps:Math.min(limit,Math.max(16,need)),bars:Math.round(Math.min(limit,need)/SPB()),truncated:need>limit,limitSteps:limit};
}
