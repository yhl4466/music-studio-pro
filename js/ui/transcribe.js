/* [ui/transcribe.js] 音频识别 · 转乐谱 面板
   =========================================================================
   流程（与需求里的"先校正再导入"一致）：
     导入音频 → 波形/试听 → 设参数 → 识别（Worker）→ 结果钢琴卷帘编辑
     → 选导入方式 → 作为**新音轨**进入现有工程
   设计约束（都是刻意的）：
   1) 识别期间**不碰 proj**：所有结果先落在本地 S.notes 里，用户点"导入"才写工程；
   2) 面板内的编辑是独立的轻量钢琴卷帘（canvas），不复用 ui/timeline.js 的网格
      —— 那条时间线是"工程状态 → DOM 两万格"的强耦合组件，把它搬进弹窗会带来
      两套状态同步的隐患（需求明确要求"不破坏现有编辑"）。导入后所有编辑都在
      原钢琴卷帘里继续，那里才是唯一权威的数据与交互；
   3) 试听/解码用独立的 AudioContext，绕开工程主输出图：面板出问题不会影响播放；
   4) 全部 UI 异常都收口到 setStatus/toast，绝不抛到 window.onerror。
   ========================================================================= */
import { proj, SPB } from '../core/state.js';
import { noteNameOf, ENGINE_DEF } from '../core/theory.js';
import { clamp, toast, icon } from '../core/util.js';
import { stopPlay } from '../audio/engine.js';
import { synthVoice } from '../audio/synth.js';
import { decodeAudioFile, startAnalysis, transcribeAudioContext, friendlyMessage, workerAvailable } from '../audio/transcribe/index.js';
import { peakEnvelope } from '../audio/transcribe/dsp.js';
import { importTranscribedNotes, previewImport, stepSeconds } from '../io/noteconvert.js';

const RANGE_PRESETS=[
  {id:'vocal', name:'人声 / 笛子 (C3–C6)', fMin:130, fMax:1100},
  {id:'piano', name:'钢琴 / 吉他 (A1–C7)', fMin:55, fMax:2100},
  {id:'bass',  name:'贝斯 / 低音 (E1–C4)', fMin:41, fMax:262},
  {id:'wide',  name:'全音域 (A1–B6)', fMin:55, fMax:1976}
];
const ROLE_OPTS=[['lead','主旋律 Lead'],['custom','自定义 Custom'],['arp','琶音 Arp'],['pad','和弦垫 Pad'],['bass','贝斯 Bass']];
const GRID_OPTS=[[1,'1/16'],[2,'1/8'],[4,'1/4'],[8,'1/2']];
const NOTECOL=['#ff7ac8','#22ffd6','#7c6cff','#3aa0ff','#ffc46b','#9fe870','#ff6b81','#5ee0ff'];

let S=null;   // 当前打开的面板状态；null = 未打开

/* =========================================================================
   对外入口
   ========================================================================= */
export function openAudioTranscribe(){
  if(S)return;
  try{ stopPlay() }catch(e){}          // 先停工程走带：两路音频同时响没有意义
  S={
    root:null,els:{},
    decoded:null,envelope:null,
    notes:[],nid:1,undo:[],
    bpm:proj.bpm||120,beats:[],tempo:null,stats:null,
    sel:null,waveDrag:null,playPos:0,
    view:{a:0,b:0},
    roll:{a:0,b:0,lo:48,hi:72},
    audio:null,audioTimer:0,
    job:null,
    notePlay:null,
    drag:null,
    settings:{range:'piano',sens:0.55,minNote:75,scope:'all',grid:1,snap:true,role:'lead',applyBpm:true,quantize:true}
  };
  buildDom();
  wire();
  window.addEventListener('resize',onResize);
  document.addEventListener('keydown',onKeyDown,true);
  updateAll();
}

function closePanel(){
  if(!S)return;
  const s=S;
  try{if(s.job)s.job.cancel()}catch(e){}
  try{stopAudio()}catch(e){}
  try{stopNotePlay()}catch(e){}
  window.removeEventListener('resize',onResize);
  document.removeEventListener('keydown',onKeyDown,true);
  const scrim=s.root.querySelector('.atp-scrim');
  let animated=false;
  try{animated=!!(scrim&&getComputedStyle(scrim).animationName&&getComputedStyle(scrim).animationName!=='none')}catch(e){}
  if(!animated){s.root.remove();S=null;return}
  scrim.classList.add('closing');
  scrim.addEventListener('animationend',()=>{s.root.remove();if(S===s)S=null},{once:true});
  setTimeout(()=>{try{s.root.remove()}catch(e){}if(S===s)S=null},700);
}

/* =========================================================================
   DOM
   ========================================================================= */
