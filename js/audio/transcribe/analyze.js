/* [transcribe/analyze.js] 分析编排：分帧 → 基频/能量/谱通量 → 音符分段 → BPM
   ---------------------------------------------------------------------------
   对外只暴露 createAnalysisJob(bufferLike, opts)：
     · step(n)   处理 n 帧（Worker 与主线程都是"批量推进"，天然可取消、可报进度）
     · finish()  后处理并返回结果
   这样同一份算法既能跑在 Worker 里，也能在 Worker 不可用时退回主线程分块执行，
   两条路径的数值结果**完全一致**（不存在"降级版算法"）。
   音符判定原则（可解释、可调）：
     · 有声帧 = 能量过门限 且 基频置信度 ≥ confMin 且 基频在 [fMin,fMax]；
     · 对基频做 5 帧中值滤波（压掉单帧八度跳变/颤音毛刺）；
     · 量化到最近半音后做游程编码，短于 minNoteSec 的游程并入前一个音或丢弃；
     · 同音高、间隔 ≤ maxGapSec 的相邻游程合并（连奏的一个音不碎成两半）；
     · 独有"八度毛刺"规则：时长很短且恰好比左右都高/低一个八度的音直接丢弃。 */
import { mixToMono, downsample, normalizePeak } from './dsp.js';
import { createPitchDetector, hzToMidi } from './pitch.js';
import { estimateTempo, refineBpm } from './rhythm.js';

export const DEFAULTS={
  frameSize:1024,
  hopSec:0.02,          // ≈20ms（22050Hz 下 441 采样）：再密就只是徒增耗时，音符时间精度已足够
  fMin:55,              // A1
  fMax:2000,            // B6
  confMin:0.55,         // NSDF 置信度门限
  silenceRatio:0.04,    // 相对最强帧的能量门限
  minNoteSec:0.075,     // 最短音符
  maxGapSec:0.055,      // 同音合并的最大间隔
  pitchTol:0.75,        // 半音容差（超过则视为换音）
  targetRate:22050,
  region:null           // {start,end} 秒：只分析选区
};

function medianOf(arr){
  if(!arr.length)return 0;
  const a=arr.slice().sort((x,y)=>x-y);
  const m=a.length>>1;
  return a.length%2?a[m]:(a[m-1]+a[m])*0.5;
}

/* bufferLike 只需要 {length, sampleRate, numberOfChannels, getChannelData(i)}，
   便于 Node/测试环境用普通对象直接喂数据（不必真造 AudioBuffer）。 */
