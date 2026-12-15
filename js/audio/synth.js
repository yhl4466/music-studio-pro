/* [synth.js] source: Pro.html 1197-1323, 1424-1437（合成器音色 / 敲击类 / 试听） */
import { clamp } from '../core/util.js';
import { ENGINE_DEF, freqOf } from '../core/theory.js';
import { actx, A, proj } from '../core/state.js';
import { getTrackBus, noiseBuf, ensureAudio, setGate } from './master.js';

/* ---------- 合成器音色 ---------- */
export const VOICE_LIMIT=48; // 最大复音数（实时播放；超出时优先抢“其它轨的最弱音源”，绝不抢当前正在成组的和弦）
/* 长曲（识别导入的多轨工程）音符密、延音长，48 声部会频繁抢音，
   听感就是“播放不全”。长工程放宽到 64；短工程仍保持 48，避免低端机音频线程过载。
   schema v2 没有 steps：按曲长（≥120 秒）或音符总数（≥1024）判断长工程。 */
export function isLongProject(p){
  const pr = p || proj || {};
  if ((+pr.duration || 0) >= 120) return true;
  let count = 0;
  for (const t of (pr.tracks || [])) count += (t && Array.isArray(t.notes) ? t.notes.length : 0);
  return count >= 1024;
}
export function voiceLimit(p){ return isLongProject(p || proj) ? 64 : VOICE_LIMIT }
/* 为即将同时发声的一组音（如 4 音柱式/垫音）预留声部：
   先清理已结束音源，再优先抢其它轨最弱的音源腾出整组空间，
   避免出现“半截和弦”——同一个和弦里后触发的音把先触发的音抢掉。 */