function buildDom(){
  const rangeOpts=RANGE_PRESETS.map(r=>'<option value="'+r.id+'">'+r.name+'</option>').join('');
  const roleOpts=ROLE_OPTS.map(r=>'<option value="'+r[0]+'">'+r[1]+'</option>').join('');
  const gridOpts=GRID_OPTS.map(g=>'<option value="'+g[0]+'">'+g[1]+'</option>').join('');
  const html=
  '<div class="atp-scrim">'+
    '<div class="atp-card" role="dialog" aria-modal="true" aria-label="音频识别 · 转乐谱">'+
      '<div class="atp-head">'+
        '<div><div class="atp-title">'+icon('wave')+' 音频识别 · 转乐谱</div>'+
        '<div class="atp-sub">导入一段音频 → 识别旋律与节奏 → 人工校正 → 作为新音轨进入工程（本地解码，不上传）</div></div>'+
        '<button class="atp-x" id="atpX" title="关闭 (Esc)" aria-label="关闭">'+icon('close')+'</button>'+
      '</div>'+
      '<div class="atp-body">'+
        '<div class="atp-drop" id="atpDrop" tabindex="0" role="button" aria-label="选择音频文件">'+
          '<input type="file" id="atpFile" accept=".wav,.wave,.mp3,.m4a,.mp4,.aac,.flac,.ogg,.oga,.opus,.webm">'+
          '<div class="atp-dropIcon">'+icon('tape')+'</div>'+
          '<div class="atp-dropT">选择音频文件 / 把文件拖到这里</div>'+
          '<div class="atp-dropS">WAV · MP3 · FLAC · M4A(AAC) · OGG · 全部在本机解码</div>'+
        '</div>'+
        '<div class="atp-info" id="atpInfo">还没有选择文件。支持单旋律清晰的音频（人声、钢琴单音、笛子、吉他等）。</div>'+
        '<div class="atp-sec" id="atpWaveSec" hidden>'+
          '<div class="atp-secHead"><span>'+icon('wave')+' 波形与试听</span><span class="atp-dim">在波形上拖动 = 框选片段（可只分析选区）· 点一下 = 定位播放头</span></div>'+
          '<canvas class="atp-waveCanvas" id="atpWave"></canvas>'+
          '<div class="atp-bar">'+
            '<button class="btn sm" id="atpPlay">'+icon('play')+' 试听</button>'+
            '<span class="atp-mono" id="atpTime">0:00.0 / 0:00.0</span>'+
            '<span class="atp-sep"></span>'+
            '<button class="btn sm" id="atpZoomOut" title="缩小时间轴">−</button>'+
            '<button class="btn sm" id="atpZoomIn" title="放大时间轴">＋</button>'+
            '<button class="btn sm" id="atpZoomFit">全曲</button>'+
            '<span class="atp-sep"></span>'+
            '<span class="atp-dim" id="atpSelInfo">未选择片段</span>'+
            '<button class="btn sm" id="atpSelClear" disabled>清除选区</button>'+
          '</div>'+
        '</div>'+
        '<div class="atp-sec" id="atpParamSec" hidden>'+
          '<div class="atp-secHead"><span>'+icon('target')+' 识别参数</span><span class="atp-dim" id="atpEngineHint"></span></div>'+
          '<div class="atp-params">'+
            '<label>音域 <select id="atpRange">'+rangeOpts+'</select></label>'+
            '<label>灵敏度 <input type="range" id="atpSens" min="30" max="90" step="1" value="55"><span class="v" id="atpSensV">0.55</span></label>'+
            '<label>最短音符 <input type="number" id="atpMinNote" min="30" max="400" step="5" value="75"> ms</label>'+
            '<label>分析范围 <select id="atpScope"><option value="all">整段音频</option><option value="sel">仅选中片段</option></select></label>'+
          '</div>'+
          '<div class="atp-bar">'+
            '<button class="btn acc" id="atpRun">'+icon('sparkle')+' 开始识别</button>'+
            '<button class="btn sm" id="atpStop" disabled>停止</button>'+
            '<div class="atp-prog"><div class="atp-progFill" id="atpProg"></div></div>'+
            '<span class="atp-dim" id="atpProgT">尚未分析</span>'+
          '</div>'+
        '</div>'+
        '<div class="atp-sec" id="atpResSec" hidden>'+
          '<div class="atp-secHead"><span>'+icon('note')+' 识别结果</span><span class="atp-dim" id="atpStat"></span></div>'+
          '<div class="atp-rollBar">'+
            '<label>BPM <input type="number" id="atpBpm" min="40" max="220" step="0.1"></label>'+
            '<label>网格 <select id="atpGrid">'+gridOpts+'</select></label>'+
            '<label class="atp-check"><input type="checkbox" id="atpSnap" checked> 吸附网格</label>'+
            '<span class="atp-sep"></span>'+
            '<button class="btn sm" id="atpQuant">量化全部</button>'+
            '<button class="btn sm" id="atpDelShort" title="删除时值短于网格一半的音符（多为毛刺）">删除短音</button>'+
            '<button class="btn sm" id="atpTransDown" title="整体降八度">−12</button>'+
            '<button class="btn sm" id="atpTransUp" title="整体升八度">+12</button>'+
            '<button class="btn sm" id="atpUndo" disabled>撤销</button>'+
            '<span class="atp-sep"></span>'+
            '<button class="btn sm" id="atpPlayNotes">'+icon('play')+' 试听音符</button>'+
            '<button class="btn sm" id="atpNoteDel" title="删除选中音符 (Delete)">'+icon('trash')+' 删除</button>'+
          '</div>'+
          '<canvas class="atp-rollCanvas" id="atpRoll"></canvas>'+
          '<div class="atp-rollHint">拖动音符 = 改音高/起点 · 拖右边缘 = 改时值 · 双击空白 = 添加音符 · 滚轮 = 平移（Ctrl+滚轮 = 缩放）· Delete = 删除选中</div>'+
        '</div>'+
        '<div class="atp-sec" id="atpImpSec" hidden>'+
          '<div class="atp-secHead"><span>'+icon('folder')+' 导入到工程</span><span class="atp-dim" id="atpImpInfo"></span></div>'+
          '<div class="atp-params">'+
            '<label>音色角色 <select id="atpRole">'+roleOpts+'</select></label>'+
            '<label>时间处理 <select id="atpTimeMode"><option value="grid">量化到网格（可在钢琴卷帘里按格编辑）</option><option value="raw">保留原始时间（精确时值，不吸附）</option></select></label>'+
            '<label class="atp-check"><input type="checkbox" id="atpApplyBpm" checked> 把识别 BPM 应用到工程</label>'+
          '</div>'+
        '</div>'+
      '</div>'+
      '<div class="atp-foot">'+
        '<span class="atp-status" id="atpStatus">就绪</span>'+
        '<div class="atp-footBtns">'+
          '<button class="btn" id="atpClose">关闭</button>'+
          '<button class="btn acc" id="atpImport" disabled>'+icon('check')+' 导入为新音轨</button>'+
        '</div>'+
      '</div>'+
    '</div>'+
  '</div>';
  const root=document.createElement('div');
  root.innerHTML=html;
  document.body.appendChild(root);
  S.root=root;
  const ids=['atpX','atpDrop','atpFile','atpInfo','atpWaveSec','atpWave','atpPlay','atpTime','atpZoomOut','atpZoomIn','atpZoomFit','atpSelInfo','atpSelClear','atpParamSec','atpRange','atpSens','atpSensV','atpMinNote','atpScope','atpRun','atpStop','atpProg','atpProgT','atpEngineHint','atpResSec','atpStat','atpBpm','atpGrid','atpSnap','atpQuant','atpDelShort','atpTransDown','atpTransUp','atpUndo','atpPlayNotes','atpNoteDel','atpRoll','atpImpSec','atpRole','atpTimeMode','atpApplyBpm','atpImpInfo','atpStatus','atpClose','atpImport'];
  for(const id of ids)S.els[id]=root.querySelector('#'+id);
  S.pal=readPalette();
}

function readPalette(){
  const cs=getComputedStyle(document.documentElement);
  const v=(n,f)=>{const x=cs.getPropertyValue(n).trim();return x||f};
  return {
    well:v('--well','rgba(0,0,0,.3)'),line:v('--line','#23272d'),line2:v('--line2','#33373d'),
    txt:v('--txt','#eceef1'),dim:v('--dim','#80868f'),mut:v('--mut','#9ba1ab'),
    acc:v('--acc','#18d1ff'),acc3:v('--acc3','#77def9'),good:v('--good','#35c98f'),
    bad:v('--bad','#e5484d'),card2:v('--card2','#191d22'),piano:v('--piano','#0c0d10')
  };
}

