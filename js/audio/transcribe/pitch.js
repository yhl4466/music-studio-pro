/* [transcribe/pitch.js] 帧级基频检测（McLeod Pitch Method / NSDF）
   ---------------------------------------------------------------------------
   为什么不是"找频谱峰值"：频谱峰值只给出"能量最强的频率"，泛音比基频强时会把
   八度/五度认错；而基频检测要做的是"找波形自身的周期"。
   这里用 MPM（NSDF 归一化平方差函数）：
     r(τ)  = Σ_j x[j]·x[j+τ]                （FFT 求线性自相关）
     m(τ)  = Σ_j x[j]² , m'(τ)=Σ_j x[j+τ]²   （前缀和，O(1) 取）
     n(τ)  = 2·r(τ) / (m(τ)+m'(τ))          ∈ [-1,1]，与音量无关
   取 n(τ) 的局部极大值；按 McLeod 规则取"首个 ≥ k·max 的峰"，可直接压掉
   "取到 2 倍周期（低八度）"这个最常见的错误。峰值再用抛物线插值到亚采样精度。
   代价：每帧 2 次 2048 点 FFT（正 + 逆），实测可接受（见 docs 的测试数据）。
   ---------------------------------------------------------------------------
   本模块同样零依赖、零副作用：只吃 Float32Array，只吐数字。 */
import { fft, nextPow2, hannWindow } from './dsp.js';
/* =========================================================================
   检测器工厂：所有缓冲区/旋转因子只分配一次，逐帧零分配（长音频不抖动）
   opts: { sr, frameSize=1024, fMin=55, fMax=2000, k=0.88 }
   ========================================================================= */
export function createPitchDetector(opts){
  const sr=opts.sr;
  const N=Math.max(256,opts.frameSize||1024);
  const M=nextPow2(N*2);
  const fMin=opts.fMin||55, fMax=opts.fMax||2000;
  const tauMin=Math.max(2,Math.floor(sr/fMax));
  const tauMax=Math.min(N-4,Math.ceil(sr/fMin));
  const k=opts.k!=null?opts.k:0.88;
  const win=hannWindow(N);
  /* 帧缓冲（加窗后）与 FFT 工作区 */
  const fre=new Float32Array(M), fim=new Float32Array(M);
  /* 平方前缀和：pre[i]=Σ_{j<i} x[j]²（窗口内前 W 个样本） */
  const pre=new Float32Array(N+1);
  const nsdf=new Float32Array(tauMax+1);
  /* 谱通量：上一帧的对数幅度（只用 0..N/2 个 bin） */
  const bins=(M>>1);
  const prevMag=new Float32Array(bins+1);
  let hasPrev=false;
  const mag=new Float32Array(bins+1);
  function detect(src,off){
    /* ---- 1) 加窗 + 能量 + 平方前缀和 ---- */
    let e=0;
    for(let i=0;i<N;i++){
      const v=src[off+i];
      fre[i]=v*win[i];
      e+=v*v;
    }
    const rms=Math.sqrt(e/N);
    /* ---- 2) 自相关（零填充到 M，保证 τ<N 范围内是线性相关） ---- */
    for(let i=N;i<M;i++){fre[i]=0}
    for(let i=0;i<M;i++)fim[i]=0;
    fft(fre,fim,false);
    /* 谱通量顺手在这里算（同一份频谱）：log 压缩 + 半波整流 */
    let flux=0;
    for(let b=1;b<=bins;b++){
      const re=fre[b],im=fim[b];
      const m=Math.sqrt(re*re+im*im);
      mag[b]=m;
      const lm=Math.log1p(m*40);
      if(hasPrev){
        const d=lm-Math.log1p(prevMag[b]*40);
        if(d>0)flux+=d;
      }
    }
    for(let b=1;b<=bins;b++)prevMag[b]=mag[b];
    hasPrev=true;
    flux/=bins;
    for(let i=0;i<M;i++){fre[i]=fre[i]*fre[i]+fim[i]*fim[i];fim[i]=0}
    fft(fre,fim,true);
    const acf=fre;   // acf[τ] = Σ_j x[j]x[j+τ]（j 覆盖重叠区）
    pre[0]=0;
    for(let i=0;i<N;i++)pre[i+1]=pre[i]+win[i]*win[i]*src[off+i]*src[off+i];
    /* ---- 3) NSDF ---- */
    const total=pre[N];
    let bestVal=0;
    for(let t=0;t<=tauMax;t++){
      const m=pre[N-t];
      const mp=total-pre[t];
      const den=m+mp;
      nsdf[t]=den>1e-12?(2*acf[t])/den:0;
    }
    /* 只关心 [tauMin,tauMax]：先找全局最大 */
    let gMax=0;
    for(let t=tauMin;t<=tauMax;t++)if(nsdf[t]>gMax)gMax=nsdf[t];
    if(gMax<0.30)return {f0:0,conf:gMax,rms,flux};
    /* ---- 4) 峰选择：首个 ≥ k·max 的局部极大（McLeod 规则） ---- */
    const thr=gMax*k;
    let chosen=-1;
    for(let t=tauMin+1;t<tauMax;t++){
      if(nsdf[t]>=nsdf[t-1]&&nsdf[t]>=nsdf[t+1]&&nsdf[t]>=thr){chosen=t;break}
    }
    if(chosen<0){
      for(let t=tauMin;t<=tauMax;t++)if(nsdf[t]===gMax){chosen=t;break}
    }
    if(chosen<=0)return {f0:0,conf:gMax,rms,flux};
    /* ---- 5) 抛物线插值（亚采样） ---- */
    const y0=nsdf[chosen-1],y1=nsdf[chosen],y2=nsdf[chosen+1];
    const den=y0-2*y1+y2;
    let delta=den!==0?0.5*(y0-y2)/den:0;
    if(!(delta>-0.5&&delta<0.5))delta=0;
    const tau=chosen+delta;
    const f0=tau>0?sr/tau:0;
    return {f0,conf:y1,rms,flux};
  }
  return {detect,frameSize:N,tauMin,tauMax,sr};
}
export function hzToMidi(f){return 69+12*Math.log2(f/440)}