export function reserveVoices(ctx,n,group){
  if(!ctx||!ctx._act||typeof ctx.startRendering==='function')return; // 离线渲染不限流
  const need=Math.max(0,n|0);
  if(!need)return;
  const now=ctx.currentTime||0;
  ctx._act=ctx._act.filter(v=>v.until>now+.02);
  let guard=0;
  const limit=voiceLimit();
  while(ctx._act.length+need>limit&&ctx._act.length&&guard++<limit*4){
    let idx=-1;
    for(let i=0;i<ctx._act.length;i++){ // 优先：其它轨的最弱/最老
      const v=ctx._act[i];
      if(group!=null&&v.group===group)continue;
      if(idx<0||v.vel<ctx._act[idx].vel-1e-6||(Math.abs(v.vel-ctx._act[idx].vel)<1e-6&&v.until<ctx._act[idx].until))idx=i;
    }
    if(idx<0){ // 只剩本轨旧音源：按最弱/最老抢占（轨内声部回收）
      let best=0;
      for(let i=1;i<ctx._act.length;i++){
        const v=ctx._act[i],b=ctx._act[best];
        if(v.vel<b.vel-1e-6||(Math.abs(v.vel-b.vel)<1e-6&&v.until<b.until))best=i;
      }
      idx=best;
    }
    try{ctx._act[idx].kill()}catch(e){}
    ctx._act.splice(idx,1);
  }
}
export const PARTIALS={default:[1],bell:[1,2.01,2.99,4.03,5.51],organ:[1,2,4.01]};
export const ORG_GAIN=[.8,.42,.16];
export function synthVoice(ctx,dest,time,o){
  // o:{freq,vel,durSec,engine,osc,cut,res,env:{a,d,s,r},detune,nOsc,pan,rev,dly,vol}
  const num=(x,f)=>{const n=Number(x);return isFinite(n)?n:f};
  const V=clamp(num(o.vel,.8),.04,1);
  const g=ctx.createGain(); g.gain.value=1;
  const filt=ctx.createBiquadFilter(); filt.type='lowpass';
  const cut=clamp(num(o.cut,1200),60,14000);
  const tNow=num(time,0);
  const ta=num(o.env&&o.env.a,.01), td=num(o.env&&o.env.d,.1), ts=num(o.env&&o.env.s,.7), tr=num(o.env&&o.env.r,.2);
  const tEnd=Math.max(ta+.04,.1);
  const f1=Math.min(18000,cut*(1+1.2*V));
  const f2=Math.max(55,cut*(.35+.65*V));
  /* 下面两行 setValueAtTime/exponentialRampToValueAtTime 已对非有限值做替换兜底
     （isFinite(f1)?f1:400 等），所以这里不再额外 console.error。
     原来这里有一句 `console.error('AUTOTEST-NANFILT '+JSON.stringify({...}))`，
     是自测脚手架留下的残留：每次合成声部都要 JSON.stringify 一遍参数，
     在密集工程里会持续刷控制台，而它并没有带来任何兜底能力（兜底在下一行）。 */
  filt.frequency.setValueAtTime(isFinite(f1)?f1:400,tNow);
  filt.frequency.exponentialRampToValueAtTime(isFinite(f2)?f2:300,tNow+tEnd);
  filt.Q.value=clamp(num(o.res,2),0,20);
  const panN=(typeof ctx.createStereoPanner==='function')?ctx.createStereoPanner():null;
  if(panN){panN.pan.value=clamp(num(o.pan,0),-1,1)}
  const dry=ctx.createGain();
  const bus=getTrackBus(ctx,o.bus,o.vol);
  dry.gain.value=bus?1:num(o.vol,1);
  g.connect(filt);filt.connect(dry);
  // 每轨共享总线：音量推子可实时作用于正在发声的音符
  if(panN){dry.connect(panN); if(bus){panN.connect(bus)}else{panN.connect(dest)} }
  else if(bus){dry.connect(bus)}
  else {dry.connect(dest)}
  const G=ctx._g;
  if(G&&dest===G.master){
    if(o.rev>0.003){const sg=ctx.createGain();sg.gain.value=o.rev*.9;dry.connect(sg);sg.connect(G.revBus)}
    if(o.dly>0.003){const sg=ctx.createGain();sg.gain.value=o.dly*.9;dry.connect(sg);sg.connect(G.dl)}
  }
  const Aenv=ta,Denv=td,Senv=clamp(ts,0,1),Renv=tr;
  const manual=(o.releaseOn==='manual');
  const durSec=manual?20:Math.max(.06,num(o.durSec,.12));
  const end=tNow+durSec;
  const relStart=end, relEnd=relStart+Renv+.06;
  const peak=V*num(o.power,1);
  const holdVal=peak*Senv;
  const gp=g.gain;
  gp.setValueAtTime(0,tNow);
  gp.linearRampToValueAtTime(peak,tNow+Aenv);
  gp.setTargetAtTime(holdVal,tNow+Aenv,Math.max(.008,Denv*.35));
  // 释放阶段：从 0 起步不能用 exponentialRamp（WebAudio 会抛 RangeError），需走线性
  gp.setValueAtTime(holdVal,relStart);
  if(holdVal>0.0006)gp.exponentialRampToValueAtTime(.0004,relEnd);
  else gp.linearRampToValueAtTime(0.0001,relEnd);

  const f0=num(o.freq,440);
  const srcs=[];
  const freqs=[f0];
  const nd=clamp(num(o.detune,0),0,60);
  if(nd>0&&(num(o.nOsc,1)>1)){
    const r=Math.pow(2,nd/1200);
    if(num(o.nOsc,2)>=3){freqs.push(f0*r,f0/r)}
    else freqs.push(f0*(1+r)/2*(1+0.0009), f0*(1+r)/2*(1-0.0009));
  }
  const parts=PARTIALS[o.engine]||PARTIALS.default;
  const hasSub=(o.engine==='bass'||o.engine==='organ');
  freqs.forEach(f=>{
    parts.forEach((m,pi)=>{
      const osc=ctx.createOscillator();
      osc.type=o.osc||'sawtooth';
      const maxF=(ctx.sampleRate||44100)/2*.9;
      const fm=f*m;
      /* 兜底就在下一行（isFinite(fm)?Math.min(fm,maxF):440），所以不再额外打日志。
         原来这里有一句 `console.error('AUTOTEST-NANFREQ '+JSON.stringify(...))`，
         位于**每个振荡器的循环内**，属自测脚手架残留 —— 密集工程会持续刷控制台，
         且没有带来任何兜底能力。见文件上方 NANFILT 处的同类说明。 */
      osc.frequency.value=isFinite(fm)?Math.min(fm,maxF):440;
      const og=ctx.createGain();
      if(o.engine==='organ'){og.gain.value=ORG_GAIN[pi]||.1}
      else og.gain.value=o.engine==='bell'?Math.pow(.7,pi):(pi===0?1:.5);
      // bell 音色用正弦叠加非谐波泛音
      osc.type=(o.engine==='bell'||o.engine==='organ')?'sine':(o.osc||'sawtooth');
      osc.connect(og);og.connect(g);
      srcs.push(osc);
      osc.start(tNow);
      osc.stop(manual?tNow+22:relEnd+.1);
    });
  });
  if(hasSub&&o.engine!=='organ'){
    const so=ctx.createOscillator();so.type='sine';so.frequency.value=isFinite(f0/2)?f0/2:220;
    const sg2=ctx.createGain();sg2.gain.value=(o.engine==='bass'?.55:.2);
    so.connect(sg2);sg2.connect(g);
    srcs.push(so);
    so.start(tNow);so.stop(manual?tNow+22:relEnd+.1);
  }
  /* 节点释放：振荡器 stop 后若不 disconnect，整条链路（增益/滤波/声像/干声）
     会一直挂在轨道总线上。播得越久挂的节点越多，音频线程与主线程都会越来越重
     （长会话卡顿、内存上涨的来源之一）。释放 = 断开"最后一级"，上游子图随之可回收。 */
  const release=()=>{
    try{g.disconnect()}catch(e){}
    try{filt.disconnect()}catch(e){}
    try{dry.disconnect()}catch(e){}
    try{panN&&panN.disconnect()}catch(e){}
  };
  const kill=()=>{
    try{
      const now=ctx.currentTime||0;
      gp.cancelScheduledValues(now);
      gp.setValueAtTime(Math.max(gp.value,0.0001),now);
      gp.linearRampToValueAtTime(0.0001,now+.08);
    }catch(e){}
    srcs.forEach(osc=>{try{osc.stop((ctx.currentTime||0)+.09)}catch(e){}});
    setTimeout(release,220);
  };
  if(!manual&&srcs.length){
    let left=srcs.length;
    srcs.forEach(src=>{
      try{ src.addEventListener('ended',()=>{ if(--left<=0)release() }) }catch(e){}
    });
  }
  if(!manual&&ctx._act&&typeof ctx.startRendering!=='function'){
    // 复音限制（仅实时播放）：整步/整组预留由 engine.fireStep 负责，这里只做单声部兜底。
    // grp = 同一次“同时发声组”的标识（同一 step 的所有旋律轨共享），保证组内互不抢占。
    // 离线(OfflineAudioContext)调度阶段 currentTime 固定为 0，
    // 若同样限流会把后续旋律全抢光——导出时禁用。
    const grp=(o.grp!=null)?o.grp:(o.bus==null?null:o.bus);
    reserveVoices(ctx,1,grp);
    ctx._act.push({vel:V,until:relEnd+.1,kill,group:grp,bus:o.bus==null?null:o.bus});
  }
  return manual?{kill}:null;
}
/* 敲击类：无固定音高时用 click */
export function clickVoice(ctx,dest,time,o){
  // 简易打击辅助（rim）
  const dur=o.durSec||.05;
  const src=ctx.createBufferSource();src.buffer=noiseBuf(ctx);
  const hp=ctx.createBiquadFilter();hp.type='bandpass';hp.frequency.value=o.freq||1800;hp.Q.value=1.4;
  const g=ctx.createGain();
  g.gain.setValueAtTime(clamp(o.vel,.04,1)*(o.vol||1),time);
  g.gain.exponentialRampToValueAtTime(.0001,time+dur);
  src.connect(hp);hp.connect(g);g.connect(dest);
  src.onended=()=>{ try{src.disconnect()}catch(e){} try{hp.disconnect()}catch(e){} try{g.disconnect()}catch(e){} };
  src.start(time);src.stop(time+dur+.05);
}
/* 实时播放单音试听 */
export function auditionTrack(track,midi,vel){
  if(!ensureAudio())return;
  setGate(true,true);
  midi=clamp(midi,12,127);
  const eng=track&&track.kind==='mel'&&track.engine?track.engine:'pluck';
  const def=ENGINE_DEF[eng];
  synthVoice(actx,A.master,actx.currentTime+0.02,{
    freq:freqOf(midi),vel:vel||.9,durSec:.32,
    engine:eng,osc:(track&&track.osc)||def.osc,cut:(track&&track.cut)||def.cut,res:(track&&track.res)||def.res,
    env:(track&&track.env)||def.env,detune:(track&&track.detune)||def.detune,nOsc:(track&&track.nOsc)||def.nOsc,
    pan:track?track.pan:0,rev:track?(track.reverb||0):.12,dly:track?(track.delay||0):0,vol:1
  });
}