/* =========================================================================
   事件绑定
   ========================================================================= */
function wire(){
  const E=S.els;
  E.atpX.onclick=closePanel;
  E.atpClose.onclick=closePanel;
  E.atpDrop.onclick=()=>E.atpFile.click();
  E.atpDrop.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();E.atpFile.click()}};
  E.atpFile.onchange=e=>{const f=e.target.files&&e.target.files[0];if(f)loadFile(f);e.target.value=''};
  /* 拖放 */
  ['dragenter','dragover'].forEach(t=>E.atpDrop.addEventListener(t,e=>{e.preventDefault();E.atpDrop.classList.add('over')}));
  ['dragleave','drop'].forEach(t=>E.atpDrop.addEventListener(t,e=>{e.preventDefault();E.atpDrop.classList.remove('over')}));
  E.atpDrop.addEventListener('drop',e=>{const f=e.dataTransfer&&e.dataTransfer.files&&e.dataTransfer.files[0];if(f)loadFile(f)});
  /* 走带 */
  E.atpPlay.onclick=()=>{ if(S.audio)stopAudio(); else startAudio() };
  E.atpZoomIn.onclick=()=>{ zoomWave(1.6); drawWave() };
  E.atpZoomOut.onclick=()=>{ zoomWave(1/1.6); drawWave() };
  E.atpZoomFit.onclick=()=>{ if(S.decoded){S.view={a:0,b:S.decoded.buffer.duration};drawWave()} };
  E.atpSelClear.onclick=()=>{ S.sel=null;updateSelUI();drawWave() };
  /* 参数 */
  E.atpSens.oninput=()=>{ S.settings.sens=clamp(+E.atpSens.value/100,0.3,0.9); E.atpSensV.textContent=S.settings.sens.toFixed(2) };
  E.atpRange.onchange=()=>{ S.settings.range=E.atpRange.value };
  E.atpMinNote.onchange=()=>{ S.settings.minNote=clamp(+E.atpMinNote.value||75,30,400) };
  E.atpScope.onchange=()=>{ S.settings.scope=E.atpScope.value; updateSelUI() };
  E.atpRun.onclick=()=>runAnalysis();
  E.atpStop.onclick=()=>{ if(S.job){try{S.job.cancel()}catch(e){}; setStatus('正在停止…')} };
  /* 结果编辑 */
  E.atpBpm.onchange=()=>{ S.bpm=clamp(+E.atpBpm.value||S.bpm,40,220); E.atpBpm.value=S.bpm; drawRoll(); updateResultUI() };
  E.atpGrid.onchange=()=>{ S.settings.grid=+E.atpGrid.value||1; drawRoll(); updateResultUI() };
  E.atpSnap.onchange=()=>{ S.settings.snap=!!E.atpSnap.checked };
  E.atpQuant.onclick=()=>quantizeAll();
  E.atpDelShort.onclick=()=>deleteShort();
  E.atpTransDown.onclick=()=>transpose(-12);
  E.atpTransUp.onclick=()=>transpose(12);
  E.atpUndo.onclick=undoNotes;
  E.atpPlayNotes.onclick=()=>{ if(S.notePlay)stopNotePlay(); else playNotes() };
  E.atpNoteDel.onclick=()=>deleteSelected();
  E.atpTimeMode.onchange=()=>{ S.settings.quantize=E.atpTimeMode.value==='grid'; updateResultUI() };
  E.atpApplyBpm.onchange=()=>{ S.settings.applyBpm=!!E.atpApplyBpm.checked; updateResultUI() };
  E.atpRole.onchange=()=>{ S.settings.role=E.atpRole.value };
  E.atpImport.onclick=()=>doImport();
  bindWave();
  bindRoll();
}

function onKeyDown(e){
  if(!S)return;
  if(e.key==='Escape'){e.preventDefault();closePanel();return}
  const tag=(e.target&&e.target.tagName||'').toLowerCase();
  if(tag==='input'||tag==='select'||tag==='textarea')return;
  if(e.key==='Delete'||e.key==='Backspace'){e.preventDefault();deleteSelected()}
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();undoNotes()}
}
function onResize(){ if(!S)return; drawWave(); drawRoll() }

/* =========================================================================
   文件载入 / 信息
   ========================================================================= */
function setStatus(msg,kind){
  if(!S)return;
  const el=S.els.atpStatus;
  el.className='atp-status'+(kind?(' '+kind):'');
  el.textContent=msg||'';
  el.title=msg||'';
}
function setInfo(html,isErr){
  const el=S.els.atpInfo;
  el.className='atp-info'+(isErr?' err':'');
  el.innerHTML=html;
}
async function loadFile(file){
  if(!S)return;
  setStatus('正在解码 '+file.name+' …');
  setInfo('正在解码…');
  try{
    const dec=await decodeAudioFile(file);
    S.decoded=dec;
    S.notes=[];S.undo=[];S.sel=null;S.playPos=0;
    S.view={a:0,b:dec.buffer.duration};
    S.envelope=peakEnvelope(dec.buffer.getChannelData(0),8192);
    const b=dec.buffer, native=dec.native||{};
    const parts=[
      '<b>'+esc(file.name)+'</b>',
      '时长 '+fmtTime(b.duration),
      '解码采样率 '+(b.sampleRate/1000).toFixed(2)+' kHz',
      '声道 '+b.numberOfChannels
    ];
    if(native.sampleRate&&native.sampleRate!==b.sampleRate)parts.push('源采样率 '+(native.sampleRate/1000)+' kHz');
    if(native.bits)parts.push(native.bits+' bit');
    if(native.codec)parts.push(esc(native.codec));
    setInfo(parts.join(' · '));
    S.els.atpWaveSec.hidden=false;
    S.els.atpParamSec.hidden=false;
    S.els.atpResSec.hidden=true;
    S.els.atpImpSec.hidden=true;
    S.els.atpImport.disabled=true;
    S.els.atpEngineHint.textContent=workerAvailable()?'分析在后台线程运行，不阻塞编辑':'（浏览器的 Worker 不可用，分析会占用主线程）';
    updateSelUI();
    drawWave();
    setStatus('已载入音频，点「开始识别」');
  }catch(e){
    S.decoded=null;
    setInfo(esc(friendlyMessage(e)),true);
    setStatus('载入失败','err');
    S.els.atpWaveSec.hidden=true;
    S.els.atpParamSec.hidden=true;
    toast('音频载入失败：'+(e.code==='unsupported-format'?'不支持的格式':'无法解码'),'err');
  }
}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function fmtTime(sec){
  sec=Math.max(0,sec||0);
  const m=Math.floor(sec/60),s=sec-m*60;
  return m+':'+(s<10?'0':'')+s.toFixed(1);
}

