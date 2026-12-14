/* [transcribe/index.js] 对外 API：文件校验 / 解码 / 信息读取 / 分析编排（Worker 优先）
   ---------------------------------------------------------------------------
   这一层是识别的"边界"：外面（js/ui/transcribe.js）只跟它打交道。
   · 文件解码在**本地**完成（decodeAudioData），不会把音频上传到任何服务器；
   · 支持哪些格式取决于浏览器解码器（Chrome/Edge：WAV/MP3/FLAC/M4A/AAC/OGG/WebM；
     Safari：WAV/MP3/M4A/AAC；Firefox：WAV/MP3/FLAC/OGG/WebM）。不支持的编码会给出
     明确中文提示，而不是静默失败；
   · 分析走 Worker（不卡界面），Worker 不可用时自动退回主线程分块，结果一致；
   · 任何异常都包成 TranscribeError（带 code），由 UI 转成人话。 */
import { mixToMono } from './dsp.js';
import { createAnalysisJob } from './analyze.js';

/* =========================================================================
   1. 错误类型
   ========================================================================= */
export class TranscribeError extends Error{
  constructor(code,message,detail){
    super(message||code);
    this.name='TranscribeError';
    this.code=code;
    this.detail=detail||null;
  }
}
export function friendlyMessage(err){
  if(!err)return '未知错误';
  if(err.code==='unsupported-format')return err.message;
  if(err.code==='decode-failed')return err.message;
  if(err.code==='empty-file')return '文件是空的（0 字节），无法识别。';
  if(err.code==='no-webaudio')return '当前浏览器不支持 Web Audio，无法解码音频。请使用 Chrome / Edge / Firefox 新版。';
  if(err.code==='cancelled')return '已取消分析。';
  return err.message||String(err);
}
/* =========================================================================
   2. 文件格式白名单
   ========================================================================= */
export const AUDIO_EXT=['wav','wave','mp3','m4a','mp4','aac','flac','ogg','oga','opus','webm','weba'];
const EXT_LABEL={wav:'WAV',wave:'WAV',mp3:'MP3',m4a:'M4A/AAC',mp4:'M4A/MP4',aac:'AAC',flac:'FLAC',ogg:'OGG',oga:'OGG',opus:'Opus',webm:'WebM',weba:'WebM'};
export function extOf(name){
  const m=/\.([a-z0-9]+)$/i.exec(String(name||''));
  return m?m[1].toLowerCase():'';
}
export function formatLabel(ext){return EXT_LABEL[ext]||(ext?ext.toUpperCase():'未知格式')}

/* =========================================================================
   3. 文件头探测：拿到"原生采样率/声道/位深"
   decodeAudioData 会把音频重采样到 AudioContext 的采样率，所以 buffer.sampleRate
   反映的是解码上下文而不是源文件。为了如实告诉用户源音频信息，这里对常见容器
   自己读一下文件头（WAV / FLAC / MP3），读不到就返回 null（不猜、不编）。
   ========================================================================= */
