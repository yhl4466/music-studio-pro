/* [timeline.js] source: Pro.html 1679-2134, 2135-2142, 2148-2299, 2827-2912, 3230-3396, 3423-3428, 4721-4722
   （时间线渲染/缓存/画格/选区/节奏细分/量化/缩放；find 见 STEP 0 计划） */
import { proj, uiZoom, setUiZoom, uiTab, selTrack, stepsPerQuarter, stepsPerBeat, meterN, meterD, SPB, beatSteps, stepWidth, effStepWidth, ensurePatSizes, pruneTrackPrec, patRows, allocPat, rowMidi, rowMidiAt, actx, A, MAX_BARS, ZOOM_MIN, CELL_MIN_PX, FIT_MIN_LONG } from '../core/state.js';
import { KIT, MEL_ROWS, NOTE_NAMES, ROLES, noteNameOf, trackRows, octRowsOf, PREC_U_PER_STEP, accOf, setAcc } from '../core/theory.js';
import { $, $$, el, clamp, toast, icon, debounce, UI, hooks } from '../core/util.js';
import { KIT_COLORS, drumVoice } from '../audio/drum.js';
import { auditionTrack } from '../audio/synth.js';
import { ensureAudio, setGate } from '../audio/master.js';
import { Play, rebuildEvents } from '../audio/engine.js';
import { beginEdit, commitEdit, markDirtyUI, doUndo, undoH } from '../io/project.js';

/* 把一个 #rrggbb 颜色压暗到"与白底对比度 ≥ target"的最亮版本。
   用途：给浅色（cream）主题提供预压暗的轨道色，避免运行时用 filter / 渐变（都更贵，见调用处注释）。
   ⚠ 为什么不是"固定乘一个系数"：固定系数对**很亮的颜色**不够。实测 #f6f1d5（奶白，通鼓）
   乘 0.68 后与白底对比度只有 2.51，低于 WCAG 非文本元素要求的 3.0。
   改成"按目标对比度反解系数"，每个颜色各自求解：奶白需要 0.579，而紫色只需 0.777 ——
   这样既保证达标，又最大化保留原色（色差比固定系数和渐变方案都好）。
   对比度(白底) = 1.05 / (L + 0.05)，随系数减小而单调升高，所以用二分求"满足 ≥target 的最大 k"。
   非 #rrggbb 形式（如 rgb(...) / 变量名）原样返回 —— 宁可不压暗，也不能把颜色写坏成透明。 */