/* =========================================================================
   波形绘制 + 选区 + 试听
   ========================================================================= */
function fitCanvas(cv){
  const dpr=Math.min(2,window.devicePixelRatio||1);
  const w=Math.max(1,cv.clientWidth||0),h=Math.max(1,cv.clientHeight||0);
  if(cv.width!==Math.round(w*dpr)||cv.height!==Math.round(h*dpr)){
    cv.width=Math.round(w*dpr);cv.height=Math.round(h*dpr);
  }
  const ctx=cv.getContext('2d');
  ctx.setTransform(dpr,0,0,dpr,0,0);
  return {ctx,w,h};
}
function tAtX(x,w){const v=S.view;return v.a+(x/w)*(v.b-v.a)}
function xAtT(t,w){const v=S.view;return (t-v.a)/Math.max(1e-6,v.b-v.a)*w}

function drawWave(){
  if(!S||S.els.atpWaveSec.hidden)return;
  const cv=S.els.atpWave;
  if(!cv||cv.clientWidth<20)return;
  const {ctx,w,h}=fitCanvas(cv);
  const P=S.pal,dur=S.decoded?S.decoded.buffer.duration:0;
  ctx.clearRect(0,0,w,h);
  ctx.fillStyle=P.well;ctx.fillRect(0,0,w,h);
  if(!S.decoded||!S.envelope)return;
  /* 选区 */
  if(S.sel){
    const x0=clamp(xAtT(S.sel.start,w),0,w),x1=clamp(xAtT(S.sel.end,w),0,w);
    ctx.fillStyle='rgba(24,209,255,.14)';
    ctx.fillRect(x0,0,Math.max(1,x1-x0),h);
  }
  /* 波形：每像素列取包络 min/max */
  /* 注意用 env.buckets（包络桶数），不是 env.length（原始采样数）——
     两者混用会让 t>0.2s 的部分全部越过包络数组、画成一条直线（实测踩过）。 */
  const env=S.envelope,buckets=env.buckets,per=buckets?S.decoded.buffer.length/buckets:1;
  const sr=S.decoded.buffer.sampleRate;
  ctx.strokeStyle=P.acc3;ctx.globalAlpha=.85;ctx.lineWidth=1;
  ctx.beginPath();
  for(let x=0;x<w;x++){
    const t0=tAtX(x,w),t1=tAtX(x+1,w);
    let i0=Math.floor(t0*sr/per),i1=Math.ceil(t1*sr/per);
    if(i1<=i0)i1=i0+1;
    i0=clamp(i0,0,buckets-1);i1=clamp(i1,1,buckets);
    let lo=1,hi=-1;
    for(let i=i0;i<i1;i++){if(env.min[i]<lo)lo=env.min[i];if(env.max[i]>hi)hi=env.max[i]}
    if(hi<lo){lo=0;hi=0}
    const yA=h/2-lo*h/2*0.94,yB=h/2-hi*h/2*0.94;
    ctx.moveTo(x+.5,yA);ctx.lineTo(x+.5,yB);
  }
  ctx.stroke();ctx.globalAlpha=1;
  /* 中线 */
  ctx.strokeStyle=P.line2;ctx.beginPath();ctx.moveTo(0,h/2+.5);ctx.lineTo(w,h/2+.5);ctx.stroke();
  /* 拍线/小节线 */
  drawBeatLines(ctx,w,h,P);
  /* 播放头 */
  if(S.audio||S.playPos>0){
    const x=xAtT(S.playPos,w);
    if(x>=0&&x<=w){
      ctx.strokeStyle=P.good;ctx.lineWidth=1.5;ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke();
      ctx.fillStyle=P.good;ctx.beginPath();ctx.moveTo(x-4,0);ctx.lineTo(x+4,0);ctx.lineTo(x,6);ctx.closePath();ctx.fill();
    }
  }
  ctx.strokeStyle=P.line;ctx.lineWidth=1;ctx.strokeRect(.5,.5,w-1,h-1);
}
function drawBeatLines(ctx,w,h,P){
  if(!S.beats||!S.beats.length)return;
  const barsPerBeat=4;
  for(let i=0;i<S.beats.length;i++){
    const t=S.beats[i];
    if(t<S.view.a||t>S.view.b)continue;
    const x=xAtT(t,w);
    const isBar=(i%barsPerBeat===0);
    ctx.strokeStyle=isBar?'rgba(255,255,255,.16)':'rgba(255,255,255,.07)';
    ctx.lineWidth=1;
    ctx.beginPath();ctx.moveTo(Math.round(x)+.5,0);ctx.lineTo(Math.round(x)+.5,h);ctx.stroke();
  }
}
function updateSelUI(){
  if(!S)return;
  const has=!!S.sel;
  const sp=S.els.atpScope;
  const selOpt=sp.querySelector('option[value="sel"]');
  if(selOpt)selOpt.disabled=!has;
  if(!has&&sp.value==='sel'){sp.value='all';S.settings.scope='all'}
  S.els.atpSelInfo.textContent=has?('选区 '+fmtTime(S.sel.start)+' – '+fmtTime(S.sel.end)+'（'+(S.sel.end-S.sel.start).toFixed(2)+'s）'):'未选择片段';
  S.els.atpSelClear.disabled=!has;
  S.els.atpTime.textContent=fmtTime(S.playPos)+' / '+fmtTime(S.decoded?S.decoded.buffer.duration:0);
}
function bindWave(){
  const cv=S.els.atpWave;
  cv.addEventListener('pointerdown',ev=>{
    if(!S.decoded)return;
    const r=cv.getBoundingClientRect(),x=ev.clientX-r.left;
    S.waveDrag={x0:x,x1:x,moved:false,id:ev.pointerId};
    try{cv.setPointerCapture(ev.pointerId)}catch(e){}
    ev.preventDefault();
  });
  cv.addEventListener('pointermove',ev=>{
    if(!S.waveDrag||ev.pointerId!==S.waveDrag.id)return;
    const r=cv.getBoundingClientRect(),x=clamp(ev.clientX-r.left,0,r.width);
    S.waveDrag.x1=x;
    if(Math.abs(x-S.waveDrag.x0)>3)S.waveDrag.moved=true;
    if(S.waveDrag.moved){
      const a=tAtX(S.waveDrag.x0,r.width),b=tAtX(x,r.width);
      S.sel={start:Math.max(0,Math.min(a,b)),end:Math.min(S.decoded.buffer.duration,Math.max(a,b))};
      updateSelUI();drawWave();
    }
  });
  const finish=ev=>{
    if(!S||!S.waveDrag)return;
    const r=cv.getBoundingClientRect();
    const d=S.waveDrag;S.waveDrag=null;
    if(!d.moved){
      const t=clamp(tAtX(d.x0,r.width),0,S.decoded?S.decoded.buffer.duration:0);
      if(S.audio)stopAudio();
      S.playPos=t;updateSelUI();drawWave();
    }else if(S.sel&&S.sel.end-S.sel.start<0.05){
      S.sel=null;updateSelUI();drawWave();
    }
  };
  cv.addEventListener('pointerup',finish);
  cv.addEventListener('pointercancel',()=>{S.waveDrag=null});
  cv.addEventListener('wheel',ev=>{
    if(!S.decoded)return;
    ev.preventDefault();
    const r=cv.getBoundingClientRect(),x=ev.clientX-r.left;
    if(ev.ctrlKey||ev.metaKey){
      zoomWave(ev.deltaY<0?1.25:1/1.25,tAtX(x,r.width));
    }else{
      const span=S.view.b-S.view.a,dt=(ev.deltaY+ev.deltaX)*span/900;
      const na=clamp(S.view.a+dt,0,Math.max(0,S.decoded.buffer.duration-span));
      S.view={a:na,b:na+span};
    }
    drawWave();
  },{passive:false});
}
function zoomWave(factor,anchor){
  if(!S.decoded)return;
  const dur=S.decoded.buffer.duration,span=S.view.b-S.view.a;
  const ns=clamp(span/factor,0.3,dur);
  const at=anchor!=null?anchor:(S.view.a+S.view.b)/2;
  let na=at-((at-S.view.a)/span)*ns;
  na=clamp(na,0,Math.max(0,dur-ns));
  S.view={a:na,b:na+ns};
  updateSelUI();
}
/* ---- 试听 ---- */
function startAudio(){
  if(!S||!S.decoded)return;
  try{
    const ctx=transcribeAudioContext();
    if(ctx.state==='suspended')ctx.resume();
    let from=S.playPos||0;
    if(S.sel&&(from<S.sel.start||from>=S.sel.end))from=S.sel.start;
    if(from>=S.decoded.buffer.duration-0.02)from=0;
    const src=ctx.createBufferSource();
    src.buffer=S.decoded.buffer;
    const g=ctx.createGain();g.gain.value=0.9;
    src.connect(g);g.connect(ctx.destination);
    const when=ctx.currentTime+0.03;
    if(S.sel)src.start(when,from,Math.max(0.05,S.sel.end-from));
    else src.start(when,from);
    S.audio={src,g,from,when};
    src.onended=()=>{ if(S&&S.audio&&S.audio.src===src){S.audio=null;S.playPos=S.sel?S.sel.end:0;afterAudioStop()} };
    S.els.atpPlay.innerHTML=icon('close')+' 停止';
    /* 用 setInterval 而不是 rAF 驱动进度：rAF 在后台标签页/无头环境会被节流到 1fps 以下，
       而"播放位置"必须跟着音频走（rAF 只影响绘制平滑度，不该决定时间是否更新）。 */
    tickAudio();
    if(S.audioTimer)clearInterval(S.audioTimer);
    S.audioTimer=setInterval(tickAudio,40);
  }catch(e){
    setStatus('试听失败：'+(e.message||e),'err');
  }
}
function tickAudio(){
  if(!S||!S.audio)return;
  const ctx=transcribeAudioContext();
  const pos=S.audio.from+Math.max(0,ctx.currentTime-S.audio.when);
  S.playPos=clamp(pos,0,S.decoded.buffer.duration);
  S.els.atpTime.textContent=fmtTime(S.playPos)+' / '+fmtTime(S.decoded.buffer.duration);
  drawWave();
}
function stopAudio(){
  if(!S||!S.audio)return;
  const a=S.audio;S.audio=null;
  try{a.g.disconnect()}catch(e){}
  try{a.src.stop()}catch(e){}
  if(S.audioTimer){clearInterval(S.audioTimer);S.audioTimer=0}
  afterAudioStop();
}
function afterAudioStop(){
  if(!S)return;
  S.els.atpPlay.innerHTML=icon('play')+' 试听';
  updateSelUI();drawWave();
}

