/* [transcribe/rhythm.js] 节奏层：起音包络 → BPM / 拍点相位；按音符起音微调 BPM
   ---------------------------------------------------------------------------
   做法（自相关 + 相位搜索，不引入外部节拍跟踪库）：
     1) 起音包络 e[n]：谱通量（pitch.js 每帧顺带算）去均值、半波整流；
     2) 对 e 做自相关，搜索 50–200 BPM 对应的滞后，取局部极大；
        再用"倍数谐波加权"把半速/倍速拉回 80–160 的常用区间；
     3) 相位：在 [0,lag) 内找让 Σ e[o+k·lag] 最大的 o → 拍点序列；
     4) refineBpm：用已识别音符的起音对 16 分网格做 ±5% 的网格搜索，
        取"起音离最近网格线最近"的 BPM —— 比纯自相关准，且天然贴合本工程的网格。
   局限（写进文档、也在 UI 里提示）：变速曲、自由节奏、弱起音（纯弦乐连奏）会不准；
   BPM 只是"建议值"，用户可随手改，改了网格与量化会立即跟随。 */
/* 简单的去均值 + 半波整流 */
function onsetEnvelope(flux){
  const n=flux.length,e=new Float32Array(n);
  if(!n)return e;
  let mean=0;
  for(let i=0;i<n;i++)mean+=flux[i];
  mean/=n;
  let max=0;
  for(let i=0;i<n;i++){const v=flux[i]-mean;e[i]=v>0?v:0;if(e[i]>max)max=e[i]}
  if(max>1e-9)for(let i=0;i<n;i++)e[i]/=max;
  return e;
}
function acfAt(e,lag){
  const n=e.length;
  if(lag<=0||lag>=n)return 0;
  let s=0;
  for(let i=0;i<n-lag;i++)s+=e[i]*e[i+lag];
  return s/(n-lag);
}
/* 估计 BPM 与拍点。fps = 帧率；duration = 音频时长（秒） */
export function estimateTempo(flux,fps,duration){
  const e=onsetEnvelope(flux);
  const empty={bpm:0,strength:0,lagFrames:0,phaseFrames:0,beats:[],envelope:e};
  if(e.length<fps*2)return empty;                       // 不足 2 秒，不给建议
  const lagMin=Math.max(2,Math.floor(fps*60/200));      // 200 BPM
  const lagMax=Math.min(e.length-2,Math.ceil(fps*60/50)); // 50 BPM
  if(lagMax<=lagMin+2)return empty;
  let bestLag=0,bestScore=0;
  const scores=new Float32Array(lagMax+2);
  for(let lag=lagMin;lag<=lagMax;lag++){
    /* 倍数加权：真正的拍周期在 2/3/4 倍滞后上也有响应，用它们压掉"半个周期"的假峰 */
    let s=acfAt(e,lag);
    if(lag*2<=lagMax)s+=0.6*acfAt(e,lag*2);
    if(lag*3<=lagMax)s+=0.35*acfAt(e,lag*3);
    scores[lag]=s;
    if(s>bestScore){bestScore=s;bestLag=lag}
  }
  if(bestLag<=0||bestScore<=1e-9)return empty;
  /* 半速/倍速归一到 80–160：先看 lag/2 有没有接近强度的峰（= 实际是双倍速） */
  const half=Math.round(bestLag/2);
  if(half>=lagMin&&scores[half]>0.8*bestScore)bestLag=half;
  let bpm=60*fps/bestLag;
  while(bpm>160&&bestLag*2<=lagMax){bestLag*=2;bpm=60*fps/bestLag}
  while(bpm<80&&bestLag/2>=lagMin){bestLag/=2;bpm=60*fps/bestLag}
  /* 抛物线细化 lag */
  const li=Math.round(bestLag);
  let lagRef=bestLag;
  if(li-1>=lagMin&&li+1<=lagMax){
    const y0=scores[li-1],y1=scores[li],y2=scores[li+1];
    const den=y0-2*y1+y2;
    if(den!==0){
      const d=0.5*(y0-y2)/den;
      if(d>-0.5&&d<0.5)lagRef=li+d;
    }
  }
  const bpmRef=60*fps/lagRef;
  /* 相位搜索（用细化的 lag，按整帧取样） */
  let phase=0,phaseScore=-1;
  const lagI=Math.max(1,Math.round(lagRef));
  for(let o=0;o<lagI;o++){
    let s=0,c=0;
    for(let k=o;k<e.length;k+=lagI){s+=e[k];c++}
    if(c>0){s/=Math.sqrt(c);if(s>phaseScore){phaseScore=s;phase=o}}
  }
  const beats=[];
  const nBeats=Math.floor((e.length-phase)/lagI)+1;
  for(let k=0;k<nBeats;k++){
    const t=(phase+k*lagI)/fps;
    if(t<=duration+0.001)beats.push(t);
  }
  return {bpm:bpmRef,strength:bestScore,lagFrames:lagRef,phaseFrames:phase,beats,envelope:e};
}
/* 用音符起音对网格做 BPM 微调：返回最佳 BPM（保留两位小数）。
   stepsPerBeat=4（十六分网格），在 ±5% 内按 0.05 BPM 搜索，网格相位也一起搜。 */
export function refineBpm(onsets,bpm0,stepsPerBeat=4){
  if(!onsets||onsets.length<4||!(bpm0>0))return {bpm:bpm0,fit:0,gridSec:60/bpm0/stepsPerBeat};
  const lo=bpm0*0.95,hi=bpm0*1.05;
  let best=bpm0,bestScore=-1,bestPhase=0;
  const PHASE_STEPS=24;
  /* 给定 BPM，搜最优相位并返回得分 */
  const scoreOf=(bpm)=>{
    const step=60/bpm/stepsPerBeat;
    let bs=-1,bp=0;
    for(let p=0;p<PHASE_STEPS;p++){
      const phase=step*p/PHASE_STEPS;
      let score=0;
      for(let i=0;i<onsets.length;i++){
        const t=onsets[i]-phase;
        const k=Math.round(t/step);
        const d=t-k*step;
        score+=Math.exp(-(d*d)/(2*(step*0.12)*(step*0.12))); // σ≈12% 步长
      }
      if(score>bs){bs=score;bp=phase}
    }
    return {score:bs,phase:bp};
  };
  for(let bpm=lo;bpm<=hi+1e-9;bpm+=0.05){
    const r2=scoreOf(bpm);
    if(r2.score>bestScore){bestScore=r2.score;best=bpm;bestPhase=r2.phase}
  }
  /* 抑制"过拟合"：自相关给出的原始 BPM 若只差 1.5% 以内，优先用它 ——
     9 个起音这种小样本上，网格搜索很容易把 100 拉到 100.8（听感上是同一个速度，
     但长曲会累积漂移）。 */
  const raw=scoreOf(bpm0);
  if(raw.score>=bestScore*0.985&&Math.abs(bpm0-best)>0.05){best=bpm0;bestPhase=raw.phase;bestScore=raw.score}
  return {bpm:Math.round(best*100)/100,fit:bestScore/onsets.length,gridSec:60/best/stepsPerBeat,phase:bestPhase};
}