function relLum(rgb){
  const s=rgb.map(v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)});
  return 0.2126*s[0]+0.7152*s[1]+0.0722*s[2];
}
function darkenToContrast(hex,target){
  const h=String(hex==null?'':hex).trim().replace(/^#/,'');
  if(!/^[0-9a-fA-F]{6}$/.test(h))return hex;      // 非 6 位 hex：原样返回（安全退化）
  const c=[0,2,4].map(i=>parseInt(h.slice(i,i+2),16));
  let lo=0,hi=1;
  for(let i=0;i<24;i++){                          // 24 次足够收敛到 1/2^24，只在建行时跑
    const k=(lo+hi)/2;
    if(1.05/(relLum(c.map(v=>v*k))+0.05)>=target)lo=k;else hi=k;
  }
  let out='#';
  for(let i=0;i<3;i++){
    const v=Math.max(0,Math.min(255,Math.round(c[i]*lo)));
    out+=v.toString(16).padStart(2,'0');
  }
  return out;
}

/* 把池内一个格子从步 so 挪到步 sn：同步 cols/cells 索引（O(1)，避免整体重建） */
function reindexMove(c,ti,r,cell,so,sn){
  const tm=c.cells&&c.cells[ti];
  if(tm&&tm[r]){
    if(so>=0&&so<tm[r].length&&tm[r][so]===cell)tm[r][so]=undefined;
    if(sn>=0&&sn<tm[r].length)tm[r][sn]=cell;
  }
  const cols=c.cols&&c.cols[ti];
  if(cols){
    if(so>=0&&so<cols.length&&cols[so]){
      const a=cols[so],k=a.indexOf(cell);
      if(k>=0)a.splice(k,1);
    }
    if(sn>=0&&sn<cols.length)cols[sn].push(cell);
  }
}
/* 窗口整体滑动 k 列：**在 .pc 之间搬移 DOM 节点**（.lab 与偏移占位元素永不移动）
   右侧：最左 k 列搬到队尾；左侧：最右 k 列插到队首。槽位顺序 = DOM 顺序。 */
function rotateWindow(k){
  const c=proj._uiCache;if(!c||!c.win||!c.poolRows)return;
  k=Math.trunc(k)||0;
  const n=c.win.n,from=c.win.from;
  if(!k||Math.abs(k)>=n){resetWindow(from+k,n);return}
  const kk=Math.abs(k),right=k>0;
  /* 批量重贴的共用上下文：本帧点亮的列 + 每轨有没有升降号（见 applyCell 的说明） */
  proj.tracks.forEach((t,ti)=>{
    const rows=patRows(t);
    const ctx={accNo:!trackHasAcc(t)};
    const rowEls=c.poolRowEls[ti]||[];
    for(let r=0;r<rows;r++){
      const pool=c.poolRows[ti]&&c.poolRows[ti][r];
      const row=rowEls[r];
      if(!pool||!row)continue;
      if(right){
        const moved=pool.splice(0,kk);
        for(const cell of moved)row.appendChild(cell); // 只搬 .pc，偏移占位元素留在原处
        pool.push.apply(pool,moved);
        for(let i=0;i<moved.length;i++){
          const so=from+i,sn=from+n+i;
          reindexMove(c,ti,r,moved[i],so,sn);tagCell(moved[i],ti,r,sn,ctx);
        }
      }else{
        const moved=pool.splice(n-kk,kk);
        const anchor=pool[0]||null;
        for(let i=0;i<moved.length;i++)row.insertBefore(moved[i],anchor); // 插到队首（占位元素之后）
        pool.unshift.apply(pool,moved);
        for(let i=0;i<moved.length;i++){
          const so=from+n-kk+i,sn=from-kk+i;
          reindexMove(c,ti,r,moved[i],so,sn);tagCell(moved[i],ti,r,sn,ctx);
        }
      }
    }
  });
  const ruler=UI.ruler;
  if(ruler&&c.rulerCells){
    const pool=c.rulerCells;
    if(right){
      const moved=pool.splice(0,kk);
      for(const cell of moved)ruler.appendChild(cell);
      pool.push.apply(pool,moved);
      for(let i=0;i<moved.length;i++)tagRulerCell(moved[i],from+n+i);
    }else{
      const moved=pool.splice(n-kk,kk);
      const anchor=pool[0]||null;
      for(let i=0;i<moved.length;i++)ruler.insertBefore(moved[i],anchor);
      pool.unshift.apply(pool,moved);
      for(let i=0;i<moved.length;i++)tagRulerCell(moved[i],from-kk+i);
    }
  }
  c.win.from=from+k;
  setPoolVars(c.win.from,n); // 单点写入：83 行模板不再逐个重写
}
/* 大跨度跳转：不搬节点，只把池内每个格子重新贴到新窗口的步号上 */
function resetWindow(from,n){
  const c=proj._uiCache;if(!c||!c.poolRows)return;
  proj.tracks.forEach((t,ti)=>{
    const rows=patRows(t);
    const ctx={accNo:!trackHasAcc(t)};
    for(let r=0;r<rows;r++){
      const pool=c.poolRows[ti]&&c.poolRows[ti][r];
      if(!pool)continue;
      for(let i=0;i<pool.length;i++)tagCell(pool[i],ti,r,from+i,ctx);
    }
  });
  const ruler=UI.ruler;
  if(ruler&&c.rulerCells)for(let i=0;i<c.rulerCells.length;i++)tagRulerCell(c.rulerCells[i],from+i);
  setWindowIndex(c,from,n);
  setPoolVars(from,n);
}
/* 池列数变化（视口宽/缩放变化）：只增删 .pc/.rs 节点，tgroup/thead/lab 结构完全不动、min-width 不动 */
function reshapePool(n){
  const c=proj._uiCache;
  if(!c||!c.win||!c.poolRows)return false;
  /* 这一版的格宽（缩放会先落到 c.win.cw 再调用本函数，所以以缓存值为准） */
  const cw=c.win.cw||effStepWidth()||CELL_MIN_PX;
  /* 视口宽走缓存：本函数在扫描/搬移大量格子之后才调用，此时再读 clientWidth
     会强制把整棵时间线重新布局一遍（就是"未响应"的来源）。真正需要重新量的时机
     只有 window.resize 与曲长/结构重建，由那两个入口显式刷新缓存。 */
  c.win.viewW=measuredViewW();
  let from=windowFrom(n,c.win.viewW);
  /* 缩放专用快路径：池列数与窗口起点都没变，只是格子变宽/变窄 ——
     槽位顺序完全没动，重贴每个格子的步号是纯浪费（O(格子数) 的 JS 循环，结果与原样相同）。
     直接跳到收尾，省掉每次缩放一次的整池重贴。 */
  const firstPool=c.poolRows[0]&&c.poolRows[0][0];
  if(n===c.win.n&&from===c.win.from&&firstPool&&firstPool.length===n){
    if(UI.ruler&&c.rulerCells){
      const bs=c.rulerCells;
      for(let i=0;i<bs.length;i++)if(bs[i]._s!==from+i)tagRulerCell(bs[i],from+i);
    }
    c.win.n=n;c.win.cw=cw;
    setWindowIndex(c,from,n);
    setPoolVars(from,n,cw);
    try{paintRegionUI()}catch(e){}
    try{markRhythmUI()}catch(e){}
    try{hooks.seek?.updateSeekUI?.(Play.step)}catch(e){}
    return true;
  }
  proj.tracks.forEach((t,ti)=>{
    const rows=patRows(t);
    for(let r=0;r<rows;r++){
      const pool=c.poolRows[ti]&&c.poolRows[ti][r];
      const row=(c.poolRowEls[ti]||[])[r];
      if(!pool||!row)continue;
      if(n>pool.length){ // 增列：新格子追加到行尾（.lab 与偏移占位元素始终在最前，不动）
        for(let i=pool.length;i<n;i++){
          const cell=makeCell(ti,r,from+i);
          pool.push(cell);row.appendChild(cell);
        }
      }else if(n<pool.length){ // 减列：从队尾回收节点
        const drop=pool.splice(n,pool.length-n);
        drop.forEach(cell=>{try{cell.remove()}catch(e){}});
      }else{
        for(let i=0;i<pool.length;i++){ // 列数不变但起点可能变
          if(pool[i]._s!==from+i)tagCell(pool[i],ti,r,from+i);
        }
      }
    }
  });
  const ruler=UI.ruler;
  if(ruler&&c.rulerCells){
    if(n>c.rulerCells.length){
      for(let i=c.rulerCells.length;i<n;i++){
        const cell=el('div',rulerCls(from+i));
        cell._s=from+i;
        c.rulerCells.push(cell);ruler.appendChild(cell);
      }
    }else if(n<c.rulerCells.length){
      const drop=c.rulerCells.splice(n,c.rulerCells.length-n);
      drop.forEach(cell=>{try{cell.remove()}catch(e){}});
    }
    /* ② 编号基准统一：增/减列之后按“新窗口起点”整体重标一次。
       原来只给新追加的格子按 from+i 赋值，而 from 是“新窗口起点”、i 却从旧长度起算 →
       两套基准混用会把格子标到工程范围之外（实测出现过 s=295 > 总步数 288）。 */
    for(let i=0;i<c.rulerCells.length;i++)tagRulerCell(c.rulerCells[i],from+i);
  }
  c.win.n=n;c.win.cw=cw;c.win.viewW=measuredViewW();
  setWindowIndex(c,from,n);
  setPoolVars(from,n,cw);
  try{paintRegionUI()}catch(e){}
  try{markRhythmUI()}catch(e){}
  try{hooks.seek?.updateSeekUI?.(Play.step)}catch(e){}
  return true;
}
/* 缩放：只重塑池 + 重贴格宽（不再整体重建 trackList），并保持播放头的视觉锚点 */
function applyZoomCw(){
  const c=proj._uiCache,tl=tlEl();
  if(!c||!c.win)return false;
  const cwOld=c.win.cw||effStepWidth();
  const anchor=cwOld?((tl&&tl.scrollLeft?tl.scrollLeft:0)/cwOld):0;
  const cwNew=effStepWidth()||CELL_MIN_PX;
  /* 缩放：格宽变了，但视口宽没变 —— 用缓存值，别在这里读 clientWidth（换一次缩放一次重排） */
  const n=poolColsFor(measuredViewW(),cwNew);
  c.win.cw=cwNew;
  if(!reshapePool(n))return false;
  if(tl)tl.scrollLeft=Math.max(0,Math.round(anchor*cwNew));
  syncWindowNow(true);
  return true;
}
/* 标尺格的 class（唯一拼法）：全量重建 renderRuler、增量复用 tagRulerCell、池增列 reshapePool 三处共用。
   注意不能改用 stepClass()：它给 .pc 用，普通档返回空串（'.pc' 的竖线是无条件 border、不靠 plain），
   标尺的普通档必须显式带 plain，否则 CSS `.ruler .rs.plain{border-right:…}` 不命中 → 标尺竖线消失。
   小节号的"居中位移"（原来由 CSS calc(var(--cw)/-2 + 2px) 算）在这里直接写成 px 变量：
   小节号只有几十个，逐格写比让整棵时间线为 --cw 重算便宜得多。 */
function rulerCls(s){return 'rs '+(s%SPB()===0?'bar':(s%beatSteps()===0?'beat':'plain'))}
function barTxPx(){return (-(effStepWidth()||CELL_MIN_PX)/2+2)+'px'}
function tagRulerCell(cell,s){
  cell.dataset.s=s;
  cell.className=rulerCls(s);
  if(s%SPB()===0){
    cell.innerHTML='<span style="--barTx:'+barTxPx()+'">'+(s/SPB()+1)+'</span>';
  }else if(cell.firstChild){
    cell.textContent='';
  }
}
export function syncWindowNow(force){
  if(!VIRTUAL)return;
  const c=proj._uiCache;
  if(!c||!c.win||!c.win.n)return;
  const cw=effStepWidth()||CELL_MIN_PX;
  if(c.win.cw!==cw){applyZoomCw();return}       // 格子宽度变了（缩放）→ 只重塑池，不重建结构
  const n=poolCols();
  if(c.win.n!==n){                              // 池列数变化（真实 resize，带滞回）→ 只增删格子
    if(!reshapePool(n)){structural(true);return}
  }
  const nf=windowFrom(n,c.win.viewW||0);
  if(!force&&nf===c.win.from)return;
  const d=nf-c.win.from;
  if(Math.abs(d)<=Math.floor(n/2))rotateWindow(d); // 小跨度：order 复用池（零节点搬移）
  else resetWindow(nf,n);                          // 大跨度（拖滚动条/跳转）：原地重贴步号
  c.win.from=nf;c.win.n=n;c.win.cw=cw;
  if(!c.win.viewW)c.win.viewW=measuredViewW(true);   // 只有在完全没有值时才真量一次
  setPoolVars(nf,n);
  try{paintRegionUI()}catch(e){}
  // 格子状态已由 applyCell 增量重贴（含清旧 tribar 标记），这里只需按 prec 重贴细分标记
  try{markRhythmUI()}catch(e){}
  try{hooks.seek?.updateSeekUI?.(Play.step)}catch(e){}
}
/* =========================================================================
   行级可见性裁剪（长曲性能）
   -------------------------------------------------------------------------
   100+ 小节工程有 100+ 行，但垂直视口一次只看得到 ~35 行。视口外的行仍会参与
   滚动重绘；实测「7 轨 / 105 行 / 116 小节」滚动一帧耗时随可见行数线性增长
   （7 轨 121ms → 3 轨 57ms → 1 轨 29ms）。
   做法：把视口外的行 display:none，并用 .tgBody 的上下 padding 精确补回行高；
   滚动高度、行位置、命中测试都不变，只是不再绘制/布局它们。
   ========================================================================= */
const RC_BUFFER_ROWS=4;
let rowCull={c:null,lastTop:-1,raf:0,pending:false};
export function resetRowCull(){ rowCull.c=null; rowCull.lastTop=-1 }
function buildRowCull(){
  const tl=tlEl(); if(!tl) return null;
  const tlRect=tl.getBoundingClientRect();
  const base=tlRect.top-tl.scrollTop;
  const groups=[];
  $$('#trackList .tgroup').forEach(group=>{
    const body=group.querySelector('.tgBody');
    if(!body||body.children.length===0){ groups.push(null); return }
    const rows=Array.from(body.children).filter(x=>x.classList&&x.classList.contains('row'));
    if(!rows.length){ groups.push(null); return }
    const head=group.querySelector('.thead');
    const headH=head?head.getBoundingClientRect().height:34;
    const top=group.getBoundingClientRect().top-base;
    const arr=[]; let y=0;
    for(const el of rows){
      const h=el.getBoundingClientRect().height||24;
      arr.push({el,y,h});
      y+=h;
    }
    groups.push({top,headH,body,rows:arr,total:y});
  });
  return {viewH:tl.clientHeight||0,groups};
}
function cullRows(force){
  if(!proj._uiCache||!proj._uiCache.win)return;
  const tl=tlEl(); if(!tl)return;
  if(!rowCull.c||force) rowCull.c=buildRowCull();
  const c=rowCull.c; if(!c)return;
  const st=tl.scrollTop||0;
  if(!force&&Math.abs(st-rowCull.lastTop)<4)return;
  rowCull.lastTop=st;
  /* 视口高每次都读：cull 只在垂直滚动/重建时跑（不是每帧），一次布局读换来正确裁剪。
     缓存 clientHeight 会在首次布局未稳定时把 vh 记成整页高 → 一行都不裁。 */
  const vh=tl.clientHeight||0;
  const buf=RC_BUFFER_ROWS*24;
  for(const g of c.groups){
    if(!g)continue;
    const rel=st-g.top-g.headH-2;              /* 行内容区坐标（不含 body 的 2px 上内边距） */
    const lo=rel-buf,hi=rel+vh+buf;
    let first=-1,last=-1;
    for(let i=0;i<g.rows.length;i++){
      const r=g.rows[i];
      if(r.y+r.h>=lo&&r.y<=hi){ if(first<0)first=i; last=i }
    }
    /* 整组都在视口之外：全部隐藏（用空区间 first>last 表示），不能退回"显示前几行" */
    if(first<0){ first=g.rows.length; last=-1 }
    for(let i=0;i<g.rows.length;i++){
      const el=g.rows[i].el;
      const show=i>=first&&i<=last;
      const want=show?'':'none';
      if(el.style.display!==want)el.style.display=want;
    }
    const empty=first>last;
    const padTop=2+(empty?g.total:(first>0?g.rows[first].y:0));
    const padBottom=6+(empty?0:(last<g.rows.length-1?(g.total-(g.rows[last].y+g.rows[last].h)):0));
    const pt=padTop+'px',pb=padBottom+'px';
    if(g.body.style.paddingTop!==pt)g.body.style.paddingTop=pt;
    if(g.body.style.paddingBottom!==pb)g.body.style.paddingBottom=pb;
  }
}
function scheduleRowCull(force){
  if(force){ rowCull.c=null; rowCull.lastTop=-1; rowCull.pending=true }
  if(rowCull.raf)return;
  rowCull.raf=requestAnimationFrame(()=>{
    rowCull.raf=0;
    const f=!!rowCull.pending; rowCull.pending=false;
    try{cullRows(f)}catch(e){}
  });
}

let _winRaf=0,_winBound=false;
function bindWindowScroll(){
  if(_winBound||!VIRTUAL)return;
  const tl=tlEl();if(!tl)return;
  _winBound=true;
  /* 窗口同步的调度（B 方案）：原来用 `if(_winRaf) return;` 做“一帧一次”的闩锁 ——
     一旦那一帧的 rAF 回调被浏览器丢掉（页面不可见时 rAF 会被暂停、标签页被节流、合成器忙），
     闩锁就永远解不开，之后所有 scroll 同步都被吞掉：池停在旧范围 → 视口里那片没有 DOM 格子 →
     看上去就是“网格线整片消失”。改成 pending 标记 + 定时兜底，并且在跨度超过一屏时直接同步。 */
  let _winPending=false,_winTimer=0;
  const runSync=force=>{
    _winPending=false;
    if(_winRaf){try{cancelAnimationFrame(_winRaf)}catch(e){}_winRaf=0}
    if(_winTimer){clearTimeout(_winTimer);_winTimer=0}
    try{syncWindowNow(!!force)}catch(e){}
  };
  const kick=force=>{
    if(force){runSync(true);return}                    // 强制（resize / 曲长变化）：不排队，立刻同步
    const c=proj._uiCache;
    if(c&&c.win){                                      // 滚动跨度超过一屏（拖滚动条/跳转）→ 等一帧反而会先显示空白
      const cw=effStepWidth()||CELL_MIN_PX;
      const span=Math.abs(windowFrom(c.win.n,c.win.viewW||0)-c.win.from);
      if(span>c.win.n){runSync(false);return}
    }
    if(_winPending)return;                             // 同一帧内多次 scroll 合并成一次
    _winPending=true;
    _winRaf=requestAnimationFrame(()=>runSync(false));
    _winTimer=setTimeout(()=>{if(_winPending)runSync(false)},150); // 兜底：rAF 被丢/被暂停也能补上
  };
  tl.addEventListener('scroll',()=>{ kick(false); scheduleRowCull(false) },{passive:true});
  /* 真实 resize：这是"视口宽真的变了"的唯一入口 —— 在这里量一次并落盘缓存，
     之后 syncWindowNow / reshapePool / applyZoomCw 一路都读缓存，不再各自强制布局。 */
  window.addEventListener('resize',()=>{
    const m=measureLayoutMetrics(true);
    const c=proj._uiCache;
    if(c&&c.win)c.win.viewW=m.viewW;
    kick(true);
    scheduleRowCull(true);
  });
}
/* =========================================================================
   长曲虚拟滚动（FEAT-3a）：只渲染视口窗口内的列
   —— VIRTUAL=true ：.pc / .rs 按“窗口池”复用节点，长曲不再建十几万节点；
                    滚动用 requestAnimationFrame 合并，一帧最多一次窗口同步；
   —— VIRTUAL=false：回到旧的全量建格路径（一行常量即可回退）。
   ========================================================================= */
export const VIRTUAL=true;
/* 视口两侧各预留的“缓冲屏”倍数：池 = 视口可见列 × 该系数（再取整对齐），
   只跟“视口宽度”有关，**不跟曲长走**。 */
const WIN_SPAN=2;
/* 池列数硬上限：一行的 grid 轨道数 = poolN，而 layout 是 O(行数 × 轨道数)。
   实测 458 轨道/行（25k 元素）时，一次 --cw 变化或整片样式重算要 300–700ms；
   封顶到 256 后每行轨道数减半，DOM 元素数降到约 1.1 万，重排/重绘成本随之线性下降。 */
const POOL_MAX=256;
const poolMinColsFor=w=>Math.max(96,Math.ceil(w/CELL_MIN_PX)+2);
const WIN_SHIFT=16; // 每次窗口滑动的最小列数（块对齐，减少重排次数）
const POOL_W_TOL=24;// 视口宽变化小于该值视为滚动条抖动，不触发池重塑
function tlEl(){return document.getElementById('timeline')}
/* =========================================================================
   布局尺寸缓存 —— 这里是"浏览器未响应"的根因，改之前请先读完。

   读 tl.clientWidth / getComputedStyle(inner) 会**强制一次同步布局**（style + layout）。
   如果这个读取发生在"刚刚写过 DOM / 刚插过节点"之后，浏览器就必须把整棵 2 万元素的
   时间线重新布局一遍；每读一次就重算一次。

   实测（headless Edge 153 / 32 小节 2.2 万元素，CPU 自耗时采样）：
     · 点音轨头 ×3   → 5.1 s 主线程冻结，其中 measuredViewW 占 6.3%、getPropertyValue 占 8.1%
     · 点音轨头 ×10  → 13.7 s 冻结，measuredViewW 独占 30.8%、getPropertyValue 16.1%
     · zoomIn ×8     → 6.7 s 冻结（applyZoomCw 内部多次量宽 → 每次都是一次整片重排）
   这两个函数被 structural / renderTrackList / reshapePool / applyZoomCw 反复调用，
   于是"插节点 → 量宽 → 布局 → 插节点 → 量宽 → 布局"形成正反馈。

   约定：**尺寸只在"真的可能变了"的时候量一次，之后一律读缓存**
     · _viewW()      ：视口宽，只在 window.resize 与 structural() 开头量；
     · _labW(inner)  ：左侧名称列宽，同上（theme.css 里是常量 96px）。
   两者都绝不出现在滚动 / 逐帧 / 逐个音轨的路径里。
   ========================================================================= */
let _mwView=0, _mwLab=0;
function measureLayoutMetrics(force){
  const tl=tlEl();
  if(force||!_mwView){
    _mwView=(tl&&tl.clientWidth)?tl.clientWidth:((typeof window!=='undefined'&&window.innerWidth)||1200);
  }
  if(force||!_mwLab){
    let v=0;
    try{
      const inner=$('#tlInner');
      v=inner?parseFloat(getComputedStyle(inner).getPropertyValue('--labW')):NaN;
    }catch(e){}
    _mwLab=(isFinite(v)&&v>0)?v:96;
  }
  return {viewW:_mwView,labW:_mwLab};
}
/* 视口宽：走缓存。force=true 时才真的量一次（resize / 结构重建）；
   注意"窗口没变但内容变了"（池封顶 / 滚动条出现）也会让 clientWidth 变，
   所以判断依据是**缓存值是否与当前布局可能出现偏差**，由调用方用 force 表达。 */
function measuredViewW(force){
  if(force||!_mwView){measureLayoutMetrics(true)}
  return _mwView;
}
/* 供 seek.js 等"每帧路径"用的视口宽：只读缓存，绝不在 rAF 里量布局。
   followScroll/pinStep 原来每帧 tl.clientWidth，会强制整页布局（27k 节点时 300ms+）。 */
export function viewWidthCached(){ return measuredViewW(false) }
function cachedLabW(){ if(!_mwLab)measureLayoutMetrics(true); return _mwLab }
function viewColsFor(w,cw){return Math.max(8,Math.ceil(w/cw)+2)}
/* 池列数：只由“视口宽 ÷ 格宽 × WIN_SPAN”决定，再按 min(池最小值, 曲长) 夹住。
   旧实现里最后一步是 Math.min(proj.steps, …)，当曲长比“视口×2”小的时候
   （32 小节缩到 4px：512 步 < 视口所需 458 列）整池就等于全曲 → 虚拟滚动等于没开。 */
function poolColsFor(w,cw){
  const want=Math.min(POOL_MAX,viewColsFor(w,cw)*WIN_SPAN);
  const min=Math.min(poolMinColsFor(w),proj.steps);
  return Math.max(1,Math.min(proj.steps,Math.max(min,want)));
}
function poolCols(){ // 池列数：视口宽用“滞回”取值，滚动条出现/消失造成的 ±20px 抖动不触发重塑
  const c=proj._uiCache, cw=effStepWidth()||CELL_MIN_PX;
  let w=measuredViewW();
  if(c&&c.win&&c.win.viewW&&Math.abs(w-c.win.viewW)<=POOL_W_TOL)w=c.win.viewW;
  return poolColsFor(w,cw);
}
/* 窗口起点（0 … steps-pool），带左侧缓冲；按 WIN_SHIFT 列对齐以减少重排。
   viewW 一律由调用方把缓存值传进来，这里**不做任何布局读取**（滚动路径上尤其重要）。 */
function windowFrom(pool,viewW){
  const tl=tlEl();
  const cw=effStepWidth()||CELL_MIN_PX;
  const sc=(tl&&tl.scrollLeft)?tl.scrollLeft:0;
  const n=pool||poolCols();
  /* 缓冲是"池内自带的"：池宽通常 = 视口 × WIN_SPAN，视口只占池中间的 1/WIN_SPAN，
     所以起点落在 sc/cw - 半屏缓冲 就能让左右各留半屏。 */
  const w=viewW||measuredViewW();
  const visibleCols=Math.ceil(w/cw)+2;
  const buf=Math.max(8,Math.floor((n-visibleCols)/2));
  let from=Math.floor(sc/cw)-buf;
  from=Math.floor(from/WIN_SHIFT)*WIN_SHIFT;
  /* 极端窄格（POOL_MAX 封顶后池比视口还窄）：不能只靠缓冲居中，
     否则池右缘会落到视口内部 → 右侧一片空白。此时以"视口左缘"为基准并保证池右缘覆盖视口。 */
  if(n<visibleCols)from=Math.floor(sc/cw);
  from=Math.max(0,Math.min(from,Math.max(0,proj.steps-n)));
  return from;
}
/* 左侧名称列宽（--labW，theme.css 里是 96px）：先看缓存，再回落到全局尺寸缓存。
   两处都不读布局（除非是全局缓存第一次初始化）—— getComputedStyle 会强制样式重算。
   ⚠ 导出给 seek.js 复用：那边的 followScroll / scrubSeek 原来每步都自己
   parseFloat(getComputedStyle(...).getPropertyValue('--labW'))，实测播放 8 秒里
   getPropertyValue 自身占 680ms（8.4%），是"主页面播放卡顿"的主因。 */
export function labWidthPx(){
  const c=proj._uiCache;
  if(c&&c.labW)return c.labW;
  const w=cachedLabW();
  if(c)c.labW=w;
  return w;
}
/* 池偏移/池宽：**把解析好的像素模板直接写到每一行上**，不用 CSS 变量。
   为什么不用 `repeat(var(--poolN), var(--cw))` + 只改 `--poolOff`（旧实现）：
   自定义属性的值变了，Chrome 需要对**整棵子树**做一次样式失效重算，再重算布局。
   主页面 32 小节是 2.2 万元素，实测「写一次 --poolOff + 下一帧」= 230–330ms；
   同样的位移改成「给 53 行各写一次显式 px 模板」只要 17–60ms，
   而且 --cw/--poolN 一起换也只按行数（几十行）计价，不按格子数（几万）计价。 */
const ROW_TPL_PREFIX='var(--labW) ';
function rowTemplateFor(from,cw,n){return ROW_TPL_PREFIX+(from*cw)+'px repeat('+n+', '+cw+'px)'}
function rulerTemplateFor(from,cw,n){return 'calc(var(--labW) + 5px) '+(from*cw)+'px repeat('+n+', '+cw+'px)'}
/* 格宽相关的外围表现：**只写具体属性的像素值，绝不写自定义属性**。
   实测（主页面 2.2 万元素）往元素上写自定义属性，浏览器会保守地把整棵子树标记成样式失效 ——
   哪怕没有任何规则消费它：4 个 .tgBody 写 --cgw = +229ms；写 background-size = 1.2ms；
   写到 :root 更是 898ms。所以这里直接落盘 background-size/background-position，
   选区竖带需要的格宽则以 --scw 的形式**只在选区/缩放变化时**写（不在滚动路径上）。 */
function applyGridVars(cw){
  const w=cw||effStepWidth()||CELL_MIN_PX;
  const c=proj._uiCache;
  const lab=(c&&c.labW)||labWidthPx();
  const list=c&&c.bodyEls;
  if(list){
    for(let i=0;i<list.length;i++){
      const b=list[i];if(!b)continue;
      b.style.backgroundSize=w+'px 100%';
      b.style.backgroundPosition=lab+'px 0';
      b.style.setProperty('--scw',w+'px');   // 选区竖带用；只在缩放/选区变化时写
    }
  }
  const rs=UI.ruler;
  if(rs){
    const tx=(-w/2+2)+'px';
    /* 只遍历"小节格"（有 <span> 的那些）—— 池里普通格占绝大多数，用 children 全扫是白跑。
       有 rulerCells 缓存时直接用它（长度 = 池列数，元素数和小节数同量级）。 */
    const arr=(c&&c.rulerCells)||null;
    if(arr){
      for(let i=0;i<arr.length;i++){
        const sp=arr[i]&&arr[i].firstElementChild;
        if(sp)sp.style.setProperty('--barTx',tx);
      }
    }else{
      const bs=rs.children;
      for(let i=0;i<bs.length;i++){
        const sp=bs[i]&&bs[i].firstElementChild;
        if(sp)sp.style.setProperty('--barTx',tx);
      }
    }
  }
}
/* 窗口位移只改「偏移」这一段，行数固定为池列数：逐行写一次 gridTemplateColumns。
   cw 只在"缩放/重塑"时传进来；纯滚动时传 undefined，避免每帧重写格宽相关的外围属性。 */
function setPoolVars(from,n,cw){
  const c=proj._uiCache;
  if(!c||!c.win)return;
  const w=(cw==null)?c.win.cw:(cw||CELL_MIN_PX);
  const f=(from==null?c.win.from:from)||0;
  const nn=(n==null?c.win.n:n)||0;
  if(!nn)return;
  const rows=c.poolRowEls;
  if(rows){
    for(let ti=0;ti<rows.length;ti++){
      const rr=rows[ti];if(!rr)continue;
      for(let r=0;r<rr.length;r++){
        const row=rr[r];
        if(row)row.style.gridTemplateColumns=rowTemplateFor(f,w,nn);
      }
    }
  }
  if(UI.ruler)UI.ruler.style.gridTemplateColumns=rulerTemplateFor(f,w,nn);
  if(cw!=null)applyGridVars(w);
}
function stepClass(s){return s%SPB()===0?' bar':(s%beatSteps()===0?' beat':'')}
/* 焦点格（升降号的作用目标）：{ti,r,s}；高亮的那颗 DOM 格也记在这里，
   供虚拟滚动把格子复用给别的步之后自愈（applyCell 每次都会按坐标校正） */
export let accFocus=null;
let accFocusCell=null;
/* 一个格子的全部可视状态（增量：步号没变且标记未置位时不做任何 DOM 写入）
   ctx 可选，是批量路径传进来的"这一步/这一轨共用的量"：
     · glow：本帧点亮的列号（滚动一帧对所有格子都是同一个值，原来是每格调一次 hooks，
       一屏几千格就是几千次跨模块调用 + 一个内联对象分配）；
     · accNo：该轨完全没有升降号标记 → 整轨的 accOf 直接跳过（绝大多数工程都是这种）。
   这两个都是纯优化：不传 ctx 时行为与原来完全一致。 */
function applyCell(cell,ti,r,s,ctx){
  const t=proj.tracks[ti];if(!t||!cell)return;
  const v=(t.pat[s]&&t.pat[s][r])||0;
  const on=v>0,velH=v>=.85;
  if(cell.classList.contains('on')!==on)cell.classList.toggle('on',on);
  if(cell.classList.contains('velH')!==velH)cell.classList.toggle('velH',velH);
  if(cell._mk){cell.classList.remove('tribar');cell.style.removeProperty('--tx');cell.style.removeProperty('--tw');cell._mk=0}
  const bar=s%SPB()===0,beat=!bar&&(s%beatSteps()===0);
  if(cell.classList.contains('bar')!==bar)cell.classList.toggle('bar',bar);
  if(cell.classList.contains('beat')!==beat)cell.classList.toggle('beat',beat);
  const inSel=!!(regionSel&&regionSel.ti===ti&&s>=regionSel.from&&s<=regionSel.to);
  if(cell.classList.contains('sel')!==inSel)cell.classList.toggle('sel',inSel);
  // 升降号（acc）：格子右上角 ♯/♭ 标记（图形由 css/timeline.css 的 .pc::before 画）
  const av=(t.kind!=='mel'||(ctx&&ctx.accNo))?0:accOf(t,s,r);
  const aUp=av===1,aDn=av===-1;
  if(cell.classList.contains('accUp')!==aUp)cell.classList.toggle('accUp',aUp);
  if(cell.classList.contains('accDn')!==aDn)cell.classList.toggle('accDn',aDn);
  // 焦点格高亮：窗口滑动会把格子复用给别的步，这里按坐标自愈（避免留下错位的焦点框）
  const isFoc=!!(accFocus&&accFocus.ti===ti&&accFocus.r===r&&accFocus.s===s);
  if(cell.classList.contains('accFocus')!==isFoc)cell.classList.toggle('accFocus',isFoc);
}
/* 一轨有没有升降号标记（批量重贴格子时用来整轨跳过 accOf） */
function trackHasAcc(t){
  if(!t||t.kind!=='mel'||!t.acc)return false;
  for(const k in t.acc){const m=t.acc[k];for(const rr in m)if(m[rr])return true}
  return false;
}
function tagCell(cell,ti,r,s,ctx){
  if(cell._s===s&&cell._ti===ti&&cell._r===r)return;
  cell._s=s;cell._ti=ti;cell._r=r;
  cell.dataset.ti=ti;cell.dataset.r=r;cell.dataset.s=s;
  applyCell(cell,ti,r,s,ctx);
}
/* 新建一个格子（只有此路径会创建 .pc 节点） */
function makeCell(ti,r,s){
  const c=el('div','pc'+stepClass(s));
  c.dataset.ti=ti;c.dataset.r=r;c.dataset.s=s;
  c._s=s;c._ti=ti;c._r=r;
  applyCell(c,ti,r,s);
  return c;
}
/* 窗口池内的索引重建（cols / cells 只用窗口内的步，其它步保持空数组，旧读取方自动成为空操作） */
function setWindowIndex(c,from,n){
  const steps=proj.steps;
  c.cols=proj.tracks.map(()=>Array.from({length:steps},()=>[]));
  c.cells=[];
  proj.tracks.forEach((t,ti)=>{
    const rows=patRows(t);
    const tm=Array.from({length:rows},()=>new Array(steps));
    const pool=(c.poolRows&&c.poolRows[ti])||[];
    for(let r=0;r<rows;r++){
      const arr=pool[r];if(!arr)continue;
      for(let i=0;i<arr.length;i++){
        const s=from+i;if(s<0||s>=steps)continue;
        tm[r][s]=arr[i];
        c.cols[ti][s].push(arr[i]);
      }
    }
    c.cells.push(tm);
  });
}
export function zoomLabel(z){return Math.round(z*100)+'%'}
/* 缩放按钮/标签的 UI 同步（不含重绘） */
function syncZoomUI(){
  const v=document.getElementById('zoomV');
  if(v){v.textContent=zoomLabel(uiZoom);v.title='每个格子约 '+effStepWidth()+'px · Ctrl+滚轮/Ctrl± 快速缩放';}
  const o=document.getElementById('zoomOut'),i=document.getElementById('zoomIn');
  if(o)o.disabled=uiZoom<=ZOOM_MIN;
  if(i)i.disabled=uiZoom>=8;
}
export function setZoomUI(z,noRender){
  if(hooks.view && hooks.view.active && hooks.view.active()) return; // 新版时间轴缩放由 DAW 自己处理
  setUiZoom(clamp(z,ZOOM_MIN,8));
  syncZoomUI();
  if(noRender)return; // 调用方自行统一重绘（避免长曲下重复 structural）
  if(VIRTUAL&&proj._uiCache&&proj._uiCache.win)applyZoomCw(); // 缩放只重塑池 + 改 CSS 变量，不再整体重建
  else structural(true);
  try{hooks.seek?.updateSeekUI?.(Play.step)}catch(e){}
}
export function zoomAround(z){ // z: 目标倍率
  const tl=document.getElementById('timeline');
  const keep=(tl&&proj._uiCache&&proj._uiCache.cols)?(tl.scrollLeft/ (effStepWidth()||1)):0;
  setZoomUI(z);
  if(tl&&keep)tl.scrollLeft=keep*effStepWidth();
}
/* 曲长变长后的“自动适配”：只缩小、不放大，保持用户手动放大过的视图
   —— ≥64 小节起改为横向滚动 + 虚拟渲染，不再自动缩到“全屏可见”，只保证不低于 50% */
export function autoFitZoom(){
  const tl=document.getElementById('timeline');
  if(!tl||!proj.steps)return;
  const bars=proj.steps/Math.max(1,SPB());
  if(bars>=64){
    if(uiZoom<FIT_MIN_LONG)setZoomUI(FIT_MIN_LONG,true);
    return;
  }
  const base=stepWidth();
  /* 这是"用户改了曲长"的一次性路径，可以放心量一次真实视口宽；
     量完顺手刷新全局缓存，后面 structural 里的十几处尺寸读取就都不用再强制布局了。 */
  const avail=Math.max(200,measuredViewW(true)-40); // 与 zoomFitWindow 同一口径（去除左右留白）
  const w=Math.max(CELL_MIN_PX,Math.floor(avail/proj.steps)); // 整曲可见所需每格像素
  if(w>=base)return; // 本来就装得下 → 不动
  setZoomUI(w/base,true); // 只改缩放值，由调用方 structural 统一重绘
}
/* ⤢适配：<64 小节缩到全屏可见；≥64 小节只保证不低于 50%（横向滚动查看） */
export function zoomFitWindow(){
  const tl=document.getElementById('timeline');
  if(!tl||!proj.steps)return;
  const bars=proj.steps/Math.max(1,SPB());
  const avail=Math.max(200,measuredViewW(true)-40); // 除去左右留白/标签列后可用宽度
  const base=stepWidth()*proj.steps;
  let z=base>0?avail/base:1;
  if(bars>=64)z=Math.max(z,FIT_MIN_LONG);
  z=clamp(z,ZOOM_MIN,8);
  setZoomUI(z);
}
/* 重新渲染整个时间线结构 */
/* =========================================================================
   结构性重绘 vs 轻量刷新 —— "浏览器未响应"的第二个根因。

   原实现里 `structural(true)` 是**无条件整片重建**：清空 #trackList → 重新建
   ruler + 每一条轨的每一行每一个格子（32 小节 2.2 万元素）→ 再重建索引缓存 → 再全画一遍。
   而它被挂在最常用的两个事件上：
     · 点音轨表头（只是想"选中这条轨"）
     · 点 key/mode/oct 下拉
   实测同步 JS 占住主线程：点表头 ×10 = 5417ms、×3 = 1761ms —— 就是用户看到的"未响应"。

   现在分成两条路：
     · structural(full=false)          → 轻量：只重画当前窗口 + 恢复选区/细分标记（几十 ms）
     · refreshStructure()              → 中等：只刷新 DOM 里已有的"选中态/行名/空态"，
                                         不重建任何格子（点表头、改调式走这条）
     · structural(true) / 缓存失效     → 完整重建（加删轨、改曲长、换拍号才需要）
   ========================================================================= */
export function structural(full){
  /* 新版时间轴激活：旧网格 DOM 不重建，交给 DAW 重绘（旧 DOM 保留，切回时再建） */
  if(hooks.view && hooks.view.active && hooks.view.active()){
    try{ ensurePatSizes() }catch(e){}
    try{ hooks.view.refresh && hooks.view.refresh(full) }catch(e){}
    return;
  }
  ensurePatSizes();
  try{closeAccMenu();clearAccFocus()}catch(e){} // 整片重建会换掉所有格子 DOM：浮层菜单与焦点框一并收回
  /* 结构重建是"用户改了曲长/调性/轨数"的一次性入口，也是**唯一**允许重新量视口的地方：
     在这里量一次（此刻 DOM 还没被大规模改动），后面十几处尺寸读取全部走缓存。
     反过来说：不要在 renderTrackList / buildCaches / paintAll 之后再量宽 —— 那会强制把
     刚建好的两万个格子重新布局一遍，实测就是 5–14 秒的"浏览器未响应"。 */
  const _m=measureLayoutMetrics(true);
  const S=proj.steps, cw=effStepWidth();
  const inner=$('#tlInner');
  /* 滚动宽度用显式 px 写死（原来是 calc(var(--labW) + var(--stepsN) * var(--cw) + 32px)）。
     引用 --cw 会让整棵时间线参与"格宽变更 → 样式失效"的连锁重算，而宽度本身只在
     曲长/缩放变化时才会变 —— 直接算好写进去，缩放路径就不会再牵动两万个格子。 */
  if(VIRTUAL){
    if(!proj._uiCache)proj._uiCache={};
    proj._uiCache.labW=_m.labW;              // 已在上面的 measureLayoutMetrics 里量好
    inner.style.minWidth=(_m.labW+S*cw+32)+'px';
  }else inner.style.removeProperty('min-width');
  // 行名（左侧 .lab）依赖：调性/调式/基音八度 + 每轨 shift/keyOct/行数；缓存 rev 只覆盖前者
  const labSig=proj.key+'|'+proj.mode+'|'+proj.keyOct+'|'+proj.tracks.map(t=>(t.shift||0)+','+(t.keyOct||0)+','+patRows(t)).join(';');
  const stale=!proj._uiCache||proj._uiCache.steps!==S||proj._uiCache.rev!==(proj.tracks.length+'-'+proj.mode+'-'+proj.key+'-'+proj.keyOct);
  if(full&&!stale){
    /* full 但"结构签名"没变（点表头改选中、改调式…）：DOM 复用，只刷选中态与行名。
       这是原来最贵也最没必要的那个分支 —— 一次 500ms 起，连点就是几秒的假死。 */
    refreshStructure(labSig);
    return;
  }
  if(full||stale){
    /* 重建缓存/行池之前先收起播放头光柱（它是 tlInner 里的独立元素，不在格子池里）。 */
    try{hooks.seek?.clearStepGlow?.()}catch(e){}
    const rev=proj.tracks.length+'-'+proj.mode+'-'+proj.key+'-'+proj.keyOct;
    const _n=VIRTUAL?poolCols():0;
    const _from=VIRTUAL?windowFrom(_n,_m.viewW):0;
    /* 先立"带脚手架的空缓存"，renderTrackList 边建格子边把索引填满 → 省掉整趟 buildCaches 回查。
       顺序：beginCache（换缓存）→ renderRuler/renderTrackList（建 DOM + 填索引）→ sealCache。 */
    beginCache(S,_m.labW,VIRTUAL?{from:_from,n:_n,cw:effStepWidth(),viewW:_m.viewW}:null);
    renderRuler();
    renderTrackList();
    sealCache(rev,labSig);
    if(VIRTUAL)setPoolVars(_from,_n,cw);
    paintAll();
    refreshEmpty();
    rebuildEvents();
  }else{
    paintAll();
    // 行名 DOM 刷新（原版漏调用 relabelRows：改调性/音区后左侧音名会留旧值）
    if(proj._uiCache.labSig!==labSig){ proj._uiCache.labSig=labSig; relabelRows(); }
  }
  bindWindowScroll();
  try{hooks.seek?.updateSeekUI?.(Play.step)}catch(e){}
  try{paintRegionUI()}catch(e){} // 重建后恢复“选区”高亮
  try{refreshRhythmMarkers()}catch(e){} // 重建后同步节奏细分标记
  /* 行级可见性裁剪：等这一帧 DOM 落地后再量行高（避免在 structural 里强制布局） */
  resetRowCull();
  scheduleRowCull(true);
}
/* 轻量结构刷新：DOM（格子/ruler/行）全部复用，只把"随结构变化而变化的表现"贴回去。
   走这条路的条件：full=true 但结构签名（轨数/调性/调式/曲长）没变。 */
function refreshStructure(labSig){
  const c=proj._uiCache;
  if(!c){structural(true);return}
  // ① 选中轨高亮（.thead.sel 由 renderTrackList 写，重建被跳过时要自己补）
  try{
    const heads=$$('#trackList .thead');
    heads.forEach((h,i)=>h.classList.toggle('sel',i===proj.sel));
  }catch(e){}
  // ② 行名（调式/音区变了才会不一致）
  if(c.labSig!==labSig){ c.labSig=labSig; try{relabelRows()}catch(e){} }
  // ③ 事件表 + 节拍/小节底色（格宽或拍号变了才需要，签名没变时是空操作级成本）
  try{rebuildEvents()}catch(e){}
  try{paintAll()}catch(e){}
  try{refreshEmpty()}catch(e){}
  try{bindWindowScroll()}catch(e){}
  try{hooks.seek?.updateSeekUI?.(Play.step)}catch(e){}
  try{paintRegionUI()}catch(e){}
  try{refreshRhythmMarkers()}catch(e){}
  /* 轻量刷新不改行结构/行高，沿用已有裁剪缓存即可（避免每次点轨都强制量 105 行） */
  scheduleRowCull(false);
}
export function refreshEmpty(){
  UI.emptyTip.classList.toggle('hidden',proj.tracks.length>0);
}
export function renderRuler(){
  const S=proj.steps;
  const r=UI.ruler;r.innerHTML='';
  const win=VIRTUAL&&proj._uiCache?proj._uiCache.win:null;
  const from=win?win.from:0, to=win?(win.from+win.n):S;
  // 轨道内容因组边框(1px)+左侧色条(4px)整体右移 5px，标尺补上同样的偏移保持列对齐
  r.style.gridTemplateColumns=win?rulerTemplateFor(win.from,win.cw||effStepWidth(),win.n)
    :('calc(var(--labW) + 5px) repeat('+S+', '+effStepWidth()+'px)');
  const sp=el('div','rl','');
  r.appendChild(sp);
  if(win)r.appendChild(el('div','')); // 与行同理：占住标尺的偏移轨道，避免整条标尺左移一列
  if(win)proj._uiCache.rulerCells=[];
  const tx=barTxPx();
  for(let s=from;s<to;s++){
    const c=el('div', rulerCls(s));
    if(s%SPB()===0)c.innerHTML='<span style="--barTx:'+tx+'">'+(s/SPB()+1)+'</span>';
    if(win){c.dataset.s=s;proj._uiCache.rulerCells.push(c)}
    r.appendChild(c);
  }
}
let cnt=null;   // 建 DOM 时顺带填的索引缓存（见 beginCache/sealCache）
export function renderTrackList(){
  const list=UI.trackList;list.innerHTML='';
  proj.tracks.forEach((t,ti)=>buildTrackGroup(t,ti,list));
}
/* 单条音轨的整组 DOM（表头 + 各行格子）。抽成独立函数供同步/分块两条路径共用 */
export function buildTrackGroup(t,ti,list){
  {
    const win=VIRTUAL&&proj._uiCache?proj._uiCache.win:null;
    const from=win?win.from:0, to=win?(win.from+win.n):proj.steps;
    if(cnt)cnt.poolRowEls[ti]=[];
    const grp=el('div','tgroup');grp.dataset.ti=ti;
    const col=el('div','tgColor');col.style.background=t.color;
    grp.appendChild(col);
    const main=el('div','tgMain');
    // ---- 表头（左侧信息横向冻结）----
    const head=el('div','thead'+(ti===proj.sel?' sel':''));
    const headLeft=el('div','theadLeft');head.appendChild(headLeft);
    const R=ROLES[t.role]||ROLES.custom;
    const colArrow=el('span','collapse',icon('caret'));
    colArrow.title=t.collapsed?'展开':'折叠';
    colArrow.addEventListener('click',ev=>{
      ev.stopPropagation();
      t.collapsed=!t.collapsed;
      grp.classList.toggle('closed',t.collapsed);
      colArrow.title=t.collapsed?'展开':'折叠';
      if(!t.collapsed){ // 懒加载：展开时才补建格点行
        const bd=grp.querySelector('.tgBody');
        if(bd&&!bd.children.length){structural(true)}
      }
    });
    headLeft.appendChild(colArrow);
    const ico=el('div','tgIcon',icon(R.icon));ico.style.background=t.color+'33';ico.style.color=t.color;
    headLeft.appendChild(ico);
    /* 中间段（名称/角色/编号）包一层 .tgMid：它是**可压缩区**（flex:1 + min-width:0 + overflow:hidden）。
       原来这三项是 .thead 的直接子元素、都是 flex:none 固定宽，合计约 300px 硬撑，
       窄视口下会把右侧的 M/S 挤出可视区（用户反馈"静音与独奏按钮没有吸附在右侧"）。
       包成可压缩段后，挤压只发生在中间，M/S 始终贴右。 */
    const mid=el('div','tgMid');
    const nm=el('input','tname');nm.value=t.name;nm.title=t.name;
    nm.addEventListener('focus',e=>e.stopPropagation());
    nm.addEventListener('click',e=>e.stopPropagation()); // 编辑名称时别触发“选中切页”
    nm.addEventListener('change',()=>{t.name=nm.value||t.name;nm.value=t.name;nm.title=t.name;markDirtyUI()});
    mid.appendChild(nm);
    const tag=el('span','roleTag',t.kind==='drum'?'鼓组':'· '+(R.name));
    tag.style.color=t.color;tag.style.borderColor=t.color+'55';
    mid.appendChild(tag);
    mid.appendChild(el('span','tag-mini','#'+String(ti+1).padStart(2,'0')));
    head.appendChild(mid);
    if(t.kind==='mel'){
      const sh=el('div','tgShift');
      const octv=el('span','octv',(t.shift>=0?'+':'')+t.shift+'st');
      const bm=el('button','hchip','−');bm.title='音区下移';
      const bp=el('button','hchip','+');bp.title='音区上移';
      bm.addEventListener('click',ev=>{ev.stopPropagation();changeShift(ti,-1)});
      bp.addEventListener('click',ev=>{ev.stopPropagation();changeShift(ti,1)});
      sh.appendChild(bm);sh.appendChild(octv);sh.appendChild(bp);
      head.appendChild(sh);
    }
    const tgFill=el('div','tgFill');
    const M=el('button','hchip'+(t.mute?' on':''),'M');
    M.addEventListener('click',ev=>{ev.stopPropagation();t.mute=!t.mute;M.classList.toggle('on',t.mute);markDirtyUI()});
    const So=el('button','hchip solo'+(t.solo?' solo on':''),'S');
    So.addEventListener('click',ev=>{ev.stopPropagation();t.solo=!t.solo;So.classList.toggle('on',t.solo);markDirtyUI()});
    tgFill.appendChild(M);tgFill.appendChild(So);
    head.appendChild(tgFill);
    head.addEventListener('click',()=>{
      /* 点"已经选中"的那条轨：选中态没变，没必要重建。
         实测（headless/Profiler）：每次点音轨头同步耗时约 560ms、其中 (program) 316ms，
         主要是 structural(true) 与侧栏整体重建；连点同一条轨会一次次白跑。
         这里提前返回 —— 这是用户高频动作（点轨道看参数），收益直接。 */
      if(proj.sel===ti){
        if(uiTab!=='track')hooks.inspector?.selectTab?.('track');
        return;
      }
      proj.sel=ti;
      structural(true);
      if(uiTab!=='track')hooks.inspector?.selectTab?.('track'); // 点哪条轨就看到它的混音/编辑面板
      else hooks.inspector?.render?.();
    });
    main.appendChild(head);
    // ---- 琴键行（折叠轨不建 DOM，节省大量节点；展开时懒重建） ----
    const body=el('div','tgBody');
    body.classList.add(t.kind==='mel'?'mel':'drum');
    if(!t.collapsed){
      const rows=patRows(t);
      for(let r=0;r<rows;r++){
        if(cnt&&cnt.poolRows[ti])cnt.poolRows[ti][r]=[];
        const row=el('div','row'+(t.kind==='mel'?' melRowH':' drumRowH'));
        row.style.gridTemplateColumns=win?rowTemplateFor(win.from,win.cw||effStepWidth(),win.n)
          :('var(--labW) repeat('+proj.steps+', '+effStepWidth()+'px)');
        row.style.setProperty('--tc',t.kind==='drum'?KIT_COLORS[r]:t.color);
        /* 预压暗的轨道色：只给浅色（cream）主题用，让它在白底上有足够对比度。
           ⚠ 为什么不像以前那样在 CSS 里做（两个方案都被实测否决）：
             · filter:brightness(.6) —— 实测（密集工程 / cream / 稳态帧率 p90）
               三轮都是最差：71.9 / 92.4 / 75.2ms。filter 会让元素单独建合成层、
               逐元素栅格化，音符密集时直接拖垮最坏帧。
             · background-image 两层渐变（更早的方案）—— p90 61/34/41ms，比 filter 好，
               但它是"深色罩 α=0.64"，等价于把颜色乘以 0.36，八种鼓色的色差被压到 37%，
               糊在一起（这是之前修的那个 bug）。
           · 现在：在建行时一次性算好压暗色，运行时只是换个 background-color
             —— 纯纯色绘制，零额外成本，色差保留率 70%（21.2 / 30.4，比渐变的 37% 好很多）。
           目标对比度 3.4（普通格）/ 3.05（高力度格，略亮以便区分，仍 ≥3.0）。
           ⚠ 同一元素上多写两个变量的代价几乎为零：CSS 变量贵在"子树失效"，
             而这几行写的是同一个 row 元素，只会失效一次。 */
        (()=>{
          const tc=t.kind==='drum'?KIT_COLORS[r]:t.color;
          row.style.setProperty('--tc-d',darkenToContrast(tc,3.4));
          row.style.setProperty('--tc-h',darkenToContrast(tc,3.05));
        })();
        const lab=el('div','lab'+(t.kind==='mel'&&r%7===0?' root':''));
        if(t.kind==='drum'){
          const k=KIT[r];
          lab.innerHTML='<span style="color:'+KIT_COLORS[r]+'">'+icon(k.icon)+'</span>'+k.name;
        }else{
          lab.innerHTML=noteNameOf(rowMidi(t,r));
        }
        lab.addEventListener('click',()=>{
          if(t.kind==='mel'){
            const m=rowMidi(t,r);
            auditionTrack(t,m,.95);
          }else{
            previewDrum(r);
          }
        });
        row.appendChild(lab);
        if(cnt&&cnt.poolRowEls[ti])cnt.poolRowEls[ti][r]=row;
        // 虚拟路径：行模板是 [labW][poolOff][repeat(poolN)] 共 n+2 条轨道，而行内元素只有 lab+n 格，
        // CSS 自动放置不会为空轨道留位 → 必须放一个“占位元素”占住偏移轨道，否则整行左移一列。
        if(win)row.appendChild(el('div','')); // 无类名的空占位：宽度由所属轨道(--poolOff)决定
        /* 建格子的同时把索引缓存一起填好（原来是建完再 buildCaches() 用
           querySelectorAll('.pc') 把两万个格子重新查一遍、再解析 dataset）。
           makeCell 本来就知道 (ti,r,s)，顺手写进 cols/cells 比事后再问 DOM 快一倍。 */
        const ccnt=(cnt&&cnt.poolRows[ti]&&cnt.poolRows[ti][r])?cnt:null;
        for(let s=from;s<to;s++){ // 虚拟路径只建窗口内的列（池），旧路径为全曲
          const cell=makeCell(ti,r,s);
          row.appendChild(cell);
          if(ccnt){
            ccnt.poolRows[ti][r].push(cell);
            const tm=ccnt.cells[ti]&&ccnt.cells[ti][r];
            if(tm&&s>=0&&s<tm.length)tm[s]=cell;
            if(ccnt.cols[ti]&&ccnt.cols[ti][s])ccnt.cols[ti][s].push(cell);
          }
        }
        body.appendChild(row);
      }
    }
    main.appendChild(body);
    grp.appendChild(main);
    if(t.collapsed)grp.classList.add('closed');
    list.appendChild(grp);
  }
}
export function changeShift(ti,delta){
  const t=proj.tracks[ti];
  t.shift=clamp((t.shift||0)+delta*12,-48,48);
  structural(true);
  if(proj.sel===ti)hooks.inspector?.render?.();
}
/* 每轨独立音域：宽度（2/3/4 八度）与锚点八度（行0=该八度主音） */
export function setTrackWidth(oct){
  const t=selTrack();if(!t||t.kind!=='mel')return;
  const nr=octRowsOf(oct),old=trackRows(t);
  if(nr===old)return;
  if(nr<old){
    for(let s=0;s<proj.steps;s++)for(let r=nr;r<old;r++)
      if(t.pat[s]&&t.pat[s][r]>0){toast('缩小音域前，请先把上方八度的音符移走/删除','err');return}
  }
  beginEdit();
  t.rows=nr;
  ensurePatSizes();
  if(t.prec&&t.prec.length)t.prec=t.prec.filter(p=>p.row<nr);
  // 超出新行数的升降号标记一并清掉（音符已经不存在了，留着就是孤儿键）
  if(t.acc)for(const k in t.acc)for(const rr in t.acc[k])if(+rr>=nr)setAcc(t,+k,+rr,0);
  commitEdit();
  structural(true);rebuildEvents();markDirtyUI();
  if(proj.sel===proj.tracks.indexOf(t))hooks.inspector?.render?.();
}
export function setTrackAnchor(oct){
  const t=selTrack();if(!t||t.kind!=='mel')return;
  if(oct===(t.keyOct||proj.keyOct))return;
  beginEdit();
  t.keyOct=oct;
  commitEdit();
  structural(true);rebuildEvents();markDirtyUI();
  if(proj.sel===proj.tracks.indexOf(t))hooks.inspector?.render?.();
}
export function buildCaches(){
  const c=proj._uiCache;
  c.cols=proj.tracks.map(()=>Array.from({length:proj.steps},()=>[]));
  c.cells=[];c.poolRows=[];c.poolRowEls=[];
  /* .tgBody 是网格竖线兜底层 + 选区竖带的宿主：
     applyGridVars/缩放时只改这几个元素的 background-size/position 与 --scw（具体属性，不是
     全局自定义属性），所以先缓存起来，避免每次都重新查询整片时间线。 */
  c.bodyEls=$$('#trackList .tgBody');
  proj.tracks.forEach((t,ti)=>{
    const rows=patRows(t);
    const tm=Array.from({length:rows},()=>new Array(proj.steps));
    const group=$$('#trackList .tgroup')[ti]||null;
    const rowEls=group?Array.from(group.querySelectorAll('.row')):[];
    c.poolRows[ti]=[];c.poolRowEls[ti]=rowEls;
    rowEls.forEach((row,rIdx)=>{
      const cells=Array.from(row.querySelectorAll('.pc'));
      c.poolRows[ti][rIdx]=cells; // 池内槽位顺序（滑动/复用用）
      cells.forEach(cell=>{
        const s=parseInt(cell.dataset.s);
        tm[rIdx][s]=cell;
        c.cols[ti][s].push(cell);
      });
    });
    c.cells.push(tm);
  });
  hooks.seek?.resetGlow?.(); // DOM 缓存重建（单元格全新）→ 强制下次 glowStepCells 重绘当前列
}
/* =========================================================================
   索引缓存"边建边填"（替代建完再 buildCaches() 全量回查）

   buildCaches() 要用 querySelectorAll('.pc') 把两万个格子重新查一遍、再逐个读 dataset.s，
   在长曲上就是实打实的 100–200ms。而格子本来就是 makeCell(ti,r,s) 建的 ——
   它自己就知道坐标，顺手写进 cols/cells 比事后再问 DOM 便宜得多。
   用法（只在完整重建路径上）：
     beginCache() → renderTrackList()（顺带填满）→ sealCache()
   beginCache 会先把 proj._uiCache 换成"带脚手架的空缓存"，此时 windowFrom/poolCols 都只读
   win/labW，不碰 cols/cells，所以中间态是安全的。
   ========================================================================= */
function beginCache(S,labW,win){
  const c={steps:S,labW,win};
  c.cols=proj.tracks.map(()=>Array.from({length:S},()=>[]));
  c.cells=[];c.poolRows=[];c.poolRowEls=[];
  proj.tracks.forEach((t,ti)=>{
    const rows=patRows(t);
    c.cells.push(Array.from({length:rows},()=>new Array(S)));
    c.poolRows.push([]);
    c.poolRowEls.push([]);
  });
  cnt=c;
  proj._uiCache=c;
  return c;
}
function sealCache(rev,labSig){
  const c=cnt;cnt=null;
  if(!c)return null;
  c.rev=rev;c.labSig=labSig;
  c.bodyEls=$$('#trackList .tgBody');
  hooks.seek?.resetGlow?.();
  return c;
}
/* 当前渲染窗口 [from,to)：虚拟路径下只有这些步有格子；旧路径为全曲 */
function winRange(){
  const c=proj._uiCache;
  const win=VIRTUAL&&c?c.win:null;
  return win?[win.from,win.from+win.n]:[0,proj.steps];
}
export function paintOne(ti,r,s){
  const t=proj.tracks[ti];if(!t)return;
  const cells=proj._uiCache&&proj._uiCache.cells?proj._uiCache.cells[ti]:null;
  const cell=cells&&cells[r]&&cells[r][s];
  if(!cell)return;
  const v=t.pat[s]&&t.pat[s][r]||0;
  /* classList.toggle(name,force) 即便 force 与现状一致也会走一遍 DOM 标记，
     而格子的「已画」状态在增量路径里几乎总是等于目标值（applyCell / makeCell 已经画过）。
     先读一下 classList.contains 短路掉绝大多数写入：paintAll 面对的是几万格，
     省下的是几万次"无变化的 DOM 写入 → 样式失效"调用。 */
  const on=v>0,velH=v>=.85;
  if(cell.classList.contains('on')!==on)cell.classList.toggle('on',on);
  if(cell.classList.contains('velH')!==velH)cell.classList.toggle('velH',velH);
  // 升降号标记（与 applyCell 同一口径，保证单格增量重绘也同步）
  const av=t.kind==='mel'?accOf(t,s,r):0;
  const aUp=av===1,aDn=av===-1;
  if(cell.classList.contains('accUp')!==aUp)cell.classList.toggle('accUp',aUp);
  if(cell.classList.contains('accDn')!==aDn)cell.classList.toggle('accDn',aDn);
}
export function paintAll(){
  if(hooks.view && hooks.view.active && hooks.view.active()){
    try{ hooks.view.refresh && hooks.view.refresh() }catch(e){}
    return;
  }
  const rng=winRange();
  proj.tracks.forEach((t,ti)=>{
    const rows=patRows(t);
    for(let r=0;r<rows;r++)for(let s=rng[0];s<rng[1];s++)paintOne(ti,r,s);
  });
  try{refreshRhythmMarkers()}catch(e){} // 每次整画后同步节奏细分标记
}
/* 节奏细分标记：先清掉旧标记再按当前 prec 重画（避免擦了音标记还残留） */
export function refreshRhythmMarkers(){
  try{
    if(proj._uiCache&&proj._uiCache.cols){
      const cols=proj._uiCache.cols;
      const rng=winRange();
      for(let ti=0;ti<cols.length;ti++){
        const row=cols[ti];if(!row)continue;
        for(let s=rng[0];s<rng[1];s++){
          const arr=row[s];if(!arr)continue;
          arr.forEach(c=>{c.classList.remove('tribar');c.style.removeProperty('--tx');c.style.removeProperty('--tw')});
        }
      }
    }
    markRhythmUI();
  }catch(e){}
}
/* 某一行在本轨里“真的用到的”升降号提示（只统计仍有音符的格）：'' | '♯' | '♭' | '♯♭'
   —— 行标签保持基础音级名（一行是很多格，混用时写任何单一音名都会误导），
      用灰色小记号告诉用户“这一行有升降”，具体哪个格由格子右上角的 ♯/♭ 表示。 */
function accHintOf(t,r){
  if(!t.acc)return '';
  let up=false,dn=false;
  for(const k in t.acc){
    const col=t.pat[k];
    if(!col||!(col[r]>0))continue; // 音符已被擦掉的格不算
    const v=t.acc[k][r];
    if(v===1)up=true;else if(v===-1)dn=true;
  }
  return up&&dn?'♯♭':(up?'♯':(dn?'♭':''));
}
/* 单行标签刷新（relabelRows 与 acc 变更共用同一套写法） */
function labelOneRow(ti,r,lb){
  const t=proj.tracks[ti];
  if(!t||t.kind!=='mel'||!lb)return;
  lb.className='lab'+(r%7===0?' root':'');
  lb.textContent=noteNameOf(rowMidi(t,r));
  const hint=accHintOf(t,r);
  if(hint)lb.appendChild(el('span','accHint',hint));
}
/* 只重标某轨的若干行（升降号变化后，避免整轨重标） */
function relabelRowsAt(ti,rows){
  const g=$$('#trackList .tgroup')[ti];if(!g)return;
  const labs=g.querySelectorAll('.row .lab');
  rows.forEach(r=>labelOneRow(ti,r,labs[r]));
}
/* 重新标注琴键行（调式变化后）*/
export function relabelRows(){
  if(hooks.view && hooks.view.active && hooks.view.active()) return;
  const groups=$$('#trackList .tgroup');
  groups.forEach((g,ti)=>{
    const t=proj.tracks[ti];if(!t||t.kind!=='mel')return;
    const labs=g.querySelectorAll('.row .lab');
    labs.forEach((lb,r)=>labelOneRow(ti,r,lb));
  });
  markDirtyUI();
}
/* ---------- 音符绘制交互 ---------- */
export const paint={on:false,erase:false};
export let drawTool='paint'; // 'paint' | 'erase' | 'select'
export function setDrawTool(v){drawTool=v}
let shiftSel=null; // Shift 框选：{ti,r,s,cur,done} —— 任何工具下按住 Shift 拖 = 框选
/* “单击 vs 拖动”的阈值判定（选区工具 / Shift 框选共用）：
   按下时记下坐标，移动累计位移 ≥ max(3px, 半格宽) 才算“真的在拖”。
   没有这道门槛时，128 小节缩到每格 4~8px，手抖十几像素就会被判成“拖了 3~4 格”，
   单击本想选一列却变成选一大片。绘图（画/擦）不受此门槛影响，仍是按下即生效。 */
let selDownX=0,selDownY=0,selDragArmed=false;
function passedDragThreshold(ev){
  const cw=effStepWidth()||CELL_MIN_PX;
  const lim=Math.max(3,cw*0.5);
  return Math.abs((ev.clientX||0)-selDownX)+Math.abs((ev.clientY||0)-selDownY)>=lim;
}
/* ---------- 区域复制 / 粘贴 ---------- */
export let regionSel=null; // {ti, from, to} —— from<=to（含两端），仅 UI 高亮
export const clip={cells:null,prec:null,len:0,kind:null,srcTi:-1}; // 内部剪贴板
/* 选区竖带（“一段范围”的视觉主体，见 css/layout.css 的 .tgBody::before）：
   把 --selFrom/--selN 写到该轨的 .tgBody 上；超出当前渲染窗口的部分裁掉，并隐藏那一侧的边线
   （否则横向滚动时会在屏幕中间看到一条假的边界线）。逐格 .sel 只负责浅黄底色，逻辑完全不变。 */
function selBandFor(ti){
  const g=$$('#trackList .tgroup')[ti];
  return g?g.querySelector('.tgBody'):null;
}
function clearSelBand(ti){
  const b=selBandFor(ti);if(!b)return;
  b.classList.remove('selOn','selCutL','selCutR');
}
function paintSelBand(sel){
  if(!sel||sel.ti<0)return;
  const b=selBandFor(sel.ti);if(!b)return;
  // 单步选区（一列）不画“范围”竖带：一列本身没有左右范围可言，只留格子的浅黄底最干净，
  // 也避免单击选中一列时看上去像框住了一大片（竖带只在真的框了多步时才出现）。
  if(sel.to-sel.from+1<2){b.classList.remove('selOn','selCutL','selCutR');return}
  const c=proj._uiCache,win=(c&&c.win)?c.win:null;
  let lo=sel.from,hi=sel.to,cutL=false,cutR=false;
  if(win){
    cutL=sel.from<win.from;
    cutR=sel.to>win.from+win.n-1;
    lo=Math.max(sel.from,win.from);
    hi=Math.min(sel.to,win.from+win.n-1);
  }
  if(hi<lo){b.classList.remove('selOn','selCutL','selCutR');return} // 整段都在窗口外 → 不画
  b.style.setProperty('--selFrom',String(lo));
  b.style.setProperty('--selN',String(hi-lo+1));
  b.classList.toggle('selCutL',cutL);
  b.classList.toggle('selCutR',cutR);
  b.classList.add('selOn');
}
export function addSelHighlight(sel){
  if(!sel)return;
  try{paintSelBand(sel)}catch(e){}
  if(!proj._uiCache||!proj._uiCache.cols)return;
  const arrs=proj._uiCache.cols[sel.ti];
  if(!arrs)return;
  for(let s=sel.from;s<=sel.to;s++){const arr=arrs[s];if(arr)arr.forEach(c=>c.classList.add('sel'))}
}
export function removeSelHighlight(sel){
  if(!sel)return;
  try{clearSelBand(sel.ti)}catch(e){}
  if(!proj._uiCache||!proj._uiCache.cols)return;
  const arrs=proj._uiCache.cols[sel.ti];
  if(!arrs)return;
  for(let s=sel.from;s<=sel.to;s++){const arr=arrs[s];if(arr)arr.forEach(c=>c.classList.remove('sel'))}
}
export function clearRegionUI(){
  if(!regionSel)return;
  removeSelHighlight(regionSel);
  regionSel=null;
  try{refreshRegionState()}catch(e){}
}
export function paintRegionUI(){
  if(regionSel)addSelHighlight(regionSel);
}
export function updateQuantHint(){
  const q=document.getElementById('quantBtn');
  if(!q)return;
  if(regionSel&&regionSel.ti>=0&&proj.tracks[regionSel.ti]){
    // 按钮文案跟着作用范围变，用户一眼就知道点了会量化什么（图标由 .ico 提供，文案随状态变）
    q.innerHTML=icon('target')+'量化选中段';
    q.title='只量化你框选的这段：第 '+(Math.floor(regionSel.from/SPB())+1)+' 小节起 · '+(regionSel.to-regionSel.from+1)+' 步（想改回整首：Esc 取消选区）';
  }else{
    q.innerHTML=icon('target')+'吸附';
    q.title='把音符对齐到 1/8 或 1/4 网格：默认整首；想只量化一小段，就按住左键在格子上拖出选区（或用选区工具）';
  }
}
/* 选区节奏细分按钮：有可转换的选区才可用 */
export function updateRhythmUI(){
  const b=document.getElementById('rhythmBtn');
  if(!b)return;
  const t=regionSel&&regionSel.ti>=0?proj.tracks[regionSel.ti]:null;
  const ok=!!(t&&(t.kind==='mel'||t.kind==='drum'));
  b.disabled=!ok;
  b.title=ok
    ?'把框选的整数拍改成 N 等分精确时值，或还原成普通网格（可 Ctrl+Z 撤销）'
    :'请先在旋律轨/鼓组轨上框选整数拍：点选区工具（或按住 Shift 拖），再点这里应用细分';
}
export function refreshRegionState(){
  updateRegionInfo();
  updClipUI();
  updateQuantHint();
  updateQuantEst();
  updateRhythmUI();
}
export function updateRegionInfo(){
  try{
    const el=document.getElementById('regionInfo');
    if(!el)return;
    let txt='';
    if(regionSel){
      const n=regionSel.to-regionSel.from+1;
      // 附带显示区域内实际音符数，方便知道会复制/量化什么
      let notes=0,tri=0;
      const t=proj.tracks[regionSel.ti];
      if(t){
        for(let s=regionSel.from;s<=regionSel.to;s++){
          const col=t.pat[s];if(!col)continue;
          for(let r=0;r<col.length;r++)if(col[r]>0)notes++;
        }
        // 选区里的精确时值音符也计入（它们没有格子，但确实“有内容”）
        if(t.prec&&t.prec.length){
          t.prec.forEach(p=>{
            const st=Math.floor((p.u||0)/PREC_U_PER_STEP);
            if(st>=regionSel.from&&st<=regionSel.to)tri++;
          });
        }
      }
      txt='第'+(Math.floor(regionSel.from/SPB())+1)+'节·'+(n>=SPB()?(n/SPB())+'节':n+'步')+'·'+(notes+tri)+'音'+(tri?'(含'+tri+'细分)':'');
    }else if(clip.cells){
      txt='已复制 '+(clip.len>=SPB()?(clip.len/SPB())+' 小节':clip.len+' 步');
    }
    el.textContent=txt;
  }catch(e){}
}
export function beginRegionSel(ti,s){
  clearRegionUI();
  regionSel={ti,from:s,to:s};
  paintRegionUI();
  refreshRegionState();
}
export function extendRegionSel(ti,s){
  if(!regionSel||regionSel.ti!==ti){beginRegionSel(ti,s);return}
  removeSelHighlight(regionSel);
  const lo=Math.min(regionSel.from,s),hi=Math.max(regionSel.from,s);
  regionSel.from=lo;regionSel.to=hi;
  paintRegionUI();
  refreshRegionState();
}
export function updClipUI(){
  const cb=document.getElementById('copyBtn'),pb=document.getElementById('pasteBtn');
  if(cb){
    cb.title=regionSel?'复制选区 '+(regionSel.to-regionSel.from+1)+' 步 (Ctrl+C)':'框选一段再复制：点选区工具拖，或按住 Shift 在格子上拖 (Ctrl+C)';
  }
  if(pb){
    const tri=(clip.prec&&clip.prec.length)?(' · '+clip.prec.length+' 个细分音'):'';
    pb.title=clip.cells?'粘贴 '+(clip.len>=SPB()?(clip.len/SPB())+' 小节':clip.len+' 步')+tri+' 到播放头 (Ctrl+V)':'还没有复制内容，先复制一段 (Ctrl+V)';
  }
}
export function copyRegion(){
  if(!regionSel||regionSel.ti<0){toast('请先框选一段：点选区工具拖，或按住 Shift 在格子上拖选要复制的一段','err','marquee');return}
  const t=proj.tracks[regionSel.ti];
  if(!t){toast('目标音轨不存在','err');return}
  const lo=regionSel.from,hi=regionSel.to;
  const rows=patRows(t);
  const cells=[];
  for(let s=lo;s<=hi;s++){
    const col=new Array(rows);
    for(let r=0;r<rows;r++)col[r]=(t.pat[s]&&t.pat[s][r])||0;
    cells.push(col);
  }
  // 升降号与 cells 同形状一起进剪贴板（0 = 该格没标记）
  const accs=[];
  for(let s=lo;s<=hi;s++){
    const ac=new Array(rows);
    for(let r=0;r<rows;r++)ac[r]=accOf(t,s,r);
    accs.push(ac);
  }
  // 连精确时值音符一起复制（转换成选区相对位置）
  const precs=[];
  if((t.kind==='mel'||t.kind==='drum')&&t.prec&&t.prec.length){
    const uLo=lo*PREC_U_PER_STEP,uHi=(hi+1)*PREC_U_PER_STEP;
    t.prec.forEach(p=>{
      const st=Math.floor(p.u/PREC_U_PER_STEP);
      if(st>=lo&&st<=hi&&p.u>=uLo&&p.u<uHi){
        precs.push({row:p.row,u:p.u-uLo,durU:p.durU||PREC_U_PER_STEP,vel:p.vel==null?.8:p.vel});
      }
    });
  }
  clip.cells=cells;clip.acc=accs;clip.prec=precs;clip.len=hi-lo+1;clip.kind=t.kind;clip.srcTi=regionSel.ti;
  const barsTxt=clip.len>=SPB()?(clip.len/SPB())+' 小节':clip.len+' 步';
  toast('已复制「'+(t.name||'音轨')+'」的 '+barsTxt+'（'+clip.len+' 步'+(precs.length?' · 含 '+precs.length+' 个细分音':'')+'）→ 把播放头移到目标处，或按住 Alt 点目标轨的起始格，再 粘贴 / Ctrl+V','ok','copy');
  clearRegionUI(); // 复制后清掉源选区，粘贴默认落到播放头
  updateRegionInfo();
  updClipUI();
}
export function pasteRegion(){
  if(!clip.cells){toast('还没有复制内容（先框选 → 复制）','err');return}
  const t=selTrack();
  if(!t){toast('请先点选要粘贴的音轨','err');return}
  if(t.kind!==clip.kind){
    toast('不能粘贴：复制的是'+(clip.kind==='drum'?'鼓组':'旋律')+'内容，目标却是'+(t.kind==='drum'?'鼓组':'旋律')+'轨','err');
    return;
  }
  const rows=patRows(t);
  let at=-1;
  if(regionSel&&regionSel.ti===proj.sel)at=regionSel.from; // 目标轨上已框选 → 从框选起点贴
  if(at<0)at=Math.round(Play.step)||0;                         // 否则从当前播放头贴
  at=Math.max(0,at);
  if(t.prec&&t.prec.length){ // 覆盖粘贴段内的精确时值音符，避免双音
    const lo=at*PREC_U_PER_STEP,hi=(at+clip.len)*PREC_U_PER_STEP;
    t.prec=t.prec.filter(p=>p.u<lo||p.u>=hi);
  }
  const need=at+clip.len;
  if(need>proj.steps){
    const nb=Math.ceil(need/SPB());
    if(nb>MAX_BARS){toast('粘贴后超过 '+MAX_BARS+' 小节上限，无法放入','err');return}
    beginEdit();
    proj.steps=nb*SPB();ensurePatSizes();
  }else beginEdit();
  let wrote=0;
  clip.cells.forEach((col,k)=>{
    const s=at+k;
    for(let r=0;r<Math.min(rows,col.length);r++){
      const v=col[r]||0;
      if((t.pat[s]&&t.pat[s][r])!==v){t.pat[s][r]=v;wrote++}
    }
  });
  // 升降号跟着一起贴（与 pat 同一范围：行数取目标轨的、越界的行/格直接丢弃）
  if(clip.acc){
    clip.acc.forEach((ac,k)=>{
      const s=at+k;
      if(s<0||s>=proj.steps)return;
      const lim=Math.min(rows,ac.length);
      for(let r=0;r<lim;r++){
        const v=ac[r]||0;
        if(!v&&!accOf(t,s,r))continue; // 源无标记且目标本来也没标记 → 不必写
        setAcc(t,s,r,v);               // 目标格以“贴过来的值”为准（0 = 清掉旧标记）
      }
    });
  }
  // 把剪贴板里的精确时值音符按目标位置一起贴上
  if(clip.prec&&clip.prec.length&&(t.kind==='mel'||t.kind==='drum')){
    const rowsL=patRows(t),base=at*PREC_U_PER_STEP;
    clip.prec.forEach(p=>{
      if(p.row==null||p.row<0||p.row>=rowsL)return;
      t.prec.push({row:p.row,u:base+(p.u||0),durU:p.durU||PREC_U_PER_STEP,vel:p.vel==null?.8:p.vel});
    });
  }
  commitEdit();
  if(regionSel&&regionSel.ti===proj.sel)clearRegionUI(); // 目标框选用完了就清掉
  structural(true);rebuildEvents();markDirtyUI();
  updateRegionInfo();
  updClipUI();
  const b0=Math.floor(at/SPB())+1;
  toast('已粘贴 '+clip.len+' 步到「'+(t.name||'音轨')+'」第 '+b0+' 小节起'+(wrote?'':'（内容与原位相同）'),'ok','paste');
}
/* ================= 选区节奏细分（音符级精确时值） =================
   prec 的 u 单位：1 步 = PREC_U_PER_STEP(60)u、1 拍 = 240u。
   把选区里每拍的起音改成 N 等分精确时值：N=2/3/4/5/6 → 每音 120/80/60/48/40 u（整数，无浮点误差），
   N=0 表示“还原成网格”（精确音符落回最近的格子）。由 fireStep 按 u 精确排时，其它轨不受影响。 */
/* 统计某拍(4 步 b..b+3)内的旋律起音（同一行连续只算 1 个） */
export function beatOnsets(t,b){
  const out=[];const S=proj.steps;const e=Math.min(S-1,b+3);
  for(let r=0;r<patRows(t);r++){
    for(let s=b;s<=e;s++){
      if(t.pat[s]&&t.pat[s][r]>0){
        const prev=(s===b)?0:(t.pat[s-1]&&t.pat[s-1][r])||0;
        if(!prev)out.push({row:r,step:s,vel:t.pat[s][r]});
      }
    }
  }
  out.sort((a,c)=>a.step-c.step||a.row-c.row);
  return out;
}
export function runEndRow(t,row,s0){
  const S=proj.steps;let s=s0;
  while(s<S&&t.pat[s]&&t.pat[s][row]>0&&(s%SPB()!==0||s===s0))s++;
  return s; // 独占区间 [s0,end)
}
/* n=2/3/4/5/6：每拍 N 等分；n=0：还原成普通网格 */
export function convertRegionRhythm(n){
  n=(n===2||n===3||n===4||n===5||n===6)?n:0;
  const trk=selTrack();
  if(!trk||(trk.kind!=='mel'&&trk.kind!=='drum')){toast('请先点选一条旋律轨或鼓组轨','err');return}
  const isDrum=trk.kind==='drum';
  if(!regionSel||regionSel.ti!==proj.sel){toast('请先在'+(isDrum?'鼓组':'旋律')+'轨上框选“整数拍”区域：点选区工具（或按住 Shift 拖），例如从第 1 拍起点拖到该拍结尾（4 格）','err','marquee');return}
  const from=regionSel.from,to=regionSel.to;
  if(from%4!==0||(to-from+1)%4!==0){toast('请框选整数拍：起点对齐拍的步 0/4/8/12…，长度是 4 的倍数（1 拍=4 格）','err');return}
  for(let b=from;b<=to;b+=4){
    if(Math.floor(b/SPB())!==Math.floor((b+3)/SPB())){toast('选区里有拍跨过小节线（例如 7/8 每小节 14 步）：请改在小节内框选完整拍','err');return} // 7/8 等末组不跨小节
  }
  const U=PREC_U_PER_STEP,per=U*4,part=n?per/n:0; // 每拍 240u；N 等分时值
  const uLo=from*U,uHi=(to+1)*U;
  beginEdit();
  // 先清掉选区内该轨已有的精确时值音符（避免与本次结果叠加残留）
  const kept=[],old=[];
  (trk.prec||[]).forEach(p=>{const u=(p.u||0);if(u>=uLo&&u<uHi)old.push(p);else kept.push(p)});
  trk.prec=kept;
  let changed=0,skipped=0;
  if(!n){
    // 还原成网格：每个精确音符按 round(u/U) 落到最近的格子，力度沿用原值
    const seen={};
    old.forEach(p=>{
      if(p.row==null||p.row<0||p.row>=patRows(trk))return;
      const s=clamp(Math.round((p.u||0)/U),from,to);
      if(trk.pat[s])trk.pat[s][p.row]=clamp(p.vel==null?.8:p.vel,.05,1);
      moveAcc(trk,Math.floor((p.u||0)/U),s,p.row); // 还原成网格：标记跟着落到目标格，原格清空
      const b=from+Math.floor((s-from)/4)*4;
      if(!seen[b]){seen[b]=1;changed++}
    });
  }else if(!isDrum){
    /* 选“来源音”：优先“正好 N 个起音”，其次“一个完整落在本拍内的音”；
       同一行上首尾相接的音会先合并成 1 个，所以已细分过的拍可以再细分（3 连音 → 5 连音）。
       来源音同时包含网格起音与本次摘掉的精确音符，避免“转换一次后网格空了就丢音”。 */
    const pickSource=(src,bE)=>{
      if(!src.length)return null;
      if(src.length===n&&src.every(o=>o.eU<=bE))return src;
      if(src.length===1&&src[0].eU<=bE)return src;
      const mg=[];
      src.forEach(o=>{
        const last=mg[mg.length-1];
        if(last&&last.row===o.row&&last.eU===o.sU){last.eU=Math.max(last.eU,o.eU);last.vel=o.vel}
        else mg.push({row:o.row,vel:o.vel,sU:o.sU,eU:o.eU});
      });
      if(mg.length===1&&mg[0].eU<=bE)return mg;
      if(mg.length===n&&mg.every(o=>o.eU<=bE))return mg;
      return null;
    };
    for(let b=from;b<=to;b+=4){
      const bU=b*U,bE=bU+per;
      const pn=old.filter(p=>{const u=p.u||0;return u>=bU&&u<bE}); // 本拍内原有（已被摘掉）的精确音符
      const src=[];
      // acc：来源音各自带上自己那一格的升降号（网格音取它所在的格，精确音取 floor(u/60) 那一格）
      beatOnsets(trk,b).forEach(o=>src.push({row:o.row,vel:o.vel,sU:o.step*U,eU:runEndRow(trk,o.row,o.step)*U,grid:true,step:o.step,acc:accOf(trk,o.step,o.row)}));
      pn.forEach(p=>src.push({row:p.row,vel:p.vel,sU:p.u||0,eU:(p.u||0)+(p.durU||U),acc:accOf(trk,Math.floor((p.u||0)/U),p.row)}));
      if(!src.length)continue;                       // 空拍：不算“跳过”
      src.sort((a,c)=>a.sU-c.sU||a.row-c.row);
      const use=pickSource(src,bE);
      if(!use){pn.forEach(p=>trk.prec.push(p));skipped++;continue} // 转不了就原样放回，不丢音
      src.forEach(o=>{if(o.grid){const e=Math.round(o.eU/U);for(let s=o.step;s<e;s++){if(trk.pat[s])trk.pat[s][o.row]=0;dropAccAt(trk,s,o.row)}}}); // 网格音被摘掉 → 标记一起摘
      // N 个来源音 → 一一对应；只有 1 个来源音（含合并后的）→ 同音 N 等分
      const emit=(use.length===n)?use:Array.from({length:n},()=>({row:use[0].row,vel:use[0].vel,acc:use[0].acc}));
      emit.forEach((o,i)=>{
        trk.prec.push({row:o.row,u:bU+i*part,durU:part,vel:o.vel});
        // 标记跟到“该精确音符所在的格”（fireStep 正是按 floor(p.u/60) 这一步去取偏移）
        setAcc(trk,Math.floor((bU+i*part)/U),o.row,o.acc||0);
      });
      changed++;
    }
  }else{
    // 鼓：同一拍内某一行恰好 N 个点（网格点 + 已细分的精确音符）→ 改成 N 等分；其余行/拍不动
    // （鼓组按音色行发声、没有音高 → 不存在 acc，也就没有需要搬运的标记）
    for(let b=from;b<=to;b+=4){
      const bU=b*U,bE=bU+per;
      const pn=old.filter(p=>{const u=p.u||0;return u>=bU&&u<bE});
      const rest=pn.slice();
      let hit=false;
      for(let r=0;r<KIT.length;r++){
        const src=[];
        for(let s=b;s<=b+3;s++){if(trk.pat[s]&&trk.pat[s][r]>0)src.push({s:s,vel:trk.pat[s][r],grid:true})}
        pn.forEach(p=>{if(p.row===r)src.push({vel:p.vel,prec:p})});
        if(src.length!==n)continue;
        src.forEach(o=>{if(o.grid)trk.pat[o.s][r]=0});
        src.forEach((o,i)=>{trk.prec.push({row:r,u:bU+i*part,durU:part,vel:o.vel})});
        src.forEach(o=>{if(o.prec){const i=rest.indexOf(o.prec);if(i>=0)rest.splice(i,1)}});
        changed++;hit=true;
      }
      rest.forEach(p=>trk.prec.push(p));            // 没转换的行：原样放回
      let had=pn.length>0;
      for(let r=0;r<KIT.length&&!had;r++)for(let s=b;s<=b+3;s++){if(trk.pat[s]&&trk.pat[s][r]>0){had=true;break}}
      if(!hit&&had)skipped++;
    }
  }
  pruneTrackPrec(trk);
  commitEdit();
  structural(true);rebuildEvents();markDirtyUI();
  const what=n?(isDrum?'改成 '+n+' 等分（每音 '+part+'u = 1/'+n+' 拍）':'改成 '+n+' 连音（每音 '+part+'u = 1/'+n+' 拍）'):'还原成网格';
  toast(changed
    ?'已把 '+(isDrum?changed+' 个鼓行':changed+' 拍')+what+' · 转换 '+changed+(isDrum?' 行':' 拍')+' / 跳过 '+skipped+' 拍，其余声部不变'
    :'没有可转换的拍（转换 0 拍 / 跳过 '+skipped+' 拍）：'+(n?(isDrum?'每行需要正好 '+n+' 个点（该拍内）':'每拍准备 '+n+' 个起音，或 1 个完整落在拍内的音（自动同音 '+n+' 等分）'):'选区内没有精确时值音符')+'，再试一次','ok','quaver');
}
/* 在格子上把精确时值音符画成“按格内实际位置/时值”的细条标记 */
export function markRhythmUI(){
  try{
    if(!proj._uiCache||!proj._uiCache.cells)return;
    const rowsOf=patRows;
    proj.tracks.forEach((t,ti)=>{
      if((t.kind!=='mel'&&t.kind!=='drum')||!t.prec||!t.prec.length)return;
      const rows=rowsOf(t);
      t.prec.forEach(p=>{
        if(p.row==null||p.row<0||p.row>=rows)return;
        const durU=Math.max(1,p.durU||PREC_U_PER_STEP);
        let uStart=p.u,rem=durU;
        while(rem>0&&uStart>=0){
          const step=Math.floor(uStart/PREC_U_PER_STEP);
          if(step<0||step>=proj.steps)break;
          const fracIn=(uStart%PREC_U_PER_STEP)/PREC_U_PER_STEP; // 本格内已走过的比例
          const room=1-fracIn;                                  // 本格剩余宽度(以格为单位)
          const take=Math.min(room,rem/PREC_U_PER_STEP);        // 本格内覆盖宽度
          const cell=proj._uiCache.cells[ti]&&proj._uiCache.cells[ti][p.row]&&proj._uiCache.cells[ti][p.row][step];
          if(cell){cell.classList.add('tribar');cell.style.setProperty('--tx',(fracIn*100).toFixed(1)+'%');cell.style.setProperty('--tw',Math.max(2,take*100).toFixed(1)+'%')}
          uStart+=take*PREC_U_PER_STEP;rem-=take*PREC_U_PER_STEP;
        }
      });
    });
  }catch(e){}
}
export function trimPrecAt(ti,r,s){
  const t=proj.tracks[ti];
  if(t&&t.prec&&t.prec.length)t.prec=t.prec.filter(p=>!(p.row===r&&Math.floor(p.u/PREC_U_PER_STEP)===s));
}
export function setCellVal(ti,r,s,val,noPaint){
  const t=proj.tracks[ti];if(!t)return;
  if(!t.pat[s])return;
  trimPrecAt(ti,r,s); // 手改该格 → 清掉同格的精确音符
  const nv=clamp(val,0,1);
  t.pat[s][r]=nv;
  if(!(nv>0))setAcc(t,s,r,0); // 擦除音符时一并清掉该格的升降号，避免留下“没有音符的孤儿 acc”
  if(!noPaint)paintOne(ti,r,s);
  rebuildSoon();
}
export function cellPaintStart(ev){
  const pc=ev.target.closest('.pc');if(!pc)return;
  const ti=+pc.dataset.ti,s=+pc.dataset.s;
  selDownX=ev.clientX||0;selDownY=ev.clientY||0;selDragArmed=false; // “单击 vs 拖动”基准点（见 passedDragThreshold）
  setAccFocus(ti,+pc.dataset.r,s); // 任何一次点中（左/右键）都记下“焦点格”：Shift+↑/↓ 以它为目标
  if(ev.button===2)return;         // 右键：不再直接擦除，改由右键菜单统一入口（见 openAccMenu 的「擦除音符」）
  if(ev.altKey){ // Alt+单击 = 给“粘贴”定位一个起点（不画画）
    ev.preventDefault();
    beginRegionSel(ti,s);
    toast('已定位粘贴起点：第 '+(Math.floor(s/SPB())+1)+' 小节第 '+(s%SPB()+1)+' 步，按「粘贴」/ Ctrl+V','ok','pin');
    return;
  }
  if(ev.shiftKey&&ev.button!==2&&drawTool!=='select'){ // Shift 按住 = 直接框选（任何工具下），拖出去选一段
    ev.preventDefault();
    const rRow=+pc.dataset.r;
    const t=proj.tracks[ti];
    shiftSel={ti,r:rRow,s,cur:(t&&t.pat[s]&&t.pat[s][rRow])||0,done:false};
    return;
  }
  if(drawTool==='select'){ // 选区：只框不编辑
    ev.preventDefault();
    beginRegionSel(ti,s);
    return;
  }
  beginEdit();
  if(regionSel)clearRegionUI(); // 切回画/擦时清掉旧选区高亮
  const r=+pc.dataset.r;
  const t=proj.tracks[ti];
  const cur=t.pat[s]?t.pat[s][r]:0;
  ev.preventDefault();
  paint.on=true;
  if(drawTool==='erase'){
    paint.erase=true;
    setCellVal(ti,r,s,0);
  }else{
    paint.erase=cur>0; // 从已激活格开始拖 = 擦除
    setCellVal(ti,r,s,paint.erase?0:.8);
  }
}
export function cellPaintMove(ev){
  // 文件管理器式：只有“按住左键（或触屏/笔按下）”拖动才算框选/绘制；仅悬停不触发任何选择
  const pressed=ev.buttons!==undefined?!!(ev.buttons&1):true;
  if(!pressed)return;
  if(drawTool==='select'){
    const pc=ev.target.closest('.pc');if(!pc)return;
    // 单击只选这一列（1 步）：位移没过阈值就当作“还没开始拖”，不扩展选区
    if(!selDragArmed){
      if(!passedDragThreshold(ev))return;
      selDragArmed=true;
    }
    extendRegionSel(+pc.dataset.ti,+pc.dataset.s);
    return;
  }
  if(shiftSel){
    const pc=ev.target.closest('.pc');if(!pc)return;
    // 同上：Shift+单击（含手抖）不进入框选 → cellPaintEnd 仍按“原地单击”处理（亮音=切重音 / 空格=选 1 步）
    if(!selDragArmed){
      if(!passedDragThreshold(ev))return;
      selDragArmed=true;
    }
    const ti=+pc.dataset.ti;
    if(!shiftSel.done){
      shiftSel.done=true;
      beginRegionSel(shiftSel.ti,shiftSel.s); // 从按下的那一格开始框
    }
    extendRegionSel(ti,+pc.dataset.s); // 跨轨自动另起
    return;
  }
  if(!paint.on)return;
  const pc=ev.target.closest('.pc');if(!pc)return;
  const ti=+pc.dataset.ti,r=+pc.dataset.r,s=+pc.dataset.s;
  const val=paint.erase?0:.8;
  const t=proj.tracks[ti];
  if(t.pat[s][r]===val)return;
  setCellVal(ti,r,s,val);
}
export function cellPaintEnd(){
  selDragArmed=false; // 一次手势结束：下次按下重新按阈值判定“单击还是拖动”
  if(shiftSel){
    const ss=shiftSel;shiftSel=null;
    if(!ss.done){ // 原地单击：亮音=切重音/普通；空位或橡皮=选中这一格或擦除
      const t=proj.tracks[ss.ti];
      if(drawTool==='erase'){
        beginEdit();setCellVal(ss.ti,ss.r,ss.s,0);commitEdit();
      }else if(ss.cur>0){
        beginEdit();setCellVal(ss.ti,ss.r,ss.s,ss.cur>=.9?.8:.95);commitEdit();
      }else{
        beginRegionSel(ss.ti,ss.s);
      }
    }
    return;
  }
  if(paint.on){paint.on=false;rebuildEvents();try{refreshRhythmMarkers()}catch(e){}}
  commitEdit();
}
/* =========================================================================
   升降号（acc：♯ / ♭ / ♮）—— 焦点格 与 框选 两种作用范围，统一入口 applyAcc()
   · 数据：t.acc = {[step]:{[row]:-1|0|1}}（稀疏；读写一律走 theory.js 的 accOf / setAcc）
   · 音高：state.js 的 rowMidiAt(t,r,step) = rowMidi(t,r) + accOf()；播放/导出侧的现算见 audio/engine.js
   · 触发：Shift+↑/↓ 为主，右键菜单兜底；只新增 class，不改任何既有 id/class
   ========================================================================= */
function clearAccFocus(){
  if(accFocusCell){
    accFocusCell.classList.remove('accFocus');
    // 加固：refocusAccCell() 会给格子临时加 tabindex=-1 并聚焦，收焦点时一并撤掉 ——
    // 否则那个 DOM 焦点会留着，命中全站 :focus-visible{outline:2px solid var(--ring);outline-offset:2px}
    // 的“正偏移”青框（cw 小的时候看上去比格子宽 1.5~2 倍）。removeAttribute 不一定能撤销焦点，
    // 所以显式 blur 一次。
    try{accFocusCell.removeAttribute('tabindex');accFocusCell.blur()}catch(e){}
  }
  accFocusCell=null;accFocus=null;
}
function setAccFocus(ti,r,s){
  if(accFocus&&accFocus.ti===ti&&accFocus.r===r&&accFocus.s===s)return;
  if(accFocusCell)accFocusCell.classList.remove('accFocus');
  accFocusCell=null;accFocus={ti,r,s};
  const c=proj._uiCache&&proj._uiCache.cells?proj._uiCache.cells[ti]:null;
  const cell=(c&&c[r])?c[r][s]:null;
  if(cell){cell.classList.add('accFocus');accFocusCell=cell}
}
/* 作用范围：有选区 → 选区步区间内该轨所有“有音符”的格；否则 → 焦点格（必须本身是音符） */
function accScope(){
  const selT=(regionSel&&regionSel.ti>=0)?proj.tracks[regionSel.ti]:null;
  if(selT){
    if(selT.kind!=='mel')return {err:'drum'};
    const list=[];
    for(let s=regionSel.from;s<=regionSel.to;s++){
      const col=selT.pat[s];if(!col)continue;
      for(let r=0;r<col.length;r++)if(col[r]>0)list.push({ti:regionSel.ti,r,s});
    }
    return {list,scope:'sel'};
  }
  const f=accFocus,t=f?proj.tracks[f.ti]:null;
  if(f&&t&&t.kind!=='mel')return {err:'drum'};
  if(f&&t&&t.pat[f.s]&&t.pat[f.s][f.r]>0)return {list:[{ti:f.ti,r:f.r,s:f.s}],scope:'cell'};
  return {list:[],scope:'none'};
}
function paintAccCell(ti,r,s){
  const c=proj._uiCache&&proj._uiCache.cells?proj._uiCache.cells[ti]:null;
  const cell=(c&&c[r])?c[r][s]:null;
  if(cell)applyCell(cell,ti,r,s);
}
function refocusAccCell(){
  const f=accFocus;if(!f)return;
  const c=proj._uiCache&&proj._uiCache.cells?proj._uiCache.cells[f.ti]:null;
  const cell=(c&&c[f.r])?c[f.r][f.s]:null;
  if(!cell)return;
  try{cell.setAttribute('tabindex','-1');cell.focus({preventScroll:true})}catch(e){}
}
/* 统一入口。dir：1=升 0=还原 -1=降；mode：'toggle'=键盘单格（反号归零）/ 'set'=选区·菜单（幂等设值） */
export function applyAcc(dir,mode){
  const sc=accScope();
  if(sc.err==='drum'){toast('鼓组轨没有音高，不支持升降号','err','drum');return false}
  const list=sc.list||[];
  if(!list.length){toast('先点一下音符格（或框选一段），再按 Shift+↑ / Shift+↓ 加升降号','err','music');return false}
  const single=(sc.scope==='cell');
  const rowsByTi={};
  beginEdit();
  list.forEach(({ti,r,s})=>{
    const t=proj.tracks[ti];if(!t)return;
    const cur=accOf(t,s,r);
    let v=dir;
    if(mode==='toggle'&&single&&cur===-dir)v=0; // 键盘单格：反号 → 归零；同号/无号 → 设为 dir
    if(cur!==v)setAcc(t,s,r,v);
    (rowsByTi[ti]||(rowsByTi[ti]=[])).push(r);
    paintAccCell(ti,r,s);
  });
  Object.keys(rowsByTi).forEach(k=>relabelRowsAt(+k,Array.from(new Set(rowsByTi[k]))));
  if(single&&list.length===1){ // 单格改完立刻试听新音高：听得见才算真的改对了
    const p=list[0],t=proj.tracks[p.ti];
    try{auditionTrack(t,rowMidiAt(t,p.r,p.s),.9)}catch(e){}
  }
  rebuildEvents(); // proj._ev 是按“每格现算后缓存”生成的 → acc 变了必须重建，否则听到的还是旧音高
  markDirtyUI();
  commitEdit();
  const what=dir===1?'♯ 升半音':(dir===-1?'♭ 降半音':'♮ 还原');
  try{hooks.toolbar?.setPosStatus?.(what+' · '+list.length+(sc.scope==='sel'?' 格（选区）':' 格'),1600)}catch(e){}
  return true;
}
/* ---------- 升降号“跟着音符走”的两个小工具（量化 / 细分 / 复制粘贴共用同一套语义） ----------
   · moveAcc：音符从 src 步搬到 dst 步时，把它那一格的标记一起搬；源格一律清空（不留孤儿键），
     目标格以“搬来的值”为准——搬来的值可能是 0（本来没标记），此时目标格的旧标记也会被清掉。
   · dropAccAt：音符被删除（量化去重、擦除等）时清掉该格标记。
   两者都只对旋律轨生效（鼓组没有音高，也就没有升降号）。 */
function moveAcc(t,srcStep,dstStep,r){
  if(!t||t.kind!=='mel')return;
  const v=accOf(t,srcStep,r);
  if(!v&&!accOf(t,dstStep,r))return; // 两端都没有标记 → 一次写入都不做
  setAcc(t,srcStep,r,0);
  setAcc(t,dstStep,r,v);
}
/* 整段（音符可能横跨多格）一起搬：先快照源区间、清空源区间，再写目标区间。
   必须先快照——源与目标区间可能重叠（量化只挪一两格），边搬边读会串值。 */
function moveAccRun(t,srcStart,dstStart,len,r){
  if(!t||t.kind!=='mel')return;
  const vals=[];let any=false;
  for(let i=0;i<len;i++){const v=accOf(t,srcStart+i,r);vals.push(v);if(v)any=true}
  if(!any){
    let dstHas=false;
    for(let i=0;i<len;i++)if(accOf(t,dstStart+i,r)){dstHas=true;break}
    if(!dstHas)return; // 源无标记、目标也无旧标记 → 无事可做
  }
  for(let i=0;i<len;i++)setAcc(t,srcStart+i,r,0);
  for(let i=0;i<len;i++)setAcc(t,dstStart+i,r,vals[i]);
}
function dropAccAt(t,step,r){
  if(t&&t.kind==='mel'&&accOf(t,step,r))setAcc(t,step,r,0);
}
/* ---------- 右键菜单（兜底入口；运行时创建，条目复用既有 .mi 样式） ---------- */
let accMenu=null;
function accMenuOpen(){return !!(accMenu&&accMenu.classList.contains('open'))}
export function closeAccMenu(){ if(accMenuOpen())accMenu.classList.remove('open') }
function ensureAccMenu(){
  if(accMenu)return accMenu;
  const m=el('div','pcMenu');
  m.setAttribute('role','menu');
  m.setAttribute('aria-label','升降号 / 音符操作');
  m.addEventListener('click',e=>e.stopPropagation()); // 点菜单内部不算“点别处”，不收起
  m.addEventListener('keydown',e=>{
    const items=$$('.pcMenu .mi');
    const i=items.indexOf(document.activeElement);
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault();
      const n=(i+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;
      if(items[n])items[n].focus();
    }else if(e.key==='Home'){e.preventDefault();if(items[0])items[0].focus()}
    else if(e.key==='End'){e.preventDefault();if(items.length)items[items.length-1].focus()}
    else if(e.key==='Escape'){e.preventDefault();closeAccMenu();refocusAccCell()}
  });
  document.body.appendChild(m);
  document.addEventListener('click',()=>closeAccMenu()); // 点别处收起
  document.addEventListener('scroll',()=>closeAccMenu(),true); // 滚动收起（滚动后光标位置会失真）
  accMenu=m;
  return m;
}
/* 每次打开都重建条目：作用范围提示（单格/选区）要跟着当前状态变 */
function buildAccMenu(m){
  const sc=accScope();
  const list=sc.list||[];
  const f=accFocus;
  const where=(sc.scope==='sel')?('选区 · '+list.length+' 个音符')
    :((f&&proj.tracks[f.ti])?'单格 · 行'+(f.r+1)+' 第'+(f.s+1)+'步':'未选中音符格');
  m.innerHTML='';
  m.appendChild(el('div','pcMenuHd',where));
  const item=(glyph,txt,key,fn)=>{
    const b=el('button','mi','');
    b.type='button';b.setAttribute('role','menuitem');
    b.innerHTML='<span class="accGly">'+glyph+'</span><span class="accTxt">'+txt+'</span>'+(key?'<small>'+key+'</small>':'');
    b.addEventListener('click',e=>{
      e.stopPropagation();
      closeAccMenu();
      if(fn())refocusAccCell();
    });
    return b;
  };
  m.appendChild(item('♯','升半音','Shift + ↑',()=>applyAcc(1,'set')));
  m.appendChild(item('♭','降半音','Shift + ↓',()=>applyAcc(-1,'set')));
  m.appendChild(item('♮','还原','',()=>applyAcc(0,'set')));
  m.appendChild(el('div','pcSep',''));
  m.appendChild(item('✕','擦除音符','Ctrl + Z 可撤销',()=>{
    const s2=accScope(),lt=s2.list||[];
    if(!lt.length){toast('先点一下音符格（或框选一段）','err','music');return false}
    const rowsByTi={};
    beginEdit();
    lt.forEach(({ti,r,s})=>{
      setCellVal(ti,r,s,0); // 擦除会同时清掉该格的 acc（见 setCellVal）
      (rowsByTi[ti]||(rowsByTi[ti]=[])).push(r);
    });
    Object.keys(rowsByTi).forEach(k=>relabelRowsAt(+k,Array.from(new Set(rowsByTi[k]))));
    rebuildEvents();markDirtyUI();commitEdit();
    try{hooks.toolbar?.setPosStatus?.('✕ 已擦除 '+lt.length+' 个音符',1600)}catch(e){}
    return true;
  }));
  m.appendChild(item('↩','撤销','Ctrl + Z',()=>{
    if(!undoH.stack.length){toast('没有可撤销的操作');return false}
    doUndo();return true;
  }));
  // 键盘无障碍：菜单项是原生 <button>，Tab 可达、回车/空格可用
  m.querySelectorAll('.mi').forEach(b=>b.setAttribute('aria-label',b.textContent.trim()));
}
function openAccMenu(x,y){
  const m=ensureAccMenu();
  buildAccMenu(m);
  m.classList.add('open');
  const w=m.offsetWidth||190,h=m.offsetHeight||190;
  m.style.left=Math.max(6,Math.min(x,innerWidth-w-6))+'px';
  m.style.top=Math.max(6,Math.min(y,innerHeight-h-6))+'px';
  const first=m.querySelector('.mi');
  if(first)first.focus(); // 键盘：打开即把焦点送进菜单第一项
}
/* 右键 .pc：先记焦点，再开菜单（原生菜单已由 toolbar.js 拦掉，这里再拦一次，顺序无关） */
document.addEventListener('contextmenu',e=>{
  const pc=(e.target&&e.target.closest)?e.target.closest('.pc'):null;
  if(!pc)return;
  e.preventDefault();
  setAccFocus(+pc.dataset.ti,+pc.dataset.r,+pc.dataset.s);
  openAccMenu(e.clientX,e.clientY);
});
/* Shift+↑ / Shift+↓：加 / 降半音（输入框、下拉、可编辑区、弹窗里一律让给原生行为） */
document.addEventListener('keydown',e=>{
  if(hooks.view && hooks.view.active && hooks.view.active()) return;
  if(e.key!=='ArrowUp'&&e.key!=='ArrowDown')return;
  if(!e.shiftKey||e.ctrlKey||e.metaKey||e.altKey)return;
  const tg=e.target,tag=((tg&&tg.tagName)||'').toLowerCase();
  if(tag==='input'||tag==='select'||tag==='textarea')return;
  if(tg&&tg.isContentEditable)return;
  if(document.querySelector('.modal-overlay'))return; // 教程/弹窗打开时不抢键
  if(accMenuOpen())return;                            // 菜单打开时 ↑/↓ 是选项导航
  const inTl=!!(tg&&tg.closest&&tg.closest('#timeline'));
  if(!inTl&&!accFocus&&!(regionSel&&regionSel.ti>=0))return; // 不在时间线语境里 → 不抢
  e.preventDefault();
  applyAcc(e.key==='ArrowUp'?1:-1,'toggle');
});
/* ---------- 量化：把音符吸附到 1/16 · 1/8 · 1/4 网格（保留力度）
   支持“区域量化”：先用选区工具（或按住 Shift 拖选）框选一段，再点吸附 就只量化这段；
   没有选区则量化整首。量化前实时预估，量化后把被移动的音符闪绿提示。---------- */
export function quantScope(){
  const hasSel=regionSel&&regionSel.ti>=0&&!!proj.tracks[regionSel.ti];
  return {
    hasSel,
    qFrom:hasSel?regionSel.from:0,
    qTo:hasSel?regionSel.to:proj.steps-1,
    grid:parseInt(($('#quantGrid')||{}).value)||1,
    str:(()=>{const raw=parseFloat(($('#quantStr')||{}).value);return (isNaN(raw)?100:raw)/100})(),
    S:proj.steps
  };
}
/* 吸附目标：只在本小节内部找网格点（不跨小节），再按强度靠拢 */
export function snapToGrid(s,grid,str,qFrom,qTo){
  const barLen=SPB();
  const bar=Math.floor(s/barLen);
  let g=Math.round((s%barLen)/grid);
  while(g*grid>barLen-1)g--;
  const target=bar*barLen+Math.max(0,g*grid);
  const t=Math.max(qFrom,Math.min(qTo,target));
  return Math.max(qFrom,Math.min(qTo,s+Math.round((t-s)*str)));
}
/* 预估：范围内有多少个音符“不在所选网格上”（只读、不修改） */
// 注意：与 applyQuantize / estimateQuantMoves 保持同步
export function estimateQuantMoves(){
  try{
    const sc=quantScope();
    if(sc.grid===1||!proj||!proj.tracks.length)return 0;
    const {qFrom,qTo,grid,str,S}=sc;
    const snap=s=>snapToGrid(s,grid,str,qFrom,qTo);
    const tracks=sc.hasSel?[proj.tracks[regionSel.ti]]:proj.tracks;
    let n=0;
    tracks.forEach(t=>{
      if(!t)return;
      const rows=patRows(t);
      if(t.kind==='mel'){
        for(let r=0;r<rows;r++){
          let s=0;
          while(s<S){
            if(s>qTo)break;
            if(t.pat[s]&&t.pat[s][r]>0){
              const runStart=s;let len=1;
              while(s+len<S&&(s+len)%SPB()!==0&&t.pat[s+len][r]>0)len++;
              if(runStart>=qFrom){
                const ns=snap(runStart);
                const ns2=Math.min(ns,Math.max(qFrom,qTo-len+1));
                if(ns2!==runStart)n++;
              }
              s=runStart+len;
            }else s++;
          }
        }
      }else{
        for(let r=0;r<rows;r++)for(let s=qFrom;s<=qTo;s++){
          if(t.pat[s]&&t.pat[s][r]>0&&snap(s)!==s)n++;
        }
      }
    });
    return n;
  }catch(e){return 0}
}
export function updateQuantEst(){
  try{
    const el=document.getElementById('quantEst');
    if(!el)return;
    const sc=quantScope();
    if(sc.grid===1){el.textContent='选 1/8 或 1/4 才能吸附';el.style.color='var(--mut)';el.title='当前 1/16=原始网格，无法吸附';return}
    const n=estimateQuantMoves();
    const head=sc.hasSel?'选中段':'整曲';
    el.innerHTML=n>0?head+' · 预计移 ~'+n+' 处':head+' · '+icon('check')+'已对齐';
    el.style.color=n>0?'var(--good)':'#35b97c';
    el.title=(sc.hasSel?'只量化框选的这一段':'量化整首')+' · '+(sc.grid===2?'1/8':(sc.grid===4?'1/4':'1/16'))+' 网格 · 强度 '+Math.round(sc.str*100)+'%';
  }catch(e){}
}
/* 量化结果：把被移动的音符闪绿，便于确认动了哪里 */
export function flashQuantCells(cells){
  if(!cells||!cells.length)return;
  const list=[];
  cells.forEach(ci=>{
    if(!proj._uiCache||!proj._uiCache.cells)return;
    const arrs=proj._uiCache.cells[ci.ti];
    const cell=arrs&&arrs[ci.r]&&arrs[ci.r][ci.s];
    if(cell){list.push(cell);cell.classList.add('qflash')}
  });
  setTimeout(()=>{list.forEach(c=>c.classList.remove('qflash'))},1600);
}
// 注意：与 applyQuantize / estimateQuantMoves 保持同步
export function applyQuantize(){
  const sc=quantScope();
  const {hasSel,qFrom,qTo,grid,str,S}=sc;
  if(grid===1){toast('当前网格选的是 1/16（原样），无需吸附','ok');return}
  const need=estimateQuantMoves();
  if(need===0){
    toast((hasSel?'选中区域内':'当前音符')+'都已在 '+ (grid===2?'1/8':(grid===4?'1/4':'1/16')) +' 网格上，无需移动','ok','check');
    return;
  }
  beginEdit();
  let moved=0,merged=0;
  const movedCells=[];
  const snap=s=>snapToGrid(s,grid,str,qFrom,qTo);
  const tracks=hasSel?[proj.tracks[regionSel.ti]]:proj.tracks;
  const canPlace=(pat,r,oldStart,newStart,len)=>{
    for(let i=0;i<len;i++){
      const st=newStart+i;
      if(st<qFrom||st>qTo)return false;
      if(pat[st][r]>0&&(st<oldStart||st>=oldStart+len))return false;
    }
    return true;
  };
  tracks.forEach(t=>{
    if(!t)return;
    const ti=proj.tracks.indexOf(t);
    const rows=patRows(t);
    if(t.kind==='mel'){
      for(let r=0;r<rows;r++){
        let s=0;
        while(s<S){
          if(s>qTo)break;
          const v=t.pat[s]&&t.pat[s][r];
          if(v>0){
            const runStart=s;
            let len=1;while(s+len<S&&(s+len)%SPB()!==0&&t.pat[s+len][r]>0)len++;
            const wholeIn=runStart>=qFrom&&runStart+len-1<=qTo; // 整段都在区域里才处理
            if(wholeIn){
              const ns=snap(runStart);
              const ns2=Math.min(ns,Math.max(qFrom,qTo-len+1));
              if(ns2!==runStart){
                if(canPlace(t.pat,r,runStart,ns2,len)){ // 目标空位 → 移动
                  const vals=[];for(let i=0;i<len;i++)vals.push(t.pat[runStart+i][r]);
                  for(let i=0;i<len;i++)t.pat[runStart+i][r]=0;
                  for(let i=0;i<len;i++)t.pat[ns2+i][r]=vals[i];
                  moveAccRun(t,runStart,ns2,len,r); // 升降号跟着整段一起搬（源格清空、目标格以搬来的值为准）
                  moved++;movedCells.push({ti,r,s:ns2});s=ns2;
                }else{ // 目标已被同音占住 → 标准“去重”：移除这段重复离格音（可撤销）
                  for(let i=0;i<len;i++)t.pat[runStart+i][r]=0;
                  for(let i=0;i<len;i++)dropAccAt(t,runStart+i,r); // 音符没了 → 标记也不留
                  merged++;movedCells.push({ti,r,s:runStart,rm:true});
                }
              }
            }
            s=runStart+len;
          }else s++;
        }
      }
    }else{
      for(let r=0;r<rows;r++)for(let s=qFrom;s<=qTo;s++){
        const v=t.pat[s]&&t.pat[s][r];
        if(!v)continue;
        const ns=snap(s);
        if(ns===s)continue;
        if(!(t.pat[ns]&&t.pat[ns][r])){ // 目标空位 → 移动
          t.pat[s][r]=0;t.pat[ns][r]=v;moveAcc(t,s,ns,r);moved++;movedCells.push({ti,r,s:ns});
        }else{ // 与网格上同音重复 → 去掉这颗离格音
          t.pat[s][r]=0;dropAccAt(t,s,r);merged++;movedCells.push({ti,r,s,rm:true});
        }
      }
    }
  });
  paintAll();rebuildEvents();commitEdit();
  flashQuantCells(movedCells);
  const gName=grid===2?'1/8':(grid===4?'1/4':'1/16');
  const where=hasSel?'第 '+(Math.floor(qFrom/SPB())+1)+((Math.floor(qFrom/SPB())!==Math.floor(qTo/SPB()))?'–'+(Math.floor(qTo/SPB())+1):'')+' 小节':'整曲';
  const leftOver=need-moved-merged;
  updateQuantEst();
  const leftTxt=(merged>0?'、去重合并 '+merged+' 处':'')+(leftOver>0?'，'+leftOver+' 处位置放不下已保留':'');
  toast('量化完成：'+where+' 内 '+need+' 处离网格 → 移动 '+moved+' 处（绿闪）'+leftTxt+' · '+gName+' · 强度 '+Math.round(str*100)+'%','ok','target');
}
export function previewDrum(idx){
  if(!ensureAudio())return;
  setGate(true,true);
  const k=KIT[idx];
  drumVoice(actx,A.master,actx.currentTime+.01,k.id,.95,{vol:.9,rev:.12});
}
/* 变更节流：重建事件 + 自动存档 */
export const rebuildSoon=debounce(()=>{if(proj._ev)rebuildEvents();try{refreshRhythmMarkers()}catch(e){}},90);