/* =========================================================================
   识别
   ========================================================================= */
async function runAnalysis(){
  if(!S||!S.decoded)return;
  if(S.job)return;
  const st=S.settings;
  const preset=RANGE_PRESETS.find(r=>r.id===st.range)||RANGE_PRESETS[1];
  const region=(st.scope==='sel'&&S.sel)?{start:S.sel.start,end:S.sel.end}:null;
  stopAudio();stopNotePlay();
  S.els.atpRun.disabled=true;S.els.atpStop.disabled=false;
  S.els.atpProg.style.width='0%';S.els.atpProgT.textContent='准备中…';
  setStatus('正在识别…');
  const t0=performance.now();
  try{
    S.job=startAnalysis(S.decoded,{
      region,fMin:preset.fMin,fMax:preset.fMax,
      confMin:st.sens,minNoteSec:st.minNote/1000
    },{
      onProgress:p=>{ if(!S)return; S.els.atpProg.style.width=Math.round(p*100)+'%'; S.els.atpProgT.textContent='分析中 '+Math.round(p*100)+'%' }
    });
    const res=await S.job.promise;
    S.job=null;
    S.notes=(res.notes||[]).map(n=>({id:S.nid++,midi:n.midi,start:n.start,dur:n.dur,vel:n.vel,conf:n.conf}));
    S.undo=[];
    S.tempo=res.tempo;
    S.beats=(res.tempo&&res.tempo.beats)?res.tempo.beats:[];
    S.bpm=res.tempo.bpm>0?res.tempo.bpm:(proj.bpm||120);
    S.els.atpBpm.value=S.bpm;
    S.roll={a:region?region.start:0,b:region?region.end:S.decoded.buffer.duration,lo:48,hi:72};
    S.els.atpProg.style.width='100%';
    const ms=Math.round(performance.now()-t0);
    S.els.atpProgT.textContent='完成 · '+(ms/1000).toFixed(1)+'s';
    S.els.atpResSec.hidden=false;
    S.els.atpImpSec.hidden=false;
    resetRollRange();
    updateAll();
    if(!S.notes.length){
      setStatus('没有识别到旋律：可换音域/降灵敏度/只分析选区，或这段音频不是单旋律','err');
      toast('没有识别到音符','err');
      S.els.atpImport.disabled=true;
    }else{
      setStatus('识别完成：'+S.notes.length+' 个音符（'+ms+'ms），可先校正再导入','ok');
      toast('识别完成：'+S.notes.length+' 个音符','ok','music');
    }
  }catch(e){
    S.job=null;
    if(e&&e.code==='cancelled'){
      setStatus('已取消识别');
      S.els.atpProgT.textContent='已取消';
    }else{
      setStatus('识别失败：'+friendlyMessage(e),'err');
      S.els.atpProgT.textContent='失败';
      toast('识别失败：'+friendlyMessage(e),'err');
      try{console.error('[transcribe]',e)}catch(_){}
    }
  }finally{
    if(S){S.els.atpRun.disabled=false;S.els.atpStop.disabled=true}
  }
}
function updateAll(){
  if(!S)return;
  updateSelUI();drawWave();drawRoll();updateResultUI();
}

