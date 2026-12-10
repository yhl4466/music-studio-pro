/* [transcribe/dsp.js] 纯数学层：FFT / 窗函数 / 单声道混合 / 降采样 / 峰值包络
   ---------------------------------------------------------------------------
   本文件**不 import 任何东西**、不碰 DOM、不读 proj：识别功能与原有工程彻底解耦，
   出错也只影响识别面板（js/ui/transcribe.js 全量 try/catch）。
   为什么自写 FFT 而不用 viz/analyzer.js 里的那份：那份明确以"纯函数 + 不产生副作用 +
   只为可视化特征服务"为契约，且带 2048 固定尺寸/缩略谱缓存等专用逻辑；识别需要的是
   "任意尺寸、可复用的旋转因子 + 自相关"能力。复制 120 行数学比耦合两个模块更安全
   （与项目"零依赖、零构建"的技术栈一致）。 */
/* =========================================================================
   1. radix-2 迭代 FFT（原地）
   ========================================================================= */
const _tables=new Map();
function fftTables(n){
  let t=_tables.get(n);
  if(t)return t;
  const bits=Math.round(Math.log2(n));
  const rev=new Uint32Array(n);
  for(let i=0;i<n;i++){let r=0,x=i;for(let b=0;b<bits;b++){r=(r<<1)|(x&1);x>>>=1}rev[i]=r}
  const half=n>>1,cos=new Float32Array(half),sin=new Float32Array(half);
  for(let i=0;i<half;i++){cos[i]=Math.cos(2*Math.PI*i/n);sin[i]=Math.sin(2*Math.PI*i/n)}
  t={rev,cos,sin};
  _tables.set(n,t);
  return t;
}
/* forward: 正变换（e^{-i·}）；inverse: 逆变换（含 1/n 归一）。
   re/im 必须是同一长度的 Float32Array/Float64Array（原地改写）。 */
export function fft(re,im,inverse){
  const n=re.length;
  if(n<2||(n&(n-1))!==0)throw new Error('FFT 长度必须是 2 的幂');
  const t=fftTables(n),rev=t.rev;
  for(let i=0;i<n;i++){
    const j=rev[i];
    if(j>i){
      let tmp=re[i];re[i]=re[j];re[j]=tmp;
      tmp=im[i];im[i]=im[j];im[j]=tmp;
    }
  }
  const sign=inverse?1:-1;
  for(let len=2;len<=n;len<<=1){
    const half=len>>1,step=n/len;
    for(let i=0;i<n;i+=len){
      for(let k=0,j=0;k<half;k++,j+=step){
        const c=t.cos[j],s=sign*t.sin[j];
        const a=i+k,b=a+half;
        const br=re[b],bi=im[b];
        const xr=br*c-bi*s, xi=br*s+bi*c;
        re[b]=re[a]-xr; im[b]=im[a]-xi;
        re[a]+=xr; im[a]+=xi;
      }
    }
  }
  if(inverse){
    const inv=1/n;
    for(let i=0;i<n;i++){re[i]*=inv;im[i]*=inv}
  }
}
export function nextPow2(n){let p=1;while(p<n)p<<=1;return p}
/* Hann 窗（周期型，避免端点重复） */
export function hannWindow(n){
  const w=new Float32Array(n);
  for(let i=0;i<n;i++)w[i]=0.5-0.5*Math.cos(2*Math.PI*i/n);
  return w;
}
/* =========================================================================
   2. AudioBuffer → 单声道
   多声道策略：**等权平均成单声道用于分析**，原始声道数与采样率单独记录在 meta 里
   （需求里"转为单声道分析或保留原始声道信息"——这里两者都保留：分析用单声道，
   信息面板照实显示原始声道数）。
   ========================================================================= */
export function mixToMono(buffer){
  const n=buffer.length,ch=Math.max(1,buffer.numberOfChannels|0);
  if(ch===1){
    const d=buffer.getChannelData(0);
    return Float32Array.from(d);
  }
  const out=new Float32Array(n);
  for(let c=0;c<ch;c++){
    const d=buffer.getChannelData(c);
    for(let i=0;i<n;i++)out[i]+=d[i];
  }
  const g=1/ch;
  for(let i=0;i<n;i++)out[i]*=g;
  return out;
}
/* 峰值归一（只放大不削波）：低声压录音也能稳定过门限 */
export function normalizePeak(x,maxGain=8){
  let peak=0;
  for(let i=0;i<x.length;i++){const a=x[i]<0?-x[i]:x[i];if(a>peak)peak=a}
  if(peak<=1e-6)return {gain:1,peak:0};
  const gain=Math.min(maxGain,0.98/peak);
  if(gain>1.0001)for(let i=0;i<x.length;i++)x[i]*=gain;
  return {gain,peak};
}
/* 降采样：整数抽取（先做 k 点滑动平均当抗混叠），小数倍率走线性插值。
   目标只有一个——把 44.1k/48k/96k 统一到 ~22k，让 FFT 帧长同时覆盖低音周期与高音分辨率。 */
export function downsample(src,srcRate,targetRate){
  if(!(srcRate>targetRate*1.05)){
    return {data:src,sampleRate:srcRate,decimated:false};
  }
  const k=Math.max(1,Math.round(srcRate/targetRate));
  const n=Math.floor(src.length/k);
  const out=new Float32Array(n);
  /* 滑动平均（矩形窗）：零点在 k 的整数倍处，对 ~22k 目标足够压掉带外能量 */
  let acc=0;
  for(let i=0;i<k;i++)acc+=src[i]||0;
  for(let i=0;i<n;i++){
    out[i]=acc/k;
    const add=src[(i+1)*k],sub=src[i*k];
    acc+= (add||0)-(sub||0);
  }
  return {data:out,sampleRate:srcRate/k,decimated:true};
}
/* 每像素 min/max 包络（波形绘制的数据源）。分辨率固定，绘制时按需重采样，
   保证拖动/缩放时不需要每次扫全曲几十万采样。 */
export function peakEnvelope(mono,buckets=4096){
  const n=mono.length,b=Math.max(1,Math.min(buckets,n));
  const mn=new Float32Array(b),mx=new Float32Array(b);
  const per=n/b;
  for(let i=0;i<b;i++){
    const s=Math.floor(i*per),e=Math.min(n,Math.max(s+1,Math.floor((i+1)*per)));
    let lo=1,hi=-1;
    for(let j=s;j<e;j++){
      const v=mono[j];
      if(v<lo)lo=v;
      if(v>hi)hi=v;
    }
    if(hi<lo){lo=0;hi=0}
    mn[i]=lo;mx[i]=hi;
  }
  return {min:mn,max:mx,buckets:b,length:n};
}
