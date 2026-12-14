/* [main.js] 入口：只做编排——import / 顶层错误监听 / hooks 注入 / boot()；不含业务逻辑定义 */
import { showErr, toast, grabUI, hooks } from './core/util.js';
import { proj, setProj, demoProject } from './core/state.js';
import { bindTheme } from './ui/theme.js';
import { vizLoop } from './ui/viz.js';
import { renderPiano } from './ui/piano.js';
import { visLoop } from './ui/seek.js';
import { bindTopControls, bindExtras, syncAllUI, buildKeyBar, syncBpmUI, afterProjectLoad, showHelp } from './ui/toolbar.js';
import { setTab, renderInspector } from './ui/sidebar.js';
import { structural, paintAll, relabelRows } from './ui/timeline.js';
import { beginEdit, commitEdit, refreshUndoUI, markDirtyUI, loadAutosave, installAutosaveGuards, autosaveNow, flushAutosave } from './io/project.js';
import { loadShareFromHash } from './io/share.js';
import { bindVizLink } from './ui/vizlink.js';
import { bindSponsor } from './ui/sponsor.js';
import { initDaw } from './ui/daw.js';

/* 顶层错误上报（原 index.html 顶层） */
window.addEventListener('error',e=>showErr(e.message||'未知错误'));
window.addEventListener('unhandledrejection',e=>{const r=e.reason;showErr('Promise: '+(r&&r.message?r.message:String(r)))});

/* hooks 注入：反向依赖槽（hooks.seek / hooks.toolbar 由对应 ui 模块顶层自注册） */
hooks.inspector={render:renderInspector,selectTab:setTab};        // timeline → sidebar
hooks.ui={structural,paintAll,buildKeyBar,syncBpmUI,markDirtyUI}; // ai / io/midi → timeline
hooks.undo={beginEdit,commitEdit};                               // ai → io/project
hooks.afterLoad=afterProjectLoad;                                // io/project → ui（实现在 ui/toolbar.js）
/* 自动保存：关页/切后台强制落盘 + 20s 兜底比对（覆盖"某条编辑路径忘了 markDirtyUI"的情况） */
installAutosaveGuards();
hooks.save={now:autosaveNow,flush:flushAutosave};                // 其它模块需要立即落盘时用

/* =========================================================================
   批 C 第四部分：数字 tick（值变化时上滑淡入）
   用 MutationObserver 挂在 4 个显示元素上，**不改任何写入方**（#posMain 在 ui/seek.js、
   #seekLbl 在 ui/seek.js、#bpmNum 在 ui/toolbar.js、#posSub 在 ui/toolbar.js 与 audio/engine.js）。
   · 只在"文本真的变了"时触发：写同样的字符串也是替换文本节点（也会产生 mutation），所以这里比对缓存值；
   · 连续变化用 .numTick / .numTickAlt 交替重播（animation-name 变化即重播），不需要强制回流；
   · 播放中 #posMain 每步变一次（约 8 次/秒）是合理的，量级很小；#seekLbl 是秒级文本，约 1 次/秒。
   ========================================================================= */
const TICK_IDS=['posMain','bpmNum','seekLbl','posSub'];
function tickText(el){
  if(!el)return;
  const on=el.classList.contains('numTick');
  el.classList.remove('numTick','numTickAlt');
  el.classList.add(on?'numTickAlt':'numTick');
}
function bindNumberTicks(){
  if(typeof MutationObserver!=='function')return;
  const last=new WeakMap();
  const obs=new MutationObserver(muts=>{
    const seen=new Set();
    for(const m of muts){
      const el=(m.target.nodeType===1)?m.target:m.target.parentElement;
      if(!el||seen.has(el))continue;
      seen.add(el);
      const txt=(el.textContent||'').trim();
      if(last.get(el)===txt)continue;        // 文本没变 → 不播（写入方常常重复赋同一个值）
      last.set(el,txt);
      tickText(el);
    }
  });
  for(const id of TICK_IDS){
    const el=document.getElementById(id);
    if(el)obs.observe(el,{childList:true,characterData:true,subtree:true});
  }
}

async function boot(){
  /* a) 读取上次选择的主题（缺省 studio） */
  let th='studio';
  try{th=localStorage.getItem('mpTheme')||'studio'}catch(e){}
  document.documentElement.dataset.theme=th;
  grabUI();
  bindTopControls();
  bindTheme();
  bindExtras();
  bindVizLink();
  bindSponsor();      // 未配置 <meta name="afdian-url"> 时自动不插入任何 DOM
  renderPiano();
  initDaw();          // 新版时间轴（默认）：注册 hooks.view/绑定交互；旧网格 DOM 切回时再建
  const demo=(location.hash==='#demo'); // #demo：跳过存档/分享链接，强制载入示例工程
  let had=false,shared=false;
  if(demo){setProj(demoProject());proj.steps=32;had=true}
  else{
    try{shared=await loadShareFromHash()}catch(e){}
    if(shared){had=true}
    else had=loadAutosave();
    if(!had){setProj(demoProject());proj.steps=32}
  }
  syncAllUI();
  /* 让“正在载入工程…”先绘出一帧，再做可能几秒的同步建 DOM（100+ 小节存档尤其明显） */
  await new Promise(r=>requestAnimationFrame(()=>r()));
  structural(true);
  relabelRows(); // 行名刷新：原版漏调用 relabelRows，首次 boot 后左侧音名可能残留旧调式
  renderInspector();
  visLoop();
  vizLoop();
  refreshUndoUI();
  bindNumberTicks();          // 批 C 第四部分：位置/时间/BPM/状态 的数字 tick（值变了才播）
  if(demo){toast('已载入示例工程','ok','clapper')}
  else if(shared){toast('已载入分享链接中的工程','ok','link')}
  else if(!had){toast('欢迎！点右侧「AI 一键成曲」立刻生成一首歌','ok','sparkle')}
  else toast('已载入上次的工程','ok');
  // 首次使用：自动弹出图文教程（之后不再打扰，可随时从菜单重看）
  if(!had){
    let shown=false;
    try{shown=!!localStorage.getItem('mpIntroShown')}catch(e){}
    if(!shown){
      try{localStorage.setItem('mpIntroShown','1')}catch(e){}
      setTimeout(()=>{try{showHelp()}catch(e){}},700);
    }
  }
  /* 启动即落一份**会话基线**：keep:true 表示"本次打开时的样子"，不会被后续编辑合并覆盖，
     新会话开头就把工程改坏也能回到这里。刻意**不传 forceArchive** ——
     反复刷新时基线会被合并更新（而不是每次刷新堆一份），但永远保得住内容。 */
  try{ autosaveNow({keep:true}) }catch(e){}
}

function finishBoot(){
  window.__bootOk = true;
  try{ clearTimeout(window.__bootWatch) }catch(e){}
  const o=document.getElementById('bootOverlay'); if(o) o.hidden=true;
  const f=document.getElementById('bootFail'); if(f) f.hidden=true;
}
boot().then(finishBoot).catch(err=>{
  const o=document.getElementById('bootOverlay'); if(o) o.hidden=true;
  const f=document.getElementById('bootFail'); if(f) f.hidden=false;
  const m=document.getElementById('bootFailMsg');
  if(m) m.textContent=(err&&err.stack)?String(err.stack).slice(0,1500):String(err);
  try{ console.error('[boot]',err) }catch(e){}
  try{ showErr('启动失败：'+(err&&err.message||err)) }catch(e){}
});