/* =========================================================================
   结果编辑（canvas 钢琴卷帘）
   ========================================================================= */
function resetRollRange(){
  if(!S||!S.notes.length)return;
  let lo=127,hi=0;
  for(const n of S.notes){if(n.midi<lo)lo=n.midi;if(n.midi>hi)hi=n.midi}
  const pad=2;
  S.roll.lo=clamp(lo-pad,21,108);
  S.roll.hi=clamp(hi+pad,S.roll.lo+11,108);
}
function rollGeom(){
  const cv=S.els.atpRoll;
  const g=fitCanvas(cv);
  const gutter=38,ruler=16;
  const w=g.w,h=g.h;
  const rows=S.roll.hi-S.roll.lo+1;
  const rowH=Math.max(3,(h-ruler)/Math.max(1,rows));
  const plotW=Math.max(10,w-gutter);
  const view=S.roll;
  const xAt=t=>gutter+((t-view.a)/Math.max(1e-6,view.b-view.a))*plotW;
  const tAt=x=>view.a+((x-gutter)/plotW)*(view.b-view.a);
  const yAt=m=>ruler+((S.roll.hi-m)*rowH);
  const mAt=y=>S.roll.hi-Math.floor((y-ruler)/rowH);
  return {ctx:g.ctx,w,h,gutter,ruler,rowH,xAt,tAt,yAt,mAt,plotW};
}
function drawRoll(){
  if(!S||S.els.atpResSec.hidden)return;
  const cv=S.els.atpRoll;
  if(!cv||cv.clientWidth<20)return;
  const R=rollGeom(),ctx=R.ctx,w=R.w,h=R.h,P=S.pal;
  ctx.clearRect(0,0,w,h);
  ctx.fillStyle=P.well;ctx.fillRect(0,0,w,h);
  /* 黑键行底色 */
  for(let m=S.roll.lo;m<=S.roll.hi;m++){
    const pc=((m%12)+12)%12;
    const black=[1,3,6,8,10].indexOf(pc)>=0;
    const y=R.yAt(m);
    if(black){ctx.fillStyle='rgba(0,0,0,.22)';ctx.fillRect(R.gutter,y,w-R.gutter,Math.max(1,R.rowH))}
  }
  /* 横向半音线 + 左侧音名（只标 C） */
  ctx.font='9px ui-monospace,Consolas,monospace';
  for(let m=S.roll.lo;m<=S.roll.hi;m++){
    const y=R.yAt(m);
    const isC=((m%12)+12)%12===0;
    ctx.strokeStyle=isC?'rgba(255,255,255,.14)':'rgba(255,255,255,.05)';
    ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(R.gutter,Math.round(y)+.5);ctx.lineTo(w,Math.round(y)+.5);ctx.stroke();
    if(isC){
      ctx.fillStyle=P.dim;
      ctx.fillText(noteNameOf(m),3,y+R.rowH-1);
    }
  }
  /* 竖向网格：一律画 16 分（工程的最小格），拍/小节加粗。
     注意别用 (t/beat)%1 判整：浮点取模会漏线；这里用整数格号 k 来判。 */
  const stepSec=stepSeconds(S.bpm);
  if(stepSec>0.001){
    const from=Math.ceil(R.tAt(R.gutter)/stepSec),to=Math.floor(R.tAt(w)/stepSec);
    if(to-from<900){
      for(let k=from;k<=to;k++){
        const x=Math.round(R.xAt(k*stepSec))+.5;
        if(x<R.gutter)continue;
        const isBar=(k%16===0),isBeat=(k%4===0);
        ctx.strokeStyle=isBar?'rgba(255,255,255,.18)':(isBeat?'rgba(255,255,255,.10)':'rgba(255,255,255,.045)');
        ctx.beginPath();ctx.moveTo(x,R.ruler);ctx.lineTo(x,h);ctx.stroke();
      }
    }
  }
  /* 音符 */
  S.notes.forEach((n,i)=>{
    const x0=R.xAt(n.start),x1=R.xAt(n.start+n.dur);
    const y=R.yAt(n.midi);
    const ww=Math.max(2,x1-x0),hh=Math.max(2,R.rowH-1);
    const sel=(i===selectedIndex());
    const col=NOTECOL[((n.midi%NOTECOL.length)+NOTECOL.length)%NOTECOL.length];
    ctx.globalAlpha=sel?1:0.35+0.6*n.vel;
    ctx.fillStyle=sel?P.acc3:col;
    ctx.fillRect(x0,y+0.5,ww,hh);
    ctx.globalAlpha=1;
    if(sel){
      ctx.strokeStyle='#fff';ctx.lineWidth=1.5;
      ctx.strokeRect(x0+0.5,y+1,ww-1,hh-1);
    }
  });
  /* 顶部时间标尺 */
  ctx.fillStyle=P.card2;ctx.fillRect(0,0,w,R.ruler);
  ctx.strokeStyle=P.line;ctx.beginPath();ctx.moveTo(0,R.ruler+.5);ctx.lineTo(w,R.ruler+.5);ctx.stroke();
  ctx.fillStyle=P.dim;ctx.font='9px ui-monospace,monospace';
  const bt=stepSeconds(S.bpm)*4;   // 一拍
  if(bt>0.05){
    const k0=Math.ceil(R.tAt(R.gutter)/bt),k1=Math.floor(R.tAt(w)/bt);
    if(k1-k0<80)for(let k=k0;k<=k1;k++){
      const x=R.xAt(k*bt);
      if(x<R.gutter)continue;
      if(k%4===0){ctx.fillStyle=P.mut;ctx.fillText('第 '+(k/4+1)+' 小节',x+2,10)}
      else{ctx.fillStyle=P.dim;ctx.fillText(String(k%4+1),x+2,10)}
    }
  }
  ctx.strokeStyle=P.line2;ctx.beginPath();ctx.moveTo(R.gutter+.5,0);ctx.lineTo(R.gutter+.5,h);ctx.stroke();
  /* 播放头（音符试听） */
  if(S.notePlay){
    const t=S.notePlay.startTime+(transcribeAudioContext().currentTime-S.notePlay.t0);
    const x=R.xAt(t);
    if(x>=R.gutter&&x<=w){
      ctx.strokeStyle=P.good;ctx.lineWidth=1.5;
      ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke();
    }
  }
  ctx.strokeStyle=P.line;ctx.lineWidth=1;ctx.strokeRect(.5,.5,w-1,h-1);
}
function selectedIndex(){
  if(!S||S.selNote==null)return -1;
  for(let i=0;i<S.notes.length;i++)if(S.notes[i].id===S.selNote)return i;
  return -1;
}
function hitNote(x,y){
  const R=rollGeom();
  for(let i=S.notes.length-1;i>=0;i--){
    const n=S.notes[i];
    const x0=R.xAt(n.start),x1=R.xAt(n.start+n.dur),y0=R.yAt(n.midi),y1=y0+Math.max(2,R.rowH-1);
    if(x>=Math.min(x0,x1)-1&&x<=Math.max(x0,x1)+1&&y>=y0-1&&y<=y1+1){
      return {i,n,edge:(Math.abs(x-Math.max(x0,x1))<=5)};
    }
  }
  return null;
}
function snapSec(t){
  if(!S.settings.snap)return Math.max(0,t);
  const g=stepSeconds(S.bpm)*Math.max(1,S.settings.grid);
  return Math.max(0,Math.round(t/g)*g);
}
function bindRoll(){
  const cv=S.els.atpRoll;
  cv.addEventListener('pointerdown',ev=>{
    if(!S.notes.length)return;
    const r=cv.getBoundingClientRect(),x=ev.clientX-r.left,y=ev.clientY-r.top;
    const R=rollGeom();
    if(x<R.gutter)return;
    const hit=hitNote(x,y);
    if(!hit){ S.selNote=null; drawRoll(); return }
    S.selNote=hit.n.id;
    pushUndo();
    S.drag={mode:hit.edge?'resize':'move',id:hit.n.id,x0:x,y0:y,t0:R.tAt(x),m0:R.mAt(y),
      orig:{start:hit.n.start,dur:hit.n.dur,midi:hit.n.midi}};
    try{cv.setPointerCapture(ev.pointerId)}catch(e){}
    drawRoll();
    ev.preventDefault();
  });
  cv.addEventListener('pointermove',ev=>{
    if(!S||!S.drag)return;
    const r=cv.getBoundingClientRect(),R=rollGeom();
    const x=ev.clientX-r.left,y=ev.clientY-r.top;
    const n=S.notes.find(o=>o.id===S.drag.id);if(!n)return;
    const dt=R.tAt(x)-R.tAt(S.drag.x0);
    if(S.drag.mode==='move'){
      n.start=Math.max(0,snapSec(S.drag.orig.start+dt));
      const dm=R.mAt(y)-S.drag.m0;
      if(dm)n.midi=clamp(S.drag.orig.midi+dm,21,108);
      S.selNote=n.id;
    }else{
      const step=stepSeconds(S.bpm)*Math.max(1,S.settings.grid);
      n.dur=Math.max(step*0.5,snapSec(S.drag.orig.start+dt+S.drag.orig.dur)-n.start);
      if(!S.settings.snap)n.dur=Math.max(0.03,S.drag.orig.dur+dt);
    }
    drawRoll();updateResultUI();
  });
  const endDrag=()=>{ if(!S)return; if(S.drag){S.drag=null;updateResultUI()} };
  cv.addEventListener('pointerup',endDrag);
  cv.addEventListener('pointercancel',endDrag);
  cv.addEventListener('dblclick',ev=>{
    if(!S||!S.notes.length)return;
    const r=cv.getBoundingClientRect(),x=ev.clientX-r.left,y=ev.clientY-r.top;
    const R=rollGeom();
    if(x<R.gutter)return;
    pushUndo();
    const step=stepSeconds(S.bpm)*Math.max(1,S.settings.grid);
    const n={id:S.nid++,midi:R.mAt(y),start:Math.max(0,snapSec(R.tAt(x))),dur:step,vel:0.8,conf:1,manual:true};
    S.notes.push(n);S.selNote=n.id;
    S.notes.sort((a,b)=>a.start-b.start||a.midi-b.midi);
    drawRoll();updateResultUI();
  });
  cv.addEventListener('wheel',ev=>{
    if(!S)return;
    ev.preventDefault();
    const r=cv.getBoundingClientRect(),x=ev.clientX-r.left;
    const span=S.roll.b-S.roll.a;
    if(ev.ctrlKey||ev.metaKey){
      const ns=clamp(span*(ev.deltaY<0?0.85:1.18),0.4,Math.max(1,S.decoded?S.decoded.buffer.duration:span));
      const at=R0t(x,r.width);
      let na=at-((at-S.roll.a)/span)*ns;
      na=clamp(na,0,Math.max(0,(S.decoded?S.decoded.buffer.duration:ns)-ns));
      S.roll.a=na;S.roll.b=na+ns;
    }else{
      const dt=(ev.deltaY+ev.deltaX)*span/900;
      S.roll.a=Math.max(0,S.roll.a+dt);S.roll.b=S.roll.a+span;
    }
    drawRoll();
  },{passive:false});
  function R0t(x,w){
    const R=rollGeom();
    return R.tAt(x);
  }
}
function pushUndo(){
  if(!S)return;
  const snap=JSON.stringify(S.notes);
  if(S.undo.length&&S.undo[S.undo.length-1]===snap)return;   // 只选中没改动 → 不占用撤销步
  S.undo.push(snap);
  if(S.undo.length>30)S.undo.shift();
  S.els.atpUndo.disabled=false;
}
function undoNotes(){
  if(!S||!S.undo.length)return;
  try{S.notes=JSON.parse(S.undo.pop())}catch(e){return}
  S.els.atpUndo.disabled=!S.undo.length;
  S.selNote=null;
  drawRoll();updateResultUI();
  setStatus('已撤销上一步编辑');
}
function deleteSelected(){
  if(!S||S.selNote==null)return;
  const i=selectedIndex();if(i<0)return;
  pushUndo();
  S.notes.splice(i,1);
  S.selNote=null;
  drawRoll();updateResultUI();
}
function quantizeAll(){
  if(!S||!S.notes.length)return;
  pushUndo();
  const g=stepSeconds(S.bpm)*Math.max(1,S.settings.grid);
  for(const n of S.notes){
    n.start=Math.max(0,Math.round(n.start/g)*g);
    n.dur=Math.max(g,Math.round(n.dur/g)*g);
  }
  drawRoll();updateResultUI();
  setStatus('已量化到 '+({1:'1/16',2:'1/8',4:'1/4',8:'1/2'}[S.settings.grid]||'1/16')+' 网格');
}
function deleteShort(){
  if(!S||!S.notes.length)return;
  pushUndo();
  const g=stepSeconds(S.bpm)*Math.max(1,S.settings.grid);
  const before=S.notes.length;
  S.notes=S.notes.filter(n=>n.dur>=g*0.5);
  drawRoll();updateResultUI();
  setStatus('删除了 '+(before-S.notes.length)+' 个短音');
}
function transpose(semi){
  if(!S||!S.notes.length)return;
  pushUndo();
  for(const n of S.notes)n.midi=clamp(n.midi+semi,21,108);
  resetRollRange();
  drawRoll();updateResultUI();
  setStatus('已整体移调 '+(semi>0?'+':'')+semi+' 半音');
}

