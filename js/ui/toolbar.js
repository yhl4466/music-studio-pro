/* [toolbar.js] source: Pro.html 870-921, 3002-3229, 4593-4607, 4881-4950, 4952-5002
   （顶栏控件/菜单/音轨按钮/拍号/帮助/快捷键；最上层 UI 模块，可 import 其余 ui 模块） */
import { proj, setProj, actx, A, uiZoom, setUiZoom, uiTab, setUiTab, selTrack, stepsPerQuarter, stepsPerBeat, meterN, meterD, meterLabel, SPB, beatSteps, barSeconds, isStraightFourFour, aiMeterOK, fmtPos, stepDurNow, stepWidth, effStepWidth, ensurePatSizes, pruneTrackPrec, patRows, allocPat, rowMidi, newTrack, uid, blankProject, applyTrackPatSize, demoProject, MAX_BARS, ZOOM_MIN } from '../core/state.js';
import { PREC_U_PER_STEP, KIT, ROLES, ENGINE_NAMES, ENGINE_DEF, ROLE_VOL, KEY_NAMES, SCALES, SCALE_NAMES, MEL_ROWS, noteNameOf, keyBaseMidi, midiOfRow, octRowsOf, trackRows, setAcc } from '../core/theory.js';
import { $, el, clamp, ri, rf, pick, chance, lerp, pad2, debounce, makeRng, toast, icon, UI, downloadBlob, exportProgressElEnsure, exportProgressStart, exportProgressSet, exportProgressStop, hooks } from '../core/util.js';
import { LS_KEY, LIB_KEY, libRead, libWrite, libMeta } from '../core/storage.js';
import { eqState, applyEqUI, getTrackBus, numSafe, noiseBuf, makeIR, buildGraph, applyTrackVolBus, ensureAudio, setMasterVol, setGate } from '../audio/master.js';
import { VOICE_LIMIT, PARTIALS, ORG_GAIN, synthVoice, clickVoice, auditionTrack } from '../audio/synth.js';
import { KIT_COLORS, drumVoice, metronomeClick } from '../audio/drum.js';
import { Play, metroOn, setMetroOn, loopOn, setLoopOn, rebuildEvents, fireStep, tickSched, finishSong, togglePlay, stopPlay } from '../audio/engine.js';
import { encodeWav, exportWavRender } from '../audio/render.js';
import { AI, AI_STYLES, SEC_NAME, aiSeedLocked, setAiSeedLocked, planSections, barDyn } from '../ai/styles.js';
import { aiComposeAll, aiRegenTrack, aiExtendTrack, aiStyleTransfer } from '../ai/compose.js';
import { serializeProject, applyProjectData, autosaveNow, loadAutosave, quickSave, quickLoad, saveProjectFile, onFileImport, undoH, pendingPre, setPendingPre, beginEdit, commitEdit, doUndo, doRedo, pushSnap, refreshUndoUI, restoreSnapshot, stopIfPlaying, afterLoad, markDirtyUI, onSaveState, saveStatus } from '../io/project.js';
/* 赞助入口的文案与地址统一由 ui/sponsor.js 提供，避免"菜单一套、帮助弹窗又一套"两份真相。
   无循环依赖：sponsor.js 只 import core/util.js，不反向依赖本模块。 */
import { hasSponsor, readSponsorUrl } from './sponsor.js';
import { clockText } from '../core/storage.js';
import { shareLink, loadShareFromHash } from '../io/share.js';
import { exportMidiUI, importMidiUI } from '../io/midi.js';
import { exportWavUI } from '../io/wav.js';
import { structural, paintAll, relabelRows, zoomAround, zoomFitWindow, autoFitZoom, setDrawTool, drawTool, clearRegionUI, copyRegion, pasteRegion, updClipUI, updateRhythmUI, applyQuantize, updateQuantEst, convertRegionRhythm, cellPaintStart, cellPaintMove, cellPaintEnd, previewDrum, regionSel, syncWindowNow } from './timeline.js';
import { setTab, renderInspector, randomizePatch } from './sidebar.js';
import { openAudioTranscribe } from './transcribe.js';
import { updateSeekUI, seekToStep, bindScrubber, followOn, setFollowOn } from './seek.js';
import { renderPiano, sizePianoKeys, alignPianoToTrack, pianoOctMove, onKey, onKeyUp, bindPiano, togglePiano } from './piano.js';

export function refreshMeterUI(){
  const el=document.getElementById('meterSel');
  if(el)el.value=meterLabel();
}
/* ---------- 拍号：按小节重排现有内容后切换 ---------- */
export function applyMeter(n,d){
  n=clamp(Math.round(n),1,16);
  d=([1,2,4,8,16].indexOf(d)>=0)?d:4;
  if(n===meterN()&&d===meterD())return;
  const oldSPB=Math.max(1,SPB()),oldBars=Math.max(1,Math.round(proj.steps/oldSPB));
  beginEdit();
  proj.meterN=n;proj.meterD=d;
  const newSPB=Math.max(1,SPB());
  const newBars=Math.min(MAX_BARS,oldBars);
  const newSteps=newBars*newSPB;
  proj.tracks.forEach(t=>{
    const rows=patRows(t);
    const np=Array.from({length:newSteps},()=>new Array(rows).fill(0));
    for(let s=0;s<Math.min(proj.steps,newSteps);s++){
      const bar=Math.floor(s/oldSPB),inBar=s%oldSPB;
      if(inBar>=newSPB)continue; // 缩短小节时丢弃溢出的格子
      const dst=bar*newSPB+inBar;if(dst>=newSteps)continue;
      const col=t.pat[s];if(!col)continue;
      for(let r=0;r<Math.min(rows,col.length);r++)if(col[r]>0)np[dst][r]=col[r];
    }
    t.pat=np;
    if(t.prec&&t.prec.length){ // 精确时值音符按小节等比重定位
      const out=[],perBarU=newSPB*PREC_U_PER_STEP,oldBarU=oldSPB*PREC_U_PER_STEP,defU=PREC_U_PER_STEP;
      t.prec.forEach(p=>{
        const st=Math.floor(p.u/PREC_U_PER_STEP),bar=Math.floor(st/oldSPB),inU=p.u-bar*oldBarU;
        if(bar>=newBars)return;
        const nu=bar*perBarU+Math.round(inU*newSPB/oldSPB);
        if(nu+(p.durU||defU)<=bar*perBarU+perBarU)out.push({row:p.row,u:nu,durU:p.durU||defU,vel:p.vel});
      });
      t.prec=out;
    }
    /* 升降号按“小节内位置”跟着音符一起重定位（与上面 pat 同一套换算）：
       小节被缩短而丢掉的格子，其记号也一并丢弃；没被丢的记号必须跟到新步号上，
       否则新位置的音会丢掉记号、旧位置的空格会留下幽灵 ♯。 */
    if(t.acc&&Object.keys(t.acc).length){
      const src=t.acc;t.acc={};
      for(const k in src){
        const s=+k,bar=Math.floor(s/oldSPB),inBar=s%oldSPB;
        if(inBar>=newSPB)continue;
        const dst=bar*newSPB+inBar;
        if(dst>=newSteps)continue;
        for(const rr in src[k])setAcc(t,dst,+rr,src[k][rr]);
      }
    }
  });
  proj.steps=newSteps;
  ensurePatSizes();
  commitEdit();
  structural(true);rebuildEvents();syncAllUI();markDirtyUI();
  refreshMeterUI();
  toast('已切换拍号 '+meterLabel()+'：每小节 '+SPB()+' 步 · 每拍 '+beatSteps()+' 步（内容按小节重排，可 Ctrl+Z 撤销）','ok');
}
export function setMeterFromUI(){
  const el=document.getElementById('meterSel');
  if(!el)return;
  const p=String(el.value||'4/4').split('/');
  const n=parseInt(p[0],10),d=parseInt(p[1],10);
  if(!n||!d){refreshMeterUI();return}
  applyMeter(n,d);
}
/* ---------- 顶部控件 ---------- */
/* =========================================================================
   侧栏（批 C 后补）：浮动覆盖层（Figma 式）—— 绝对定位盖在主区上方，主区宽度恒定不变。
   默认收起（首次访问），展开状态记在 localStorage.mpSidebarOpen；只切 .open 类，不改 id/class 命名。
   ========================================================================= */