export function probeAudioHeader(arrayBuffer){
  try{
    const b=new Uint8Array(arrayBuffer);
    const str=(o,n)=>{let s='';for(let i=0;i<n&&o+i<b.length;i++)s+=String.fromCharCode(b[o+i]);return s};
    const u32be=o=>((b[o]<<24)|(b[o+1]<<16)|(b[o+2]<<8)|b[o+3])>>>0;
    if(b.length<16)return null;
    /* ---- WAV / RIFF ---- */
    if(str(0,4)==='RIFF'&&str(8,4)==='WAVE'){
      let p=12,guard=0;
      while(p+8<=b.length&&guard++<64){
        const id=str(p,4);
        const size=(b[p+4]|(b[p+5]<<8)|(b[p+6]<<16)|(b[p+7]<<24))>>>0;
        if(id==='fmt '&&p+16<=b.length){
          const codec=b[p+8]|(b[p+9]<<8);
          return {
            format:'wav',
            codec:codec===1?'PCM':(codec===3?'IEEE Float':(codec===0xfffe?'WAV 扩展（PCM/AAC 等）':'codec#'+codec)),
            channels:b[p+10]|(b[p+11]<<8),
            sampleRate:(b[p+12]|(b[p+13]<<8)|(b[p+14]<<16)|(b[p+15]<<24))>>>0,
            bits:(p+22<b.length?(b[p+22]|(b[p+23]<<8)):0)||null
          };
        }
        p+=8+size+(size&1);
      }
      return {format:'wav'};
    }
    /* ---- FLAC：STREAMINFO 从第 8 字节开始 ---- */
    if(str(0,4)==='fLaC'){
      if(b.length>=26){
        const sr=(b[18]<<12)|(b[19]<<4)|(b[20]>>4);
        const ch=((b[20]>>1)&0x07)+1;
        const bits=(((b[20]&0x01)<<4)|(b[21]>>4))+1;
        return {format:'flac',codec:'FLAC',sampleRate:sr,channels:ch,bits};
      }
      return {format:'flac'};
    }
    /* ---- MP4/M4A：不要继续做 MP3 帧同步扫描（容器里恰好有 0xFFEx 字节会被误判） ---- */
    if(str(4,4)==='ftyp')return {format:'m4a',codec:'MP4/AAC 容器',sampleRate:null,channels:null};
    /* ---- MP3：跳过 ID3v2 后找第一个帧同步 ---- */
    let p=0;
    if(str(0,3)==='ID3'&&b.length>10){
      const sz=((b[6]&0x7f)<<21)|((b[7]&0x7f)<<14)|((b[8]&0x7f)<<7)|(b[9]&0x7f);
      p=10+sz;
    }
    for(let i=p;i<Math.min(b.length-4,p+8192);i++){
      if(b[i]===0xff&&(b[i+1]&0xe0)===0xe0){
        const ver=(b[i+1]>>3)&0x03;
        const layer=(b[i+1]>>1)&0x03;
        if(ver===1||layer===0)continue;
        const brIdx=(b[i+2]>>4)&0x0f, srIdx=(b[i+2]>>2)&0x03;
        if(brIdx===0||brIdx===15||srIdx===3)continue;
        const SR=ver===3?[44100,48000,32000]:ver===2?[22050,24000,16000]:[11025,12000,8000];
        const mode=(b[i+3]>>6)&0x03;
        return {format:'mp3',codec:'MPEG-1/2 Layer III',sampleRate:SR[srIdx],channels:mode===3?1:2,bits:null};
      }
    }
    return null;
  }catch(e){return null}
}

/* =========================================================================
   4. 解码
   ========================================================================= */
let _decodeCtx=null;
/** 用于解码与试听的独立 AudioContext（**不接入工程主输出图**，与原有播放彻底解耦） */
export function transcribeAudioContext(){
  if(_decodeCtx)return _decodeCtx;
  const AC=typeof window!=='undefined'&&(window.AudioContext||window.webkitAudioContext);
  if(!AC)throw new TranscribeError('no-webaudio','当前浏览器不支持 Web Audio，无法解码音频。');
  try{_decodeCtx=new AC({sampleRate:44100,latencyHint:'interactive'})}
  catch(e){_decodeCtx=new AC()}
  return _decodeCtx;
}
export function closeTranscribeAudioContext(){
  try{if(_decodeCtx&&_decodeCtx.state!=='closed')_decodeCtx.close()}catch(e){}
  _decodeCtx=null;
}
function decodeWith(ctx,arrayBuffer){
  return new Promise((resolve,reject)=>{
    let settled=false;
    const ok=b=>{if(!settled){settled=true;resolve(b)}};
    const bad=e=>{if(!settled){settled=true;reject(e)}};
    try{
      const p=ctx.decodeAudioData(arrayBuffer,ok,bad);
      if(p&&typeof p.then==='function')p.then(ok,bad);
    }catch(e){bad(e)}
  });
}
/** 文件 → {buffer, file, native}
    失败时抛 TranscribeError（code: unsupported-format / empty-file / decode-failed）。 */
export async function decodeAudioFile(file,onStage){
  const ext=extOf(file&&file.name);
  if(AUDIO_EXT.indexOf(ext)<0){
    throw new TranscribeError('unsupported-format',
      '不支持的音频格式'+(ext?('「.'+ext+'」'):'')+'。请使用 WAV / MP3 / FLAC / M4A(AAC) / OGG 之一。');
  }
  if(!file.size){
    throw new TranscribeError('empty-file','文件是空的（0 字节），无法识别。');
  }
  onStage&&onStage('read',0);
  const bytes=await file.arrayBuffer();
  onStage&&onStage('decode',0.15);
  const native=probeAudioHeader(bytes);
  const ctx=transcribeAudioContext();
  let buffer;
  try{
    /* 给解码加硬超时：损坏文件/异常编码下 decodeAudioData 的 Promise 有可能永远不 resolve，
       没有超时就会永远停在"正在解码…"（实测偶发）。 */
    let timer=0;
    const guard=new Promise((_,rej)=>{timer=setTimeout(()=>rej(new TranscribeError('decode-failed','解码超时（20 秒）。文件可能损坏或编码不受支持，请换 WAV/MP3 再试。')),20000)});
    try{ buffer=await Promise.race([decodeWith(ctx,bytes),guard]) }
    finally{ clearTimeout(timer) }
  }catch(e){
    const label=formatLabel(ext);
    throw new TranscribeError('decode-failed',
      '无法解码这个 '+label+' 文件：它可能已损坏，或是当前浏览器不支持的编码（例如某些 M4A/AAC 变体）。\n'+
      '可以先用音频工具转成 WAV 或 MP3 再试。',
      {ext,reason:(e&&e.message)||String(e)});
  }
  if(!buffer||!buffer.length){
    throw new TranscribeError('decode-failed','解码结果为空，无法识别。',{ext});
  }
  onStage&&onStage('decode',1);
  return {
    buffer,
    native,
    file:{name:file.name||'audio',size:file.size,type:file.type||'',ext,label:formatLabel(ext)}
  };
}