/* ---- 试听识别出的音符（复用合成器） ---- */
function playNotes(){
  if(!S||!S.notes.length)return;
  try{
    const ctx=transcribeAudioContext();
    if(ctx.state==='suspended')ctx.resume();
    stopAudio();
    const def=ENGINE_DEF['pluck']||ENGINE_DEF.lead;
    const t0=ctx.currentTime+0.08;
    const from=S.playPos>0&&S.playPos<S.decoded.buffer.duration?S.playPos:0;
    const list=S.notes.filter(n=>n.start+n.dur>=from);
    /* 单独一条预览总线：点"停止试听"时能立刻收声（合成器本身是"发声即忘"的） */
    const pg=ctx.createGain();pg.gain.value=1;pg.connect(ctx.destination);
    for(const n of list){
      synthVoice(ctx,pg,t0+Math.max(0,n.start-from),{
        freq:440*Math.pow(2,(n.midi-69)/12),vel:Math.max(0.3,n.vel),durSec:Math.max(0.08,n.dur),
        engine:'pluck',osc:def.osc,cut:def.cut,res:def.res,env:def.env,detune:def.detune,nOsc:def.nOsc,vol:0.7
      });
    }
    const last=list.reduce((a,n)=>Math.max(a,n.start-from+n.dur),0);
    S.notePlay={t0,startTime:from,pg};
    S.els.atpPlayNotes.innerHTML=icon('close')+' 停止试听';
    window.setTimeout(()=>{ if(S&&S.notePlay&&S.notePlay.t0===t0)stopNotePlay() },(last+0.4)*1000);
    const tick=()=>{ if(!S||!S.notePlay||S.notePlay.t0!==t0)return; drawRoll() };
    tick();
    S.notePlay.timer=setInterval(tick,40);
  }catch(e){
    setStatus('试听失败：'+(e.message||e),'err');
  }
}
function stopNotePlay(){
  if(!S)return;
  const np=S.notePlay;
  if(np&&np.timer)clearInterval(np.timer);
  if(np&&np.pg){
    try{
      const ctx=transcribeAudioContext(),now=ctx.currentTime;
      np.pg.gain.cancelScheduledValues(now);
      np.pg.gain.setValueAtTime(Math.max(np.pg.gain.value,0.0001),now);
      np.pg.gain.linearRampToValueAtTime(0.0001,now+0.06);
      setTimeout(()=>{try{np.pg.disconnect()}catch(e){}},160);
    }catch(e){}
  }
  S.notePlay=null;
  if(S.els.atpPlayNotes)S.els.atpPlayNotes.innerHTML=icon('play')+' 试听音符';
  try{drawRoll()}catch(e){}
}