const SIDE_KEY='mpSidebarOpen';
function readSideOpen(){
  try{ return localStorage.getItem(SIDE_KEY)==='1' }catch(e){ return false }   // 无值 / 读不到 → 收起
}
function setSideOpen(on,persist){
  if(!UI.side)return;
  UI.side.classList.remove('hidden');          // 兼容旧机制留下的 .hidden（display:none 会盖掉覆盖层）
  UI.side.classList.toggle('open',!!on);
  const btn=$('#sideToggle');
  if(btn){
    btn.classList.toggle('on',!!on);
    btn.setAttribute('aria-expanded',on?'true':'false');
    btn.title=on?'收起右侧面板':'展开右侧面板';
  }
  if(persist!==false){ try{ localStorage.setItem(SIDE_KEY,on?'1':'0') }catch(e){} }
}

export function bindTopControls(){
  const syncBpm=v=>{proj.bpm=v;UI.bpm.value=v;UI.bpmNum.value=v;setPosStatus('BPM '+v,1200);if(A&&A.dl)A.dl.delayTime.value=Math.min(1.5,barSeconds()/2);try{hooks.view?.refresh?.()}catch(e){}};
  UI.bpm.addEventListener('input',()=>syncBpm(+UI.bpm.value));
  UI.bpmNum.addEventListener('change',()=>syncBpm(clamp(+UI.bpmNum.value||100,40,220)));
  const syncSw=()=>{const v=+UI.swing.value;proj.swing=v;UI.swingV.textContent=v+'%'};
  UI.swing.addEventListener('input',syncSw);
  /* 曲长变更：**合并到一帧里只重建一次**。
     长按 +/- 时旧实现是每次 setInterval 都走一遍完整重建（structural(true) 会把两万个格子
     全建一遍 + 索引 + 全画），实测连按 3 次 = 4.1 秒主线程冻结 —— 就是"浏览器未响应"。
     现在把"改 proj.steps + 重建"整体推迟到下一帧：同一帧内按多少次 + 都只重建一次。
     UI 数值与关卡（clamp）在前一步就更新，所以用户看到的数字反馈不受影响。 */
  let barPending=0;
  const applyBarsNow=()=>{
    if(!barPending)return;
    const b=barPending;barPending=0;
    beginEdit();
    proj.steps=b;
    syncBarsUI();
    if(Play.playing){stopPlay();setTimeout(togglePlay,60)}
    if(Math.round(proj.steps/SPB())>=32)autoFitZoom(); // 长曲：先按需缩小视图，再统一重绘一次
    structural(true);renderInspector();rebuildEvents();markDirtyUI();
    /* 曲长变了之后显式再同步一次虚拟窗口（C 方案）：structural(true) 已经按新 proj.steps 重算池，
       但"窗口起点"是按当前 scrollLeft 算的；这里强制同步一次，
       保证加/减小节后池一定与视口对齐，不会出现"新小节那片没有 DOM 格子 → 看着没网格线"。 */
    try{syncWindowNow(true)}catch(e){}
    commitEdit();
  };
  const setBars=b=>{
    const steps=clamp(Math.round(b),1,MAX_BARS)*SPB();
    if(proj.steps===steps&&barPending===steps){syncBarsUI();return}
    barPending=steps;
    /* 立刻反馈：数字与滑块先跟手，重活留给下一帧（同一帧内多次调用只做一次） */
    syncBarsUI();
    requestAnimationFrame(applyBarsNow);
  };
  function syncBarsUI(){
    const b=Math.max(1,Math.round((barPending||proj.steps)/SPB()));
    if(UI.barsN){UI.barsN.value=b;if(UI.barsV)UI.barsV.textContent=b}
  }
  UI.barsN.addEventListener('change',()=>setBars(+UI.barsN.value||4));
  UI.barsN.addEventListener('input',()=>{const v=clamp(+UI.barsN.value||1,1,MAX_BARS);if(UI.barsV)UI.barsV.textContent=v});
  // 小节 +/-：支持"长按连续增减"；键盘/触屏单击仍只加一次
  const setBarsRel=d=>setBars(clamp(Math.round((barPending||proj.steps)/SPB())+d,1,MAX_BARS));
  let barHoldT=null,barClickGuard=false;
  const barHoldEnd=()=>{if(barHoldT){clearInterval(barHoldT);barHoldT=null}};
  const barHoldStart=(d,ev)=>{
    ev.preventDefault();barClickGuard=true;setBarsRel(d);
    barHoldEnd();barHoldT=setInterval(()=>setBarsRel(d),280);
  };
  UI.barPlus.addEventListener('click',()=>{if(barClickGuard){barClickGuard=false;return}setBarsRel(1)});
  UI.barMinus.addEventListener('click',()=>{if(barClickGuard){barClickGuard=false;return}setBarsRel(-1)});
  UI.barPlus.addEventListener('pointerdown',e=>barHoldStart(1,e));
  UI.barMinus.addEventListener('pointerdown',e=>barHoldStart(-1,e));
  ['pointerup','pointercancel','pointerleave'].forEach(ev=>{
    UI.barPlus.addEventListener(ev,barHoldEnd);UI.barMinus.addEventListener(ev,barHoldEnd);
  });

  // 回到开头
  const toStart=$('#toStartBtn');
  if(toStart)toStart.addEventListener('click',()=>{seekToStep(0);toast('已回到开头','ok')});
  // 时间线缩放
  $('#zoomIn').addEventListener('click',()=>zoomAround(uiZoom*1.3));
  $('#zoomOut').addEventListener('click',()=>zoomAround(uiZoom/1.3));
  $('#zoomFit').addEventListener('click',()=>zoomFitWindow());
  // 绘制工具切换（画笔 / 橡皮 / 选区）
  const TOOL_OF={toolPaint:'paint',toolErase:'erase',toolSel:'select'};
  const refreshToolUI=()=>{for(const id in TOOL_OF){const el=document.getElementById(id);if(el)el.classList.toggle('on',TOOL_OF[id]===drawTool)}};
  for(const id in TOOL_OF){
    const el=document.getElementById(id);
    if(!el)continue;
    el.addEventListener('click',()=>{
      if(drawTool==='select'&&TOOL_OF[id]!=='select')clearRegionUI(); // 离开选区时清高亮，剪贴板保留
      setDrawTool(TOOL_OF[id]);
      refreshToolUI();
    });
  }
  // 复制 / 粘贴
  $('#copyBtn').addEventListener('click',copyRegion);
  $('#pasteBtn').addEventListener('click',pasteRegion);
  updClipUI();
  UI.masterVol.addEventListener('input',()=>{const v=+UI.masterVol.value/100;proj.masterVol=v;UI.masterV.textContent=Math.round(v*100);setMasterVol(v)});
  UI.playBtn.addEventListener('click',()=>{ togglePlay(); syncPosStatus() });
  UI.metroBtn.addEventListener('click',()=>{setMetroOn(!metroOn);UI.metroBtn.classList.toggle('on',metroOn)});
  UI.loopBtn.addEventListener('click',()=>{setLoopOn(!loopOn);UI.loopBtn.classList.toggle('on',loopOn);toast(loopOn?'整曲循环播放':'单次播放（播完自动停止）')});
  $('#brandBtn').addEventListener('click',()=>{ setSideOpen(true); setTab('ai') });
  UI.aiBtn.addEventListener('click',()=>{ setSideOpen(true); setTab('ai') });
  /* 「▤ 侧栏」= 浮动覆盖层开关（默认收起；展开 280ms/--ease-out、收起 200ms/--ease-in 在 CSS 里） */
  $('#sideToggle').addEventListener('click',()=>setSideOpen(!UI.side.classList.contains('open')));
  setSideOpen(readSideOpen(),false);          // 进页面按上次状态摆好（首次访问 = 收起；不重复写库）
  /* 这里原本还有一句 `$$('#sideTabs')?.forEach(()=>{});` —— 空操作、无任何效果，
     是某次改动留下的残骸（真正的接线在下一行：UI.sideTabs.forEach(...)），已删。 */
  UI.sideTabs.forEach(b=>b.addEventListener('click',()=>setTab(b.dataset.tab)));
  // 菜单
  UI.menuBtn.addEventListener('click',e=>{
    e.stopPropagation();
    const editMenu=$('#editMenu');
    if(editMenu)editMenu.classList.remove('open');       // 批 C：两个顶栏菜单互斥，不会同时挂着
    UI.menu.classList.toggle('open');
  });
  document.addEventListener('click',()=>UI.menu.classList.remove('open'));
  UI.menu.addEventListener('click',e=>{const mi=e.target.closest('.mi');if(!mi)return;UI.menu.classList.remove('open');actMenu(mi.dataset.act)});
  /* 批 C 第三部分：「编辑 ▾」菜单（人性化力度 / 随机音色 / 清空选中轨 / 跟随 从常驻收进来）。
     开关方式与主菜单完全一致（点按钮展开、点别处收起、Esc 收起），4 个按钮的 id 与监听一行没改。 */
  const editBtn=$('#editBtn'),editMenu=$('#editMenu');
  if(editBtn&&editMenu){
    editBtn.addEventListener('click',e=>{
      e.stopPropagation();
      const open=!editMenu.classList.contains('open');
      UI.menu.classList.remove('open');
      editMenu.classList.toggle('open',open);
      editBtn.setAttribute('aria-expanded',open?'true':'false');
      if(open)editMenu.querySelector('.mi').focus();      // 键盘：打开即把焦点送进菜单第一项
    });
    document.addEventListener('click',()=>{
      if(!editMenu.classList.contains('open'))return;
      editMenu.classList.remove('open');
      editBtn.setAttribute('aria-expanded','false');
    });
    document.addEventListener('keydown',e=>{
      if(e.key!=='Escape'||!editMenu.classList.contains('open'))return;
      e.preventDefault();
      editMenu.classList.remove('open');
      editBtn.setAttribute('aria-expanded','false');
      editBtn.focus();                       // 键盘可回：关掉菜单后焦点回到触发按钮
    });
  }
  /* ---------- 自动保存状态指示 + 保存/历史菜单 ----------
     状态点 + 文案由 onSaveState 推送（见 io/project.js）。这里只做两件事：
       ① 把状态渲染成"未保存 / 已自动保存 HH:MM:SS / 保存失败：原因"；
       ② 提供一个入口进"历史版本"（归档快照），让自动保存可被验证、可回退。
     菜单开关沿用主菜单那套互斥逻辑（打开前关掉其它顶栏菜单、点别处收起、Esc 收起）。 */
  bindSaveUI();
  // 轨道列绘制
  const tl=$('#timeline');
  tl.addEventListener('pointerdown',cellPaintStart);
  tl.addEventListener('pointermove',cellPaintMove);
  tl.addEventListener('pointerup',cellPaintEnd);
  tl.addEventListener('pointerleave',cellPaintEnd);
  tl.addEventListener('contextmenu',e=>{if(e.target.closest('.pc'))e.preventDefault()});
  UI.humanBtn.addEventListener('click',humanizeAll);
  UI.randPatchBtn.addEventListener('click',()=>{
    const t=selTrack();
    if(t&&t.kind==='mel'){
      beginEdit();randomizePatch(t);structural(true);renderInspector();commitEdit();
    }else toast('请先选中一条旋律类音轨');
  });
  $('#undoBtn').addEventListener('click',doUndo);
  $('#redoBtn').addEventListener('click',doRedo);
  $('#quantBtn').addEventListener('click',applyQuantize);
  const qgEl=document.getElementById('quantGrid'),qsEl=document.getElementById('quantStr');
  if(qgEl)qgEl.addEventListener('change',updateQuantEst);
  if(qsEl)qsEl.addEventListener('input',updateQuantEst);
  try{updateQuantEst()}catch(e){}
  // 选区节奏细分：2/3/4/5/6 连音 或 还原为网格
  const rhSel=document.getElementById('rhythmSel'),rhBtn=document.getElementById('rhythmBtn');
  if(rhBtn)rhBtn.addEventListener('click',()=>convertRegionRhythm(rhSel?parseInt(rhSel.value,10):3));
  try{updateRhythmUI()}catch(e){}
  // 拍号
  const meterSel=document.getElementById('meterSel');
  if(meterSel){meterSel.addEventListener('change',setMeterFromUI);refreshMeterUI()}
  // 均衡 / 限制器
  const eqPanel=$('#eqPanel');
  if($('#eqBtn')){
    $('#eqBtn').addEventListener('click',e=>{e.stopPropagation();eqPanel.classList.toggle('open')});
    const bindEq=(id,key)=>{const el=document.getElementById(id);el.addEventListener('input',()=>{const v=+el.value;eqState[key]=v;const lb=document.getElementById(id+'V');if(lb)lb.textContent=v;applyEqUI();});};
    bindEq('eqL','l');bindEq('eqM','m');bindEq('eqH','h');
    const limEl=document.getElementById('eqLim');
    limEl.addEventListener('input',()=>{eqState.lim=+limEl.value>0.5?1:0;const lb=document.getElementById('eqLimV');if(lb)lb.textContent=eqState.lim?'开':'关';applyEqUI();});
    document.addEventListener('click',()=>eqPanel.classList.remove('open'));
  }
  UI.clearSelBtn.addEventListener('click',clearSelTrack);
  const followBtn=$('#followBtn');
  followBtn.addEventListener('click',()=>{
    setFollowOn(!followOn);
    followBtn.classList.toggle('on',followOn);
    try{ hooks.view?.syncFollow?.() }catch(e){}
    toast(followOn?'播放时自动跟随进度':'已关闭自动跟随（可手动拖进度条）');
  });
  // 时间线滚轮：默认横向滚动；Ctrl/⌘+滚轮 = 缩放
  const tlw=$('#timeline');
  tlw.addEventListener('wheel',e=>{
    if(e.ctrlKey||e.metaKey){
      e.preventDefault();
      const z=uiZoom*(e.deltaY<0?1.2:1/1.2);
      zoomAround(clamp(z,ZOOM_MIN,8));
      return;
    }
    if(Math.abs(e.deltaY)>Math.abs(e.deltaX)){
      tlw.scrollLeft+=e.deltaY;
      e.preventDefault();
    }
  },{passive:false});
  // 顶栏快捷键调式
  buildKeyBar();
  // 键盘快捷键
  document.addEventListener('keydown',onKey);
  document.addEventListener('keyup',onKeyUp);
  bindScrubber();
}
/* =========================================================================
   自动保存 UI（状态指示 + 保存/历史菜单）
   ========================================================================= */