/* =========================================================================
   5. 分析编排：Worker 优先，失败自动退回主线程
   ========================================================================= */
let _worker=null,_workerBroken=false,_seq=0;
const _jobs=new Map();
function getWorker(){
  if(_workerBroken||typeof Worker!=='function')return null;
  if(_worker)return _worker;
  try{
    _worker=new Worker(new URL('./worker.js',import.meta.url),{type:'module'});
    _worker.onmessage=ev=>{
      const m=ev.data||{};
      const job=_jobs.get(m.id);
      if(!job)return;
      if(m.type==='progress'){job.onProgress&&job.onProgress(Math.max(0,Math.min(1,m.pct||0)));return}
      _jobs.delete(m.id);
      if(m.type==='done')job.resolve(m.result);
      else if(m.type==='cancelled')job.reject(new TranscribeError('cancelled','已取消分析。'));
      else job.reject(new Error(m.message||'分析失败'));
    };
    _worker.onerror=ev=>{
      _workerBroken=true;
      try{_worker.terminate()}catch(e){}
      _worker=null;
      for(const [id,job] of _jobs){_jobs.delete(id);job.reject(new Error('分析线程出错：'+((ev&&ev.message)||'未知原因')))}
    };
  }catch(e){
    _workerBroken=true;
    _worker=null;
    return null;
  }
  return _worker;
}
export function workerAvailable(){return !!getWorker()}
/** 主线程分块（降级路径）：每批 48 帧让出一次，界面仍可响应 */
async function runOnMainThread(mono,sampleRate,channels,opts,ctl){
  const job=createAnalysisJob({length:mono.length,sampleRate,numberOfChannels:1,getChannelData:()=>mono},
    Object.assign({},opts,{mono,channels}));
  let last=-1;
  for(;;){
    const r=job.step(64);
    if(r.done)break;
    if(ctl.cancelled)throw new TranscribeError('cancelled','已取消分析。');
    const p=job.progress();
    if(p-last>=0.01){last=p;ctl.onProgress&&ctl.onProgress(p)}
    await new Promise(res=>setTimeout(res,0));
  }
  return job.finish();
}
/** 启动一次分析，返回 {promise, cancel()}。
    opts 见 analyze.js 的 DEFAULTS：region / fMin / fMax / minNoteSec / confMin / silenceRatio。 */
export function startAnalysis(decoded,opts,hooks){
  const h=hooks||{};
  const ctl={cancelled:false,onProgress:h.onProgress};
  const buffer=decoded.buffer;
  const channels=buffer.numberOfChannels||1;
  const mono=mixToMono(buffer);
  const worker=getWorker();
  let promise;
  let jobId=0;
  if(worker){
    promise=new Promise((resolve,reject)=>{
      const id=jobId=++_seq;
      _jobs.set(id,{resolve,reject,onProgress:h.onProgress,ctl});
      try{
        worker.postMessage({type:'analyze',id,sampleRate:buffer.sampleRate,length:mono.length,
          channels,mono,opts:opts||{}},[mono.buffer]);
      }catch(e){
        _jobs.delete(id);
        reject(e);
      }
    }).catch(err=>{
      /* Worker 路径失败（实例化失败/被 CSP 拦/运行期崩溃）→ 退回主线程重算一遍。
         这里必须重算：mono 的 ArrayBuffer 已经转移给 Worker 了，主线程侧已 detach。 */
      if(err&&err.code==='cancelled')throw err;
      if(ctl.cancelled)throw new TranscribeError('cancelled','已取消分析。');
      try{console.warn('[transcribe] Worker 不可用，改用主线程分析：',err&&err.message)}catch(e){}
      return runOnMainThread(mixToMono(buffer),buffer.sampleRate,channels,opts,ctl);
    });
  }else{
    promise=runOnMainThread(mono,buffer.sampleRate,channels,opts,ctl);
  }
  return {
    promise,
    cancel(){
      ctl.cancelled=true;
      if(worker&&jobId){
        try{worker.postMessage({type:'cancel',id:jobId})}catch(e){}
      }
    }
  };
}