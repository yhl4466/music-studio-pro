/* [transcribe/worker.js] 分析 Worker（module worker）
   ---------------------------------------------------------------------------
   为什么需要它：基频检测是每帧 2 次 2048 点 FFT 的重活，30 秒音频约 2500 帧、
   主线程要占用 1–4 秒 —— 直接放主线程会让整个工作站（播放头、格子编辑）卡住。
   放这里后主线程只做画波形/进度，**识别跑多久都不影响原有编辑与播放**。
   协议（主线程 → 这里）：
     {type:'analyze', id, sampleRate, length, channels, mono:Float32Array, opts}
     {type:'cancel',  id}
   （这里 → 主线程）：{type:'progress',id,pct} / {type:'done',id,result} / {type:'error',id,message}
   Worker 不可用（老浏览器/CSP）时，js/audio/transcribe/index.js 会自动退回主线程分块，
   数值结果完全一致，只是会占用主线程。 */
import { createAnalysisJob } from './analyze.js';

const live=new Map();

self.onmessage=async(e)=>{
  const msg=e.data||{};
  if(msg.type==='cancel'){
    const st=live.get(msg.id);
    if(st)st.cancelled=true;
    return;
  }
  if(msg.type!=='analyze')return;
  const id=msg.id;
  const st={cancelled:false};
  live.set(id,st);
  try{
    const bufferLike={
      length:msg.length,
      sampleRate:msg.sampleRate,
      numberOfChannels:1,
      getChannelData:()=>msg.mono
    };
    const opts=Object.assign({},msg.opts||{},{mono:msg.mono,channels:msg.channels});
    const job=createAnalysisJob(bufferLike,opts);
    let last=-1;
    /* 每 48 帧一批；每批之间让出事件循环，这样 cancel 消息能被处理 */
    while(true){
      const r=job.step(128);
      if(r.done)break;
      const pct=job.progress();
      if(pct-last>=0.01){
        last=pct;
        self.postMessage({type:'progress',id,pct});
      }
      if(st.cancelled){live.delete(id);self.postMessage({type:'cancelled',id});return}
      await new Promise(r2=>setTimeout(r2,0));
      if(st.cancelled){live.delete(id);self.postMessage({type:'cancelled',id});return}
    }
    const result=job.finish();
    live.delete(id);
    self.postMessage({type:'done',id,result});
  }catch(err){
    live.delete(id);
    self.postMessage({type:'error',id,message:(err&&err.message)?err.message:String(err)});
  }
};