function saveStatusText(st){
  if(st.status==='error')return st.msg?('保存失败：'+st.msg):'保存失败';
  if(st.status==='pending')return '未保存…';
  if(st.status==='saved'&&st.ts)return '已保存 '+clockText(st.ts);
  return '已就绪';
}
function renderSaveStatus(st){
  const btn=$('#saveBtn'),txt=$('#saveTxt'),head=$('#saveMenuHead');
  if(!btn)return;
  btn.dataset.state=st.status||'idle';
  if(txt)txt.textContent=saveStatusText(st);
  btn.title=(st.status==='pending'
      ? '有改动，正在自动保存（约 1 秒内写入浏览器）'
      : st.status==='error'
        ? '自动保存失败：'+(st.msg||'未知原因')+' —— 建议用「导出工程文件」备份'
        : '自动保存已开启：改动后约 1 秒写入浏览器（刷新不丢）')
    +'｜历史版本 '+st.archiveCount+' 份';
  if(head){
    head.textContent=(st.status==='error'
        ? '⚠ '+(st.msg||'保存失败')
        : (st.status==='saved'&&st.ts)
          ? '自动保存已开启 · 上次 '+clockText(st.ts)
          : '自动保存已开启')
      +' · 历史 '+st.archiveCount+' 份';
  }
}
function bindSaveUI(){
  const wrap=$('#saveWrap'),btn=$('#saveBtn'),menu=$('#saveMenu');
  if(!btn||!menu)return;
  onSaveState(renderSaveStatus);
  renderSaveStatus(saveStatus());     // 先按当前状态刷一次，别等下一次改动才有反馈
  btn.addEventListener('click',e=>{
    e.stopPropagation();
    const open=!menu.classList.contains('open');
    const editMenu=$('#editMenu');
    if(editMenu)editMenu.classList.remove('open');   // 与其它顶栏菜单互斥
    UI.menu.classList.remove('open');
    menu.classList.toggle('open',open);
    btn.setAttribute('aria-expanded',open?'true':'false');
  });
  document.addEventListener('click',()=>menu.classList.remove('open'));
  document.addEventListener('keydown',e=>{
    if(e.key!=='Escape'||!menu.classList.contains('open'))return;
    e.preventDefault();menu.classList.remove('open');btn.setAttribute('aria-expanded','false');btn.focus();
  });
  menu.addEventListener('click',e=>{
    const mi=e.target.closest('.mi');
    if(!mi)return;
    menu.classList.remove('open');
    const a=mi.dataset.sact;
    if(a==='now'){
      const r=autosaveNow({forceArchive:true});
      toast(r.ok?(r.archived?'已保存，并存了一份历史版本':'已保存到浏览器'):('保存失败：'+(r.reason==='quota'?'存储空间不足':'未知原因')),r.ok?'ok':'err');
    }else if(a==='lib'){
      const n=prompt('存入作品库，命名：',proj.name||'未命名工程');
      if(n!=null&&hooks.toolbar?.libSave)hooks.toolbar.libSave(n||proj.name||'未命名工程');
    }else if(a==='history'){
      /* 历史版本在侧栏作品库页里（复用同一处 UI，不再另开弹窗） */
      if(hooks.toolbar?.setTab)hooks.toolbar.setTab('lib');
      if(hooks.toolbar?.showHistory)hooks.toolbar.showHistory();
    }
  });
  void wrap;
}
export function buildKeyBar(){
  const box=UI.keyInfo;box.innerHTML='';
  box.classList.add('keyBar');
  box.appendChild(el('span','miniLbl','调性'));
  const kSel=el('select','miniSel');
  KEY_NAMES.forEach(n=>{const o=el('option','',n==='C'?n+' (默认)':n);o.value=n;if(n===proj.key)o.selected=true;kSel.appendChild(o)});
  box.appendChild(kSel);
  box.appendChild(el('span','miniLbl','音阶'));
  const mSel=el('select','miniSel');
  for(const k in SCALES){const o=el('option','',SCALE_NAMES[k]);o.value=k;if(k===proj.mode)o.selected=true;mSel.appendChild(o)}
  box.appendChild(mSel);
  box.appendChild(el('span','miniLbl','八度'));
  const oSel=el('select','miniSel');
  for(let o=2;o<=6;o++){const op=el('option','',o);op.value=o;if(o===proj.keyOct)op.selected=true;oSel.appendChild(op)}
  box.appendChild(oSel);
  const apply=()=>{
    proj.key=kSel.value;proj.mode=mSel.value;proj.keyOct=+oSel.value;
    structural(true);renderInspector();markDirtyUI();
  };
  kSel.addEventListener('change',apply);mSel.addEventListener('change',apply);oSel.addEventListener('change',apply);
}
export function actMenu(act){
  switch(act){
    case 'addLead':addTrack('mel','lead');break;
    case 'addArp':addTrack('mel','arp');break;
    case 'addPad':addTrack('mel','pad');break;
    case 'addChord':addTrack('mel','chord');break;
    case 'addBass':addTrack('mel','bass');break;
    case 'addDrum':addTrack('drum','drum');break;
    case 'saveFile':saveProjectFile();break;
    case 'loadFile':UI.fileIn.click();break;
    case 'quickSave':quickSave();break;
    case 'quickLoad':quickLoad();break;
    case 'exportWav':exportWavUI();break;
    case 'exportMidi':exportMidiUI();break;
    case 'importMidi':$('#midiFileIn').click();break;
     case 'transcribe':openAudioTranscribe();break;
     case 'togglePiano':togglePiano();break;
    case 'shareLink':shareLink();break;
    case 'help':showHelp();break;
    case 'clearAll':clearAll();break;
  }
}
export function addTrack(kind,role){
  beginEdit();
  const t=newTrack(kind,role);
  proj.tracks.push(t);
  ensurePatSizes();
  proj.sel=proj.tracks.length-1;
  structural(true);
  renderInspector();
  commitEdit();
  toast('已添加「'+(kind==='drum'?'鼓组':(ROLES[role]||ROLES.custom).name)+'」音轨','ok');
}
export function delTrack(ti){
  if(!proj.tracks[ti])return;
  if(!confirm('确定删除音轨「'+proj.tracks[ti].name+'」？'))return;
  beginEdit();
  proj.tracks.splice(ti,1);
  if(proj.sel>=proj.tracks.length)proj.sel=proj.tracks.length-1;
  structural(true);renderInspector();markDirtyUI();commitEdit();
}
export function clearSelTrack(){
  const t=selTrack();if(!t)return toast('未选中音轨');
  beginEdit();
  const rows=patRows(t);
  for(let s=0;s<proj.steps;s++)for(let r=0;r<rows;r++)t.pat[s][r]=0;
  if(t.prec)t.prec=[]; // 连节奏细分的精确音符一起清
  if(t.acc)t.acc={};   // 升降号也一起清（否则会在空格上留下幽灵 ♯，且下次画音会“继承”旧记号）
  paintAll();rebuildEvents();markDirtyUI();commitEdit();toast('已清空「'+t.name+'」');
}
export function clearAll(){
  if(!proj.tracks.length)return;
  if(!confirm('确定清空全部音轨？'))return;
  beginEdit();
  proj.tracks=[];proj.sel=-1;
  structural(true);renderInspector();commitEdit();toast('已清空全部音轨');
}
export function humanizeAll(){
  beginEdit();
  let n=0;
  proj.tracks.forEach(t=>{
    const rows=patRows(t);
    for(let s=0;s<proj.steps;s++)for(let r=0;r<rows;r++){
      const v=t.pat[s][r];if(v>0){t.pat[s][r]=clamp(v*(.6+Math.random()*.4),.12,1);n++}
    }
  });
  paintAll();rebuildEvents();commitEdit();toast('人性化处理 '+n+' 个音符','ok');
}
/* 批 C 第三部分：走带区副行改作"操作状态"（原来显示 BPM/拍号，现已在顶栏数值处各有一份）。
   keepMs>0 时到点自动交还给播放状态，避免临时提示把状态顶掉。 */