/* =========================================================================
   结果统计 / 导入
   ========================================================================= */
function updateResultUI(){
  if(!S)return;
  const E=S.els;
  const n=S.notes.length;
  E.atpUndo.disabled=!S.undo.length;
  if(!n){
    E.atpStat.textContent='';
    E.atpImpInfo.textContent='';
    E.atpImport.disabled=true;
    return;
  }
  let lo=127,hi=0;
  for(const x of S.notes){if(x.midi<lo)lo=x.midi;if(x.midi>hi)hi=x.midi}
  E.atpStat.textContent=n+' 个音符 · 音域 '+noteNameOf(lo)+' – '+noteNameOf(hi)+(S.tempo?' · 原始 BPM '+S.tempo.rawBpm:'');
  const bpm=clamp(+E.atpBpm.value||S.bpm,40,220);
  const grid=S.settings.quantize?Math.max(1,S.settings.grid):1;
  let pv=null;
  try{pv=previewImport(S.notes,bpm,grid)}catch(e){}
  let info='';
  if(pv){
    info='将写入 '+n+' 个音符 · 约 '+pv.bars+' 小节'+(pv.steps>proj.steps?('（工程将从 '+Math.round(proj.steps/SPB())+' 小节扩展到 '+pv.bars+'）'):'');
    if(pv.truncated)info+=' · ⚠ 超出曲长上限，尾部会被截断';
  }
  if(!S.settings.applyBpm&&Math.abs(bpm-(proj.bpm||120))>0.5)info+=' · 不应用 BPM 时会按工程当前速度重新对格';
  E.atpImpInfo.textContent=info;
  E.atpImpInfo.style.color=(pv&&pv.truncated)?'var(--bad)':'';
  E.atpImport.disabled=false;
}
function doImport(){
  if(!S||!S.notes.length)return;
  const bpm=clamp(+S.els.atpBpm.value||S.bpm,40,220);
  const quantize=S.settings.quantize;
  const gridSteps=Math.max(1,S.settings.grid);
  const name='音频识别 · '+((S.decoded&&S.decoded.file&&S.decoded.file.name)||'旋律').replace(/\.[a-z0-9]+$/i,'').slice(0,20);
  try{
    const r=importTranscribedNotes(S.notes.map(n=>({midi:n.midi,start:n.start,dur:n.dur,vel:n.vel})),{
      bpm,applyBpm:S.settings.applyBpm,role:S.settings.role,quantize,gridSteps,name
    });
    toast('已导入新音轨：'+r.placed+' 个音符（'+r.gridNotes+' 网格 / '+r.precNotes+' 精确），'+(r.truncated?'⚠ 尾部被截断':'可 Ctrl+Z 撤销'),'ok','check');
    try{if(S.audio)stopAudio();if(S.notePlay)stopNotePlay()}catch(e){}
    closePanel();
  }catch(e){
    setStatus('导入失败：'+(e.message||e),'err');
    toast('导入失败：'+(e.message||e),'err');
  }
}