export function createAnalysisJob(bufferLike,options){
  const opts=Object.assign({},DEFAULTS,options||{});
  const srcRate=bufferLike.sampleRate;
  /* options.mono：调用方（Worker 路径）已经混成单声道并转移过来，
     直接用可以少一次 8M 浮点拷贝；没有就用 bufferLike 现场混。 */
  let mono=(options&&options.mono instanceof Float32Array)?options.mono:mixToMono(bufferLike);
  let regionStart=0;
  if(opts.region&&opts.region.end>opts.region.start){
    const s=Math.max(0,Math.floor(opts.region.start*srcRate));
    const e=Math.min(mono.length,Math.ceil(opts.region.end*srcRate));
    if(e-s>srcRate*0.25)mono=mono.slice(s,e);
    regionStart=s/srcRate;
  }
  normalizePeak(mono,8);
  const ds=downsample(mono,srcRate,opts.targetRate);
  const data=ds.data, sr=ds.sampleRate;
  const frameSize=Math.min(opts.frameSize,1024);
  const hop=Math.max(64,Math.round(sr*opts.hopSec));
  const total=Math.max(0,Math.floor((data.length-frameSize)/hop)+1);
  const fps=sr/hop;
  const det=createPitchDetector({sr,frameSize,fMin:opts.fMin,fMax:opts.fMax});
  const midiArr=new Float32Array(total);
  const confArr=new Float32Array(total);
  const rmsArr=new Float32Array(total);
  const fluxArr=new Float32Array(total);
  let cursor=0;
  const meta={
    sampleRate:srcRate, channels:(opts.channels||bufferLike.numberOfChannels||1),
    duration:bufferLike.length/srcRate,
    analysisRate:sr, hopSec:hop/sr, frameSec:frameSize/sr,
    frames:total, regionStart, regionEnd:regionStart+data.length/sr,
    downsampled:ds.decimated
  };
  function step(n){
    const end=Math.min(total,cursor+(n|0||64));
    for(;cursor<end;cursor++){
      const off=cursor*hop;
      if(off+frameSize>data.length)break;
      const r=det.detect(data,off);
      confArr[cursor]=r.conf;
      rmsArr[cursor]=r.rms;
      fluxArr[cursor]=r.flux;
      midiArr[cursor]=(r.f0>=opts.fMin&&r.f0<=opts.fMax)?hzToMidi(r.f0):0;
    }
    return {done:cursor>=total,processed:cursor,total};
  }
  function progress(){return total?Math.min(1,cursor/total):1}

  /* ---------------- 后处理 ---------------- */
  function segment(){
    const n=total, frameSec=hop/sr;
    let maxRms=0;
    for(let i=0;i<n;i++)if(rmsArr[i]>maxRms)maxRms=rmsArr[i];
    const gate=Math.max(2e-4,maxRms*opts.silenceRatio);
    const voiced=new Uint8Array(n);
    for(let i=0;i<n;i++){
      voiced[i]=(rmsArr[i]>=gate&&confArr[i]>=opts.confMin&&midiArr[i]>0)?1:0;
    }
    /* 中值滤波（只在有声帧上取邻域，5 帧） */
    const sm=new Float32Array(n);
    for(let i=0;i<n;i++){
      if(!voiced[i]){sm[i]=0;continue}
      const buf=[];
      for(let k=-2;k<=2;k++){
        const j=i+k;
        if(j>=0&&j<n&&voiced[j])buf.push(midiArr[j]);
      }
      sm[i]=medianOf(buf);
    }
    /* 量化到半音 → 游程 */
    const minFrames=Math.max(2,Math.round(opts.minNoteSec/frameSec));
    let labels=new Int32Array(n).fill(-999);
    for(let i=0;i<n;i++)labels[i]=voiced[i]?Math.round(sm[i]):-999;
    /* 短游程吸收：长度 < minFrames 的段，若两侧同音高则并回，否则丢弃 */
    let changed=true,guard=0;
    while(changed&&guard++<8){
      changed=false;
      let i=0;
      while(i<n){
        if(labels[i]===-999){i++;continue}
        let j=i;
        while(j<n&&labels[j]===labels[i])j++;
        const len=j-i;
        const prev=i>0?labels[i-1]:-999;
        const next=j<n?labels[j]:-999;
        if(len<minFrames){
          if(prev===next&&prev!==-999){
            for(let k=i;k<j;k++)labels[k]=prev;   // 两侧同高 → 并回（压掉颤音/毛刺）
          }else{
            for(let k=i;k<j;k++)labels[k]=-999;   // 孤立短段 → 丢弃
          }
          changed=true;
        }
        i=j;
      }
    }
    /* 游程 → 原始音段（允许 maxGap 内合并） */
    const raw=[];
    let i=0;
    while(i<n){
      if(labels[i]===-999){i++;continue}
      const pitch=labels[i];
      let j=i;
      while(j<n&&labels[j]===pitch)j++;
      const startFrame=i,endFrame=j; // [start,end)
      const prev=raw[raw.length-1];
      const gapFrames=i-(prev?prev.endFrame:0);
      if(prev&&prev.pitch===pitch&&gapFrames*hop/sr<=opts.maxGapSec){
        prev.endFrame=endFrame;
        prev.frames.push(...range(i,j));
      }else{
        raw.push({pitch,startFrame,endFrame,frames:range(i,j)});
      }
      i=j;
    }
    function range(a,b){const r=[];for(let k=a;k<b;k++)r.push(k);return r}
    /* 起止精修 —— 这是"时间准不准"的关键一步。
       帧窗长 46ms：一个音在 T 时刻起振时，只要窗尾越过 T 就有能量，
       所以"有声帧"会比真实起音早约 0.75 个窗长（RMS 是"整窗能量/窗长"，
       幅度台阶下 RMS 走到 50% 的位置正好是 T-0.75N）。
       反解：以"帧 RMS 达到本音峰值 50%"的帧为锚，再 +0.75×窗长，得到真实起止。
       起止用同一个偏移，时值（差值）不受影响，只有绝对位置被校正。 */
    const edgeOffset=frameSec*0.75;
    const refineEdges=(r)=>{
      let peak=0;
      for(const f of r.frames)if(rmsArr[f]>peak)peak=rmsArr[f];
      if(!(peak>0))return {s:r.startFrame,e:r.endFrame};
      const half=peak*0.5, tail=peak*0.3;   // 起音用 50%、收尾用 30%（衰减音的尾巴更长些）
      let s=r.startFrame,e=r.endFrame;
      for(const f of r.frames){if(rmsArr[f]>=half){s=f;break}}
      for(let k=r.frames.length-1;k>=0;k--){const f=r.frames[k];if(rmsArr[f]>=tail){e=f+1;break}}
      return {s,e};
    };
    /* 音段 → 音符（力度、置信度） */
    const notes=[];
    for(const r of raw){
      const ed=refineEdges(r);
      const startSec=regionStart+ed.s*hop/sr+edgeOffset;
      const dur=Math.max(hop/sr,(ed.e-ed.s)*hop/sr);
      if(dur<opts.minNoteSec*0.9)continue;
      let rmsSum=0,confSum=0;
      for(const f of r.frames){rmsSum+=rmsArr[f];confSum+=confArr[f]}
      const rmsAvg=rmsSum/Math.max(1,r.frames.length);
      const rel=maxRms>0?rmsAvg/maxRms:0;
      const vel=Math.min(1,Math.max(0.32,0.32+0.68*Math.sqrt(Math.max(0,rel))));
      notes.push({
        midi:r.pitch,
        start:Math.max(regionStart,startSec),
        dur,
        vel:Math.round(vel*100)/100,
        conf:Math.round((confSum/Math.max(1,r.frames.length))*100)/100
      });
    }
    /* 八度毛刺清理 */
    for(let k=notes.length-2;k>=1;k--){
      const a=notes[k-1],b=notes[k],c=notes[k+1];
      if(b.dur<0.1&&((b.midi-a.midi===12&&c.midi-b.midi===-12)||(b.midi-a.midi===-12&&c.midi-b.midi===12))){
        notes.splice(k,1);
      }
    }
    /* 相邻同音高、时间重叠/紧贴的重复项合并 */
    const merged=[];
    for(const nt of notes){
      const last=merged[merged.length-1];
      if(last&&last.midi===nt.midi&&nt.start<=last.start+last.dur+0.02){
        last.dur=Math.max(last.dur,nt.start+nt.dur-last.start);
        last.vel=Math.max(last.vel,nt.vel);
      }else merged.push(nt);
    }
    merged.sort((a,b)=>a.start-b.start||a.midi-b.midi);
    for(const nt of merged){
      nt.start=Math.round(nt.start*1000)/1000;
      nt.dur=Math.round(nt.dur*1000)/1000;
    }
    return merged;
  }

  function finish(){
    const notes=segment();
    const dur=meta.regionEnd>0?meta.regionEnd:meta.duration;
    const tempo=estimateTempo(fluxArr,fps,dur);
    let bpm=tempo.bpm||0;
    let fit=0;
    if(bpm>0&&notes.length>=5){
      const onsets=notes.map(x=>x.start).filter(t=>t>=0);
      const ref=refineBpm(onsets,bpm,4);
      if(ref&&ref.bpm>0){bpm=ref.bpm;fit=ref.fit}
    }
    bpm=bpm>0?Math.round(bpm*10)/10:0;
    /* 拍点重算：BPM 被微调后相位会漂，改用"起音对该 BPM 网格"的最优相位 */
    let beats=[];
    if(bpm>0){
      const step=60/bpm/4;
      let bestPhase=0,bestScore=-1;
      const nPh=32;
      for(let p=0;p<nPh;p++){
        const ph=step*p/nPh;
        let s=0;
        for(const nt of notes){
          const t=nt.start-ph;
          const k=Math.round(t/step);
          s+=Math.exp(-Math.pow((t-k*step)/(step*0.2),2));
        }
        if(s>bestScore){bestScore=s;bestPhase=ph}
      }
      for(let t=bestPhase;t<=dur+1e-6;t+=step*4){beats.push(Math.round(t*1000)/1000)}
    }
    /* 供 UI 画音高曲线的降采样轮廓（上限 1200 点，避免长曲传大数组） */
    const maxPts=1200;
    const stride=Math.max(1,Math.ceil(total/maxPts));
    const contourN=Math.ceil(total/stride);
    const contour=new Float32Array(contourN);
    for(let i=0,k=0;i<total;i+=stride,k++)contour[k]=midiArr[i];
    const pitches=notes.map(x=>x.midi);
    return {
      meta,
      notes,
      tempo:{
        bpm:Math.round(bpm*10)/10,
        rawBpm:Math.round((tempo.bpm||0)*10)/10,
        strength:Math.round((tempo.strength||0)*1000)/1000,
        fit:Math.round(fit*100)/100,
        beats
      },
      contour:{midi:contour,stride,fps:sr/(hop*stride),start:regionStart},
      stats:{
        noteCount:notes.length,
        minMidi:pitches.length?Math.min(...pitches):0,
        maxMidi:pitches.length?Math.max(...pitches):0
      }
    };
  }
  return {step,finish,progress,meta,total,get cursor(){return cursor}};
}