let posStatusTimer=0;
export function setPosStatus(text,keepMs){
  if(!UI.posSub)return;
  UI.posSub.textContent=text||'就绪';
  if(posStatusTimer){clearTimeout(posStatusTimer);posStatusTimer=0}
  if(keepMs)posStatusTimer=setTimeout(()=>{posStatusTimer=0;setPosStatus(posStatusKey())},keepMs);
}
function posStatusKey(){ return Play.playing?'播放中':(Play.hasStarted?'已暂停':'就绪') }
/** 播放/暂停时空档的"人去楼空感"：状态词跟着走一遍（engine.js 在曲终会写"已结束"） */
function syncPosStatus(){ if(!posStatusTimer)setPosStatus(posStatusKey()) }
export function syncBpmUI(){
  UI.bpm.value=proj.bpm;UI.bpmNum.value=proj.bpm;
  /* 原来这里写 "BPM n · 拍号 · n 小节" 到走带区副行；批 C 起 BPM/拍号只在顶栏数值处出现，
     副行留给操作状态（载入/播放/结束等），所以这里不再写 BPM 文案。 */
}
export function syncAllUI(){
  syncBpmUI();
  refreshMeterUI();
  UI.swing.value=proj.swing;UI.swingV.textContent=proj.swing+'%';
  if(UI.barsN){UI.barsN.value=Math.max(1,Math.round(proj.steps/SPB()));UI.barsV.textContent=Math.max(1,Math.round(proj.steps/SPB()));}
  UI.masterVol.value=Math.round(proj.masterVol*100);UI.masterV.textContent=Math.round(proj.masterVol*100);
  setMasterVol(proj.masterVol);
}
/* 帮助弹窗底部的「支持开发」小版块（放在小贴士之后、关闭按钮之前）。
   ⚠ 未配置爱发电地址时返回空串 → 不渲染任何东西（与菜单入口同一套"未配置就不出现"的语义）。
   文案与地址都取自 ui/sponsor.js，不在这里重复写一份，避免两处漂移。
   做成整行可点的 <a>，因为它出现在弹窗里（不是菜单），用链接比按钮更自然，
   且能直接享用浏览器"新标签页打开"的默认行为（配 rel="noopener noreferrer"）。 */
function sponsorBlock(){
  if(!hasSponsor())return '';
  const url=readSponsorUrl();
  return `
    <div style="height:1px;background:var(--line);margin:12px 0"></div>
    <div class="small" style="line-height:1.8">
      ・ 这个工具对你的创作有帮助吗？欢迎
      <a href="${url}" target="_blank" rel="noopener noreferrer"
         style="color:var(--acc);font-weight:700;text-decoration:underline">${icon('coffee')} 请我喝杯咖啡</a>
      —— 你的支持会用在持续维护与功能更新上。<br>
      ・ <span style="color:var(--dim)">全部功能免费、无广告、无功能锁；不赞助也完全不影响使用。</span>
    </div>`;
}

export function showHelp(){
  const content=`
    <div style="font-size:17px;font-weight:800;margin-bottom:2px">${icon('keys')} 智能音乐工坊 PRO — 使用教程</div>
    <div style="font-size:11.5px;color:var(--dim);margin-bottom:12px">Web Audio 在线音乐工作站 · 纯本地合成 · 无需联网</div>

    <div class="h2">① 快速开始</div>
    <div class="small" style="line-height:1.9">
      ・ 点右侧 <b style="color:var(--acc)">${icon('sparkle')} AI 作曲</b> → 选风格、调情绪、点「一键成曲」→ <kbd>空格</kbd> 播放。<br>
      ・ 顶部<b>曲长·小节</b>可 1–${MAX_BARS} 小节自由加减；AI 会按「引子→发展→高潮→尾声」自动编曲。<br>
      ・ <b>${icon('loop')} 循环</b>开=整曲循环；关=单次播放，播完自然淡出收尾。
    </div>

    <div class="h2">② 从音频识别乐谱（Basic Pitch 复音）</div>
    <div class="small" style="line-height:1.9">
      ・ 菜单「<b>音频识别 · 转乐谱</b>」：选一段已有音乐（WAV / MP3 / FLAC / M4A…），<b>全部在本机解码，不上传</b>。<br>
      ・ 引擎：<b>Spotify Basic Pitch</b>（复音，和弦/多声部）· WASM 推理 · 后台线程；首次会从本地加载约 3MB 模型与运行时。<br>
      ・ <b>识别方式</b>三选一，<b>一次点击跑完整条管线</b>（分离 → 下载 → 逐 stem 识别 → 合并多轨，只有一条进度）：<br>
      　 <b>自动</b>：本机分离服务可用就分轨，不可用就直接识别（并说明原因）；<b>分离后分轨</b>：人声/贝斯/其他各成一条音轨；<b>直接识别</b>：整段混音一条轨。<br>
      　 分离服务是可选的本地程序（<code>server/separate/</code>，Demucs）；<b>不启动也完全不影响直接识别</b>。<br>
      ・ <b>准确度</b>：整段混音直接识别会把鼓/贝斯/泛音也转成音符；长曲「自动」默认分离且只识别人声，想快可取消「长曲也分离」。<br>
      　 识别灵敏度可选「标准 / 降噪 / 灵敏」；结果栏「去杂音」会保守删除重复音与八度泛音（<b>Ctrl+Z 可撤销</b>）。<br>
      ・ 波形上拖动 = 框选片段（只识别这一段）· 点一下 = 定位播放头 · 面板内可试听原音与识别结果。<br>
      ・ 结果先显示在面板里：拖音符改音高/起点、拖右边缘改时值、双击空白加音、Delete 删音；可量化/移调/撤销。<br>
      ・ <b>置信度 / 最短时值 / 音域</b>是"可逆过滤"：只影响显示与导入，原始识别结果不会被删。<br>
      ・ 导入可选「精确时值（复音）」或「写入网格（可格子编辑）」；导入后是普通音轨，<b>Ctrl+Z 可撤销</b>、可保存、可导 MIDI。<br>
      ・ 真实钢琴/吉他/贝斯/鼓组/大编制的准确率见 docs/audio-to-score.md 的实测与限制。
    </div>

    <div class="h2">③ 手动编辑（新版时间轴，默认）</div>
    <div class="small" style="line-height:1.9">
      ・ 默认打开的是<b>时间轴视图</b>：横轴是<b>秒</b>（m:ss），每个音是一条<b>不同长度的音符条</b>，不再是一个个十六分格。<br>
      ・ <b>拖动音符条</b>=改起点+上下改音高；<b>拖右边缘</b>=改时值；<b>双击空白行</b>=加音；<b>Delete</b>=删除；<b>Shift/框选</b>=多选；<b>Ctrl+C / Ctrl+V</b>=复制粘贴。<br>
      ・ 工具栏可开 <b>吸附 1/16</b>（默认关：可任意时间/任意时长放置，节奏不受网格限制）、缩放/适配、跟随。<br>
      ・ 点<b>秒标尺</b>或空白处定位播放头；播放时播放头按音频时间推进，<b>Ctrl+滚轮</b>缩放、<b>Shift+滚轮</b>横向滚动。<br>
      ・ 顶部<b>切换旧版网格</b>可随时回到原来的小节/格子编辑器（旧版功能全部保留）。<br>
    </div>

    <div class="h2">③b 旧版网格编辑器（保留，可切回）</div>
    <div class="small" style="line-height:1.9">
      ・ 旋律轨按音阶度数分行（转调自动跟随），鼓组 8 行合成鼓；点行名可试听。<br>
      ・ <span style="color:var(--acc)">左键拖拽</span>画音符（从亮格拖=擦除）· <b>右键</b>打开音符菜单（♯ 升 / ♭ 降 / ♮ 还原 / ✕ 擦除 / ↩ 撤销）· <b>Shift+单击亮音</b>=切重音/普通。<br>
      ・ <b>加升降号</b>：点中一个音符格，<kbd>Shift+↑</kbd> 升半音、<kbd>Shift+↓</kbd> 降半音；再按反方向=还原成自然音（♮）。<b>先框选一段</b>再按，则整段一起改。<br>
      ・ <b>右键音符</b>=弹出菜单：♯ 升半音 / ♭ 降半音 / ♮ 还原 / ✕ 擦除音符 / ↩ 撤销（擦除已收进菜单；左键从亮格拖、或橡皮工具仍是直接擦除）。<br>
      ・ <b>格子太小点不准？</b>Ctrl+滚轮 或点顶部 <b>−/100%/＋/⤢适配</b> 缩放（Ctrl±、Ctrl+0 复位）。<br>
      ・ <b>拍号</b>：顶部左侧可选 <b>4/4 · 3/4 · 2/4 · 6/8 · 5/4 · 7/8 · 12/8</b>；切换会按小节重排现有音符（Ctrl+Z 可撤销），标尺/节拍器/位置显示/WAV 与 MIDI 导出都会自动跟随。<br>
      ・ <b>${icon('music')} 节奏细分（连音）</b>：先用 ${icon('marquee')}/Shift <b>框选整数拍</b>（起点对齐步 0/4/8/12…），再到顶部量化按钮旁选 <b>2/3/4/5/6 连音</b> 并点「${icon('quaver')} 应用细分」——选区里每拍的起音会变成 N 个<b>等长精确时值</b>（各 1/N 拍，2/3/4/5/6 全部无浮点误差），MIDI 导出按真实比例（3 连音 = 160 tick）；选「还原为网格」可回到普通格子（可 Ctrl+Z）。轨道页侧栏「${icon('quaver')} 节奏细分」是同一功能。<br>
      ・ <b>${icon('marquee')} 选区工具</b>：<b>单击 = 只选 1 步</b>（一列；手抖几像素也算单击）；<b>按住拖动 = 框选多步</b>。<br>
      ・ <b>任意工具下按住 Shift 拖动</b> 也能框选（不必先切工具），状态条会显示范围与音符数。<br>
      ・ 选区只按「<b>哪条轨 + 哪几步</b>」算、<b>不含行范围</b>：该轨这几步的<b>所有行</b>都会高亮（浅黄底 + 整轨高的竖带；竖带只在你真的框了多步时才出现）。Esc 取消。<br>
      ・ <b>${icon('copy')} 复制 / ${icon('paste')} 粘贴（Ctrl+C / Ctrl+V）</b>：框选一段 → 复制 → 把<b>播放头</b>移到目标轨起点（或按住 <b>Alt</b> 单击目标格直接定位）→ 粘贴；越界自动加小节，旋律/鼓不能混贴。<br>
      ・ <b>${icon('target')} 量化</b>：选 1/8 / 1/4 网格与强度后点「吸附」。<b>没有选区=整首量化；先用 ${icon('marquee')}/Shift 框选一段=只量化那一段</b>。点吸附前会实时显示“预计移动 ~N 处”；完成后被移动/合并的音符会<b>闪绿</b>，结果条会说明“移动 N 处、去重合并 M 处”，可 Ctrl+Z 撤销。<br>
      ・ 顶部<b>进度条</b>点击/拖动可任意跳转；标尺也可拖动定位。<br>
      ・ <b>${icon('undo')} 撤销 / ${icon('redo')} 重做</b>（Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y）覆盖大部分操作。
    </div>

    <div class="h2">${icon('music')} 半音记号（♯ / ♭）</div>
    <div class="small" style="line-height:1.9">
      ・ 每个音符都可以带一个记号：<b>♯</b>=升半音、<b>♭</b>=降半音，音高按“该行自然音级 ±1 半音”计算。<br>
      ・ 有记号的格子在<b>右上角</b>显示 ♯ / ♭ 并带一圈淡淡的内描边；最近点中的那一格（焦点格）另有一圈主题色外环。<br>
      ・ 左侧行标签始终显示<b>基础音名</b>（如 C）；该行有记号时后面追加灰色小记号 ♯ / ♭ —— 具体是哪个格，看格子右上角。<br>
      ・ 记号<b>跟着音符一起走</b>：量化、复制/粘贴、节奏细分（连音↔网格）、切换拍号、缩小音域都不会丢；<br>
      ・ MIDI 导出/导入<b>保留音高</b>，但记谱可能变（MIDI 只存音高：D♭ 回来可能记作 C♯，听感完全一样）。
    </div>

    <div class="h2">④ 轨道与混音</div>
    <div class="small" style="line-height:1.9">
      ・ 每条轨：音量/声像/混响/延迟发送/静音/独奏；旋律轨可调音色、滤波、包络、音区（时间线上点音轨名即打开）。<br>
      ・ <b>S 独奏</b>只放选中轨；<b>AI 重写此轨</b>只重写当前轨，不碰其它声部。<br>
      ・ 右上 <b>${icon('faders')} EQ</b>：主输出低频/中频/高频 ±12dB，外加<b>砖墙限制器</b>（可开关）防削波。
    </div>

    <div class="h2">⑤ 演奏</div>
    <div class="small" style="line-height:1.9">
      ・ 底部钢琴<b>按住可左右滑动连奏、松手释放</b>；音域 <b>3 个八度</b>（默认 C4–C7，22 白键 + 15 黑键 = 37 键），键宽随窗口自适应。<br>
      ・ 电脑键盘：白键 <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> <kbd>F</kbd> <kbd>G</kbd> <kbd>H</kbd> <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd>；黑键 <kbd>W</kbd> <kbd>E</kbd> <kbd>T</kbd> <kbd>Y</kbd> <kbd>U</kbd> <kbd>O</kbd> <kbd>P</kbd>（覆盖当前起点起的一个多八度）。<br>
      ・ <b>切八度</b>：<kbd>Z</kbd> 降一整个八度、<kbd>X</kbd> 升一整个八度（也可点键盘上方的 −/＋ 按钮）；起点范围 <b>C2–C6</b>。<br>
      ・ 当前起点显示在键盘上方「八度」处（如 <b>C4</b>），每次切换状态条也会回显「键盘起点：C4」。<br>
      ・ <b>${icon('target')} 对准音区</b>把键盘起点对齐到所选旋律轨，方便跟弹；<kbd>R</kbd> 试听旋律轨上一个随机音符。
    </div>

    <div class="h2">${icon('keys')} 键盘全览</div>
    <div class="small" style="line-height:1.9">
      ・ 音域：<b>3 个八度</b>（默认 <b>C4 → C7</b>，37 键）；白键音名标在键上，窄窗口下只保留每个 C 的名字。<br>
      ・ 起点切换：<kbd>Z</kbd> 降 / <kbd>X</kbd> 升（各一整个八度），键盘整排与起点标签同步重建。<br>
      ・ 范围限制：起点只能落在 <b>C2 到 C6</b>；到边界再按会<b>停住</b>并提示「键盘起点已是 C6（上限 C6）」/「…C2（下限 C2）」。<br>
      ・ 与可视化页<b>共享同一套音频引擎</b>（都用 audio/engine.js + synth.js）：这里选中的音色/滤波/包络参数，两边听感一致。
    </div>

    <div class="h2">⑥ ${icon('palette')} 音乐可视化（独立页面）</div>
    <div class="small" style="line-height:1.9">
      ・ 入口：菜单「${icon('chart')} 可视化」（会把当前工程复制到独立页面），或直接在那边点「${icon('contrast')} 生成封面」。<br>
      ・ 数据来源与主应用<b>完全相同</b>（同一份工程 / 同一个 localStorage 渠道），两边随时可来回切换，互不影响；<b>♯/♭ 升降号也会一起带过去</b>（音高分析与指纹/卡片上的音高分布都按实际音高算）。
    </div>

    <div class="helpLine"><span style="color:var(--acc)">8 个实时渲染器</span><span>（顶栏下拉切换，参数在底部）</span></div>
    <div class="small" style="line-height:1.8;padding-left:12px">
      ・<b>实时波形</b>：经典时域波形，灵敏度 / 中线 / 线宽可调<br>
      ・<b>频谱瀑布</b>：彩虹热力图，频率随时间流动（历史时长 / 配色 / 锐化）<br>
      ・<b>心电图</b>：跟节拍跳动的 QRS 波，可显示心率<br>
      ・<b>雷达图</b>：频段与质心的多轴对比，带历史轨迹<br>
      ・<b>径向频谱</b>：圆形频谱环，扇形数 / 内半径 / 旋转可调<br>
      ・<b>粒子系统</b>：全屏星点，每拍点亮（密度 / 粒子大小 / 漂浮速度）<br>
      ・<b>跳动波形</b>：基线随节拍弹跳，幅度 / 弹跳力可调<br>
      ・<b>3D 频谱森林</b>：可拖拽旋转的 3D 山脉（频段数 / 历史深度 / 透视强度）
    </div>

    <div class="helpLine"><span style="color:var(--acc)">3 种图片生成器</span><span>（「生成封面」弹窗内切换）</span></div>
    <div class="small" style="line-height:1.8;padding-left:12px">
      ・<b>专辑封面</b>：3 种风格（同心声纹 / 能量砖阵 / 波形缎带），800×800，可换种子 / 曲名<br>
      ・<b>音乐指纹</b>：长条图 1920×400，含缩略频谱 + 能量曲线 + 音高分布<br>
      ・<b>分享卡片</b>：社交图 1200×630，含波形 + 关键数据（BPM / 调式 / 音符数）+ 链接
    </div>

    <div class="helpLine"><span style="color:var(--acc)">使用提示</span><span>（都在同一页内，不需要联网）</span></div>
    <div class="small" style="line-height:1.8;padding-left:12px">
      ・ 首次点「生成封面」会<b>自动分析整曲</b>：7 分钟以内的曲子约 10–30 秒，期间可用顶栏「取消」中止。<br>
      ・ 所有图片支持 <b>2× 高清导出</b>（下载按钮右侧的 ${icon('caret')} 选项菜单里勾选，或直接选「以 2× 分辨率下载」）。<br>
      ・ <b>渲染长度</b>在顶栏齿轮菜单里调（30 / 60 / 90 秒 / 全曲）：预览用 30 秒最快，分析整首前会自动补全曲渲染。<br>
      ・ 参数面板只常驻常用项，其余收在「<b>更多参数 (N)</b>」里（全部参数都保留，展开状态会记住）。<br>
      ・ <kbd>F</kbd> 切换帧率显示；帧率连续偏低时会自动浮现提醒。
    </div>

    <div class="h2">⑦ 保存 / 作品库 / 分享</div>
    <div class="small" style="line-height:1.9">
      ・ 菜单：导出工程(JSON)/导入、导出 <b>WAV / MIDI</b>、快速保存(Ctrl+S)；工程自动存档。<br>
      ・ 侧栏「<b>${icon('books')} 作品库</b>」：把编好的曲子命名保存到浏览器，随时载入/复制/删除。<br>
      ・ 菜单「复制分享链接」：<b>自动压缩</b>，别人打开链接即可还原整首工程。<br>
      ・ <b>${icon('palette')} 可视化页与主应用共享同一份工程数据</b>：主应用里改了曲子，菜单「可视化」再进一次就是最新的（那一步会把工程复制过去）。
    </div>

    <div class="h2">⑧ 快捷键一览</div>
    <div class="helpLine"><kbd>空格</kbd><span>播放 / 停止</span></div>
    <div class="helpLine"><kbd>C</kbd><span>清空当前选中音轨</span></div>
    <div class="helpLine"><kbd>Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y</kbd><span>撤销 / 重做</span></div>
    <div class="helpLine"><kbd>Ctrl+C / Ctrl+V</kbd><span>复制选区 / 粘贴</span></div>
    <div class="helpLine"><kbd>Shift+拖动 / ${icon('marquee')} 选区</kbd><span>框选一段（用于 复制 或 区域量化）</span></div>
    <div class="helpLine"><kbd>Shift+单击亮音</kbd><span>切 重音/普通 力度</span></div>
    <div class="helpLine"><kbd>Alt+单击格子</kbd><span>把该格定为“粘贴起点”</span></div>
    <div class="helpLine"><kbd>Shift+↑</kbd><span>升半音（♯）：点中音符格后按；框选后按=整段一起升</span></div>
    <div class="helpLine"><kbd>Shift+↓</kbd><span>降半音（♭）：反方向再按一次=还原成自然音</span></div>
    <div class="helpLine"><kbd>Z</kbd><span>钢琴键盘起点降一个八度（范围 C2–C6）</span></div>
    <div class="helpLine"><kbd>X</kbd><span>钢琴键盘起点升一个八度（范围 C2–C6）</span></div>
    <div class="helpLine"><kbd>R</kbd><span>试听选中旋律轨上的一个随机音符</span></div>
    <div class="helpLine"><kbd>Ctrl+滚轮 / Ctrl± / Ctrl+0</kbd><span>时间线缩放 / 复位</span></div>
    <div class="helpLine"><kbd>Esc</kbd><span>取消框选 / 关菜单 / 关弹窗</span></div>
    <div class="helpLine"><kbd>Ctrl+S</kbd><span>快速保存</span></div>
    <div class="helpLine"><kbd>F</kbd><span>可视化页：切换帧率显示（帧率偏低时会自动出现）</span></div>
    <div class="helpLine"><kbd>Tab</kbd><span>全站键盘导航（Tab 前进 / Shift+Tab 后退，聚焦处有蓝色外环）</span></div>
    <div style="height:1px;background:var(--line);margin:12px 0"></div>
    <div class="small" style="color:var(--dim)">小贴士：量化后看不懂？被移动的音会闪绿确认；不满意直接 Ctrl+Z。AI 高潮偶发六度/八度跳跃与模进，不满意可「换随机种子」。</div>
    ${sponsorBlock()}
    <div style="margin-top:14px;text-align:right"><button class="btn acc" id="helpClose">开始创作 ${icon('music')}</button></div>`;
  /* 弹窗结构（批 C 第二部分：动效需要的两个 class 加在这里，id/class 命名不变）：
     .modal-overlay = 遮罩（420ms 淡入），.modal-card = 卡片（延迟 60ms + scale(.94) 淡入）→ 分层感。
     样式全部在 css/layout.css，JS 里不再写内联样式（否则动效没法用 token 统一管）。 */
  const ov=el('div','',`<div class="modal-overlay">
    <div class="modal-card" role="dialog" aria-modal="true" aria-label="使用教程">${content}</div>
  </div>`);
  document.body.appendChild(ov);
  /* 关闭（批 C 第四部分）：先播 200ms 淡出再移除；用 animationend 收尾而不是定时器。
     降级：reduced-motion 或浏览器不支持动画时 animationName 为 none → 直接移除（行为与以前完全一致）。 */
  let closing=false;
  const close=()=>{
    if(closing)return;
    const scrim=ov.firstElementChild;
    let animated=false;
    try{ animated=!!(scrim&&getComputedStyle(scrim).animationName&&getComputedStyle(scrim).animationName!=='none') }catch(e){}
    if(!animated){ ov.remove(); return }
    closing=true;
    scrim.classList.add('closing');
    scrim.addEventListener('animationend',()=>ov.remove(),{once:true});
    /* 兜底：万一动画被打断（例如标签页切走）也不会留一个关不掉的弹窗 */
    setTimeout(()=>{ if(ov.parentNode)ov.remove() },600);
  };
  ov.querySelector('#helpClose').addEventListener('click',close);
  ov.addEventListener('click',e=>{if(e.target===ov.firstElementChild)close()});
  const esc=e=>{if(e.key==='Escape'){close();document.removeEventListener('keydown',esc)}};
  document.addEventListener('keydown',esc);
}
export function bindExtras(){
  bindPiano(); // 钢琴键盘绑定（原 bindExtras 头部，实现在 ui/piano.js）
  UI.fileIn.addEventListener('change',onFileImport);
  $('#midiFileIn').addEventListener('change',e=>{const f=e.target.files[0];if(f)importMidiUI(f);e.target.value='';});
  $('#demoBtn').addEventListener('click',()=>{
    beginEdit();
    /* proj 是 state.js 的 ES module 导出绑定（只读），这里必须走 setProj()：
       直接 `proj=…` 会抛 TypeError: Assignment to constant variable，
       示例工程按钮因此一直点不动（且只留一行错误、看不出原因）。 */
    const p=demoProject();p.steps=32;
    setProj(p);
    ensurePatSizes();afterLoad();commitEdit();
    toast('已载入示例工程','ok','clapper');
  });
  // 撤销 / 重做 + 复制/粘贴快捷键（在输入框/下拉里时让给文本编辑）
  document.addEventListener('keydown',e=>{
    if(!(e.ctrlKey||e.metaKey))return;
    const k=e.key.toLowerCase();
    if(k==='z'){e.preventDefault();if(e.shiftKey)doRedo();else doUndo()}
    else if(k==='y'){e.preventDefault();doRedo()}
    else if(k==='c'||k==='v'){
      const tag=(e.target&&e.target.tagName||'').toLowerCase();
      if(tag==='input'||tag==='select'||tag==='textarea')return; // 文本编辑优先
      if(hooks.view && hooks.view.active && hooks.view.active()) return; // 新版时间轴自己处理复制/粘贴
      e.preventDefault();
      if(k==='c')copyRegion();else pasteRegion();
    }
    else if(k==='='||k==='+'||k==='-'||k==='0'){
      const tag=(e.target&&e.target.tagName||'').toLowerCase();
      if(tag==='input'||tag==='select'||tag==='textarea')return;
      e.preventDefault();
      if(k==='-')zoomAround(uiZoom/1.25);
      else if(k==='0')zoomAround(1);
      else zoomAround(uiZoom*1.25);
    }
  });
  refreshUndoUI();
  // Ctrl+S：立即保存（含一份历史快照），与浏览器"保存网页"冲突所以 preventDefault
  document.addEventListener('keydown',e=>{
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();quickSave()}
  });
}

/* 自注册（STEP 6c 收敛）：sidebar 的删除按钮经 hooks.toolbar 反向调用；
   setPosStatus 一并挂上，供 timeline.js（升降号回显）反向调用——toolbar 已 import timeline，不能再反向 import。
   libSave / setTab / showHistory：供顶栏「保存 ▾」菜单跳进侧栏作品库与历史版本（sidebar 已 import toolbar，不能反向 import）。 */
hooks.toolbar={delTrack,addTrack,clearAll,humanizeAll,clearSelTrack,setPosStatus,
  libSave:(name)=>hooks.sidebar?.libSave?.(name),
  setTab:(t)=>hooks.sidebar?.setTab?.(t),
  showHistory:()=>hooks.sidebar?.showHistory?.()};
/* 载入工程后的统一刷新（io/project 经 hooks.afterLoad 反向调用） */
export function afterProjectLoad(){ structural(true);buildKeyBar();syncAllUI();renderInspector();relabelRows(); setPosStatus('就绪'); }
