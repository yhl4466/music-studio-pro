/* [toolbar.js] 新版 DAW 顶栏/菜单/帮助/保存 UI（不依赖旧网格时间线）。 */
import { proj, setProj, selTrack, meterN, meterD, meterLabel, isStraightFourFour, demoProject } from '../core/state.js';
import { ROLES, ENGINE_NAMES, KEY_NAMES, SCALES, SCALE_NAMES, KIT, noteNameOf } from '../core/theory.js';
import { $, el, clamp, toast, icon, UI, hooks } from '../core/util.js';
import { LS_KEY, LIB_KEY, libRead, libWrite, libMeta, clockText } from '../core/storage.js';
import { eqState, applyEqUI, setMasterVol, ensureAudio, applyTrackVolBus } from '../audio/master.js';
import { Play, metroOn, setMetroOn, loopOn, setLoopOn, togglePlay, stopPlay, rebuildEvents, seekToTime } from '../audio/engine.js';
import { AI, AI_STYLES, aiSeedLocked, setAiSeedLocked } from '../ai/styles.js';
import { aiComposeAll, aiRegenTrack, aiExtendTrack, aiStyleTransfer } from '../ai/compose.js';
import { serializeProject, applyProjectData, autosaveNow, loadAutosave, quickSave, quickLoad, saveProjectFile, onFileImport, beginEdit, commitEdit, doUndo, doRedo, refreshUndoUI, afterLoad, markDirtyUI, onSaveState, saveStatus } from '../io/project.js';
import { hasSponsor, readSponsorUrl } from './sponsor.js';
import { shareLink } from '../io/share.js';
import { exportMidiUI, importMidiUI } from '../io/midi.js';
import { exportWavUI } from '../io/wav.js';
import { setTab, renderInspector, randomizePatch } from './sidebar.js';
import { openAudioTranscribe } from './transcribe.js';
import { updateSeekUI, bindScrubber, followOn, setFollowOn } from './seek.js';
import { renderPiano, sizePianoKeys, alignPianoToTrack, pianoOctMove, onKey, onKeyUp, bindPiano, togglePiano } from './piano.js';
import { newDawTrack } from '../core/daw-state.js';

const SIDE_KEY = 'mpSidebarOpen';
function readSideOpen(){ try{ return localStorage.getItem(SIDE_KEY) === '1' }catch(e){ return false } }
function setSideOpen(on, persist){
  if (!UI.side) return;
  UI.side.classList.remove('hidden');
  UI.side.classList.toggle('open', !!on);
  const btn = $('#sideToggle');
  if (btn){ btn.classList.toggle('on', !!on); btn.setAttribute('aria-expanded', on ? 'true' : 'false'); btn.title = on ? '收起右侧面板' : '展开右侧面板'; }
  if (persist !== false){ try{ localStorage.setItem(SIDE_KEY, on ? '1' : '0') }catch(e){} }
}

let posStatusTimer = 0;
export function setPosStatus(text, keepMs){
  if (!UI.posSub) return;
  UI.posSub.textContent = text || '就绪';
  if (posStatusTimer){ clearTimeout(posStatusTimer); posStatusTimer = 0; }
  if (keepMs) posStatusTimer = setTimeout(() => { posStatusTimer = 0; setPosStatus(Play.playing ? '播放中' : (Play.hasStarted ? '已暂停' : '就绪')); }, keepMs);
}
function syncPosStatus(){ if (!posStatusTimer) setPosStatus(Play.playing ? '播放中' : (Play.hasStarted ? '已暂停' : '就绪')); }

export function refreshMeterUI(){ const s = document.getElementById('meterSel'); if (s) s.value = meterLabel(); }
export function applyMeter(n, d){
  n = clamp(Math.round(n), 1, 16);
  d = [1,2,4,8,16].indexOf(d) >= 0 ? d : 4;
  if (n === (proj.meterN || 4) && d === (proj.meterD || 4)) return;
  beginEdit(); proj.meterN = n; proj.meterD = d; commitEdit(); markDirtyUI();
  refreshMeterUI(); try{ hooks.ui?.structural?.(true) }catch(e){}
}
export function setMeterFromUI(){ const s = document.getElementById('meterSel'); if (!s) return; const a = String(s.value).split('/'); applyMeter(+a[0], +a[1]); }

function syncDurationUI(){
  const v = Math.max(1, Math.round(+proj.duration || 0));
  const n = document.getElementById('durN'), l = document.getElementById('durV');
  if (n && document.activeElement !== n) n.value = v;
  if (l) l.textContent = v;
}
export function syncBpmUI(){
  if (UI.bpm) UI.bpm.value = proj.bpm;
  if (UI.bpmNum) UI.bpmNum.value = proj.bpm;
}
export function syncAllUI(){
  syncBpmUI(); refreshMeterUI();
  if (UI.swing){ UI.swing.value = proj.swing; UI.swingV.textContent = proj.swing + '%'; }
  syncDurationUI();
  if (UI.masterVol){ UI.masterVol.value = Math.round(proj.masterVol * 100); UI.masterV.textContent = Math.round(proj.masterVol * 100); }
  try{ setMasterVol(proj.masterVol) }catch(e){}
  if (UI.loopBtn) UI.loopBtn.classList.toggle('on', loopOn);
  if (UI.metroBtn) UI.metroBtn.classList.toggle('on', metroOn);
  updateSeekUI(Play.time || 0);
}

export function buildKeyBar(){
  const box = UI.keyInfo; if (!box) return;
  box.innerHTML = ''; box.classList.add('keyBar');
  box.appendChild(el('span', 'miniLbl', '调性'));
  const kSel = el('select', 'miniSel');
  KEY_NAMES.forEach(n => { const o = el('option', '', n === 'C' ? n + ' (默认)' : n); o.value = n; if (n === proj.key) o.selected = true; kSel.appendChild(o); });
  box.appendChild(kSel);
  box.appendChild(el('span', 'miniLbl', '音阶'));
  const mSel = el('select', 'miniSel');
  for (const k in SCALES){ const o = el('option', '', SCALE_NAMES[k]); o.value = k; if (k === proj.mode) o.selected = true; mSel.appendChild(o); }
  box.appendChild(mSel);
  box.appendChild(el('span', 'miniLbl', '八度'));
  const oSel = el('select', 'miniSel');
  for (let o = 1; o <= 7; o++){ const op = el('option', '', o); op.value = o; if (o === proj.keyOct) op.selected = true; oSel.appendChild(op); }
  box.appendChild(oSel);
  const apply = () => { proj.key = kSel.value; proj.mode = mSel.value; proj.keyOct = +oSel.value; try{ hooks.ui?.structural?.(true) }catch(e){}; renderInspector(); markDirtyUI(); };
  kSel.addEventListener('change', apply); mSel.addEventListener('change', apply); oSel.addEventListener('change', apply);
}

export function bindTopControls(){
  const syncBpm = v => { proj.bpm = v; if (UI.bpm) UI.bpm.value = v; if (UI.bpmNum) UI.bpmNum.value = v; setPosStatus('BPM ' + v, 1200); try{ hooks.ui?.structural?.(true) }catch(e){} };
  if (UI.bpm) UI.bpm.addEventListener('input', () => syncBpm(+UI.bpm.value));
  if (UI.bpmNum) UI.bpmNum.addEventListener('change', () => syncBpm(clamp(+UI.bpmNum.value || 100, 40, 220)));
  if (UI.swing) UI.swing.addEventListener('input', () => { proj.swing = +UI.swing.value; UI.swingV.textContent = proj.swing + '%'; });
  /* 曲长（秒） */
  const setDur = v => {
    const cur = Math.max(1, +proj.duration || 1);
    let nv = clamp(Math.round(+v || cur), 4, 7200);
    let maxEnd = 0; for (const t of proj.tracks || []) for (const n of t.notes || []) maxEnd = Math.max(maxEnd, n.start + n.dur);
    if (nv < maxEnd) nv = Math.ceil(maxEnd);
    syncDurationUI();
    if (nv === cur) return;
    beginEdit(); proj.duration = nv; commitEdit(); markDirtyUI(); syncAllUI();
    try{ hooks.ui?.structural?.(true) }catch(e){}
    toast('曲长设为 ' + nv + ' 秒', 'ok');
  };
  const durN = document.getElementById('durN');
  if (durN){ durN.addEventListener('change', () => setDur(+durN.value)); durN.addEventListener('input', () => { const l = document.getElementById('durV'); if (l) l.textContent = clamp(Math.round(+durN.value || 1), 4, 7200); }); }
  document.getElementById('durMinus')?.addEventListener('click', () => setDur((+proj.duration || 0) - 4));
  document.getElementById('durPlus')?.addEventListener('click', () => setDur((+proj.duration || 0) + 4));
  const durHold = () => {};
  const toStart = $('#toStartBtn'); if (toStart) toStart.addEventListener('click', () => { seekToTime(0); toast('已回到开头', 'ok'); });
  /* transport / mixer */
  if (UI.masterVol) UI.masterVol.addEventListener('input', () => { const v = +UI.masterVol.value / 100; proj.masterVol = v; UI.masterV.textContent = Math.round(v * 100); setMasterVol(v); });
  if (UI.playBtn) UI.playBtn.addEventListener('click', () => { togglePlay(); syncPosStatus(); });
  if (UI.metroBtn) UI.metroBtn.addEventListener('click', () => { setMetroOn(!metroOn); UI.metroBtn.classList.toggle('on', metroOn); });
  if (UI.loopBtn) UI.loopBtn.addEventListener('click', () => { setLoopOn(!loopOn); UI.loopBtn.classList.toggle('on', loopOn); toast(loopOn ? '整曲循环播放' : '单次播放（播完自动停止）'); });
  if ($('#brandBtn')) $('#brandBtn').addEventListener('click', () => { setSideOpen(true); setTab('ai'); });
  if (UI.aiBtn) UI.aiBtn.addEventListener('click', () => { setSideOpen(true); setTab('ai'); });
  if ($('#sideToggle')) $('#sideToggle').addEventListener('click', () => setSideOpen(!UI.side.classList.contains('open')));
  setSideOpen(readSideOpen(), false);
  UI.sideTabs.forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));
  UI.menuBtn.addEventListener('click', e => { e.stopPropagation(); UI.menu.classList.toggle('open'); });
  document.addEventListener('click', () => UI.menu.classList.remove('open'));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && UI.menu.classList.contains('open')) UI.menu.classList.remove('open'); });
  UI.menu.addEventListener('click', e => { const mi = e.target.closest('.mi'); if (!mi) return; UI.menu.classList.remove('open'); actMenu(mi.dataset.act); });
  bindSaveUI();
  if ($('#undoBtn')) $('#undoBtn').addEventListener('click', doUndo);
  if ($('#redoBtn')) $('#redoBtn').addEventListener('click', doRedo);
  const meterSel = document.getElementById('meterSel');
  if (meterSel){ meterSel.addEventListener('change', setMeterFromUI); refreshMeterUI(); }
  const eqPanel = $('#eqPanel');
  if ($('#eqBtn')){
    $('#eqBtn').addEventListener('click', e => { e.stopPropagation(); eqPanel.classList.toggle('open'); });
    const bindEq = (id, key) => { const el = document.getElementById(id); if (!el) return; el.addEventListener('input', () => { const v = +el.value; eqState[key] = v; const lb = document.getElementById(id + 'V'); if (lb) lb.textContent = v; applyEqUI(); }); };
    bindEq('eqL', 'l'); bindEq('eqM', 'm'); bindEq('eqH', 'h');
    const limEl = document.getElementById('eqLim');
    if (limEl) limEl.addEventListener('input', () => { eqState.lim = +limEl.value > 0.5 ? 1 : 0; const lb = document.getElementById('eqLimV'); if (lb) lb.textContent = eqState.lim ? '开' : '关'; applyEqUI(); });
    document.addEventListener('click', () => eqPanel.classList.remove('open'));
  }
  buildKeyBar();
  document.addEventListener('keydown', onKey);
  document.addEventListener('keyup', onKeyUp);
  bindScrubber();
}

/* ---- 自动保存状态 ---- */
function saveStatusText(st){ if (st.status === 'error') return st.msg ? '保存失败：' + st.msg : '保存失败'; if (st.status === 'pending') return '未保存…'; if (st.status === 'saved' && st.ts) return '已保存 ' + clockText(st.ts); return '已就绪'; }
function renderSaveStatus(st){
  const btn = $('#saveBtn'), txt = $('#saveTxt'), head = $('#saveMenuHead'); if (!btn) return;
  btn.dataset.state = st.status || 'idle'; if (txt) txt.textContent = saveStatusText(st);
  if (head) head.textContent = '自动保存已开启' + ((st.status === 'saved' && st.ts) ? ' · 上次 ' + clockText(st.ts) : '') + ' · 历史 ' + (st.archiveCount || 0) + ' 份';
}
function bindSaveUI(){
  const wrap = $('#saveWrap'), btn = $('#saveBtn'), menu = $('#saveMenu'); if (!btn || !menu) return;
  onSaveState(renderSaveStatus); renderSaveStatus(saveStatus());
  btn.addEventListener('click', e => { e.stopPropagation(); const open = !menu.classList.contains('open'); UI.menu.classList.remove('open'); menu.classList.toggle('open', open); btn.setAttribute('aria-expanded', open ? 'true' : 'false'); });
  document.addEventListener('click', () => menu.classList.remove('open'));
  menu.addEventListener('click', e => {
    const mi = e.target.closest('.mi'); if (!mi) return; menu.classList.remove('open'); const a = mi.dataset.sact;
    if (a === 'now'){ const r = autosaveNow({forceArchive:true}); toast(r.ok ? (r.archived ? '已保存，并存了一份历史版本' : '已保存到浏览器') : ('保存失败：' + (r.reason === 'quota' ? '存储空间不足' : '未知原因')), r.ok ? 'ok' : 'err'); }
    else if (a === 'lib'){ const n = prompt('存入作品库，命名：', proj.name || '未命名工程'); if (n != null && hooks.toolbar?.libSave) hooks.toolbar.libSave(n || proj.name || '未命名工程'); }
    else if (a === 'history'){ hooks.toolbar?.setTab?.('lib'); hooks.toolbar?.showHistory?.(); }
  });
}

export function actMenu(act){
  switch (act){
    case 'addLead': addTrack('mel', 'lead'); break;
    case 'addArp': addTrack('mel', 'arp'); break;
    case 'addPad': addTrack('mel', 'pad'); break;
    case 'addChord': addTrack('mel', 'chord'); break;
    case 'addBass': addTrack('mel', 'bass'); break;
    case 'addDrum': addTrack('drum', 'drum'); break;
    case 'saveFile': saveProjectFile(); break;
    case 'loadFile': UI.fileIn.click(); break;
    case 'quickSave': quickSave(); break;
    case 'quickLoad': quickLoad(); break;
    case 'exportWav': exportWavUI(); break;
    case 'exportMidi': exportMidiUI(); break;
    case 'importMidi': $('#midiFileIn').click(); break;
    case 'transcribe': openAudioTranscribe(); break;
    case 'togglePiano': togglePiano(); break;
    case 'shareLink': shareLink(); break;
    case 'help': showHelp(); break;
    case 'clearAll': clearAll(); break;
  }
}
export function addTrack(kind, role){
  beginEdit();
  const t = newDawTrack(kind === 'drum' ? 'drum' : 'mel', role, {});
  proj.tracks.push(t); proj.sel = proj.tracks.length - 1;
  commitEdit(); markDirtyUI();
  try{ hooks.ui?.structural?.(true) }catch(e){}
  renderInspector();
  toast('已添加「' + (ROLES[role] ? ROLES[role].name : (kind === 'drum' ? '鼓组' : '音轨')) + '」', 'ok');
}
export function delTrack(ti){
  if (!proj.tracks[ti]) return;
  if (!confirm('确定删除音轨「' + (proj.tracks[ti].name || '') + '」？')) return;
  beginEdit(); proj.tracks.splice(ti, 1); if (proj.sel >= proj.tracks.length) proj.sel = proj.tracks.length - 1;
  commitEdit(); markDirtyUI(); try{ hooks.ui?.structural?.(true) }catch(e){}; renderInspector();
}
export function clearSelTrack(){
  const t = selTrack(); if (!t) return toast('未选中音轨');
  beginEdit(); t.notes = []; commitEdit(); markDirtyUI(); try{ hooks.ui?.structural?.(true) }catch(e){}; toast('已清空「' + t.name + '」');
}
export function clearAll(){
  if (!proj.tracks.length) return; if (!confirm('确定清空全部音轨？')) return;
  beginEdit(); proj.tracks = []; proj.sel = -1; commitEdit(); markDirtyUI(); try{ hooks.ui?.structural?.(true) }catch(e){}; renderInspector(); toast('已清空全部音轨');
}
export function humanizeAll(){
  beginEdit(); let n = 0;
  proj.tracks.forEach(t => { (t.notes || []).forEach(x => { x.vel = clamp((+x.vel || 0.8) * (0.6 + Math.random() * 0.4), 0.12, 1); n++; }); });
  commitEdit(); markDirtyUI(); try{ hooks.ui?.structural?.(true) }catch(e){}; toast('人性化处理 ' + n + ' 个音符', 'ok');
}

export function showHelp(){
  const content = `
    <div style="font-size:17px;font-weight:800;margin-bottom:2px">${icon('keys')} 智能音乐工坊 PRO — 使用教程</div>
    <div style="font-size:11.5px;color:var(--dim);margin-bottom:12px">Web Audio 在线音乐工作站 · 纯本地合成 · 无需联网</div>
    <div class="h2">① 新版 DAW（默认）</div>
    <div class="small" style="line-height:1.9">
      ・ <b>编曲</b>标签：所有轨道各占一条泳道，横轴是秒（m:ss）；双击轨道/音符进入<b>钢琴卷帘</b>。<br>
       ・ <b>钢琴卷帘</b>：旋律轨每行一个半音（MIDI 任意音高）；鼓组轨按底鼓/军鼓/拍手/闭镲/开镲/通鼓/边击/吊镲 8 种打击乐器分行（不按音高显示）；下面固定一条<b>力度</b>条，上下拖动改力度。<br>
       ・ <b>拖动音符</b>=改起点+音高；<b>拖右缘</b>=改时值；<b>双击空白</b>=加音；<b>Delete</b>=删除；<b>Shift/框选</b>=多选；<b>Ctrl+C/V</b>=复制粘贴。<br>
       ・ <b>左栏宽度</b>：拖动标尺左栏边缘的分隔把手，可调轨道头 / 钢琴键盘宽度；轨道头的 <b>M/S</b> 按钮常显可点。<br>
      ・ 顶部可设<b>吸附</b>（关 / 1/4 / 1/8 / 1/16 / 1/32；默认关=自由节奏）；量化/移调只作用于选中音符（没有选中=当前轨全部）。<br>
      ・ 点<b>秒标尺</b>/空白处定位；播放时播放头按音频时间推进；Ctrl+滚轮缩放、Shift+滚轮横滚；<b>跟随</b>自动滚屏。<br>
      ・ 轨道：顶部「轨道」下拉选中；+旋律轨/+鼓轨/删轨；M/S 在编曲轨头或右侧轨道面板；音色/音量/声像在右侧面板。<br>
    </div>
    <div class="h2">② 从音频识别乐谱</div>
    <div class="small" style="line-height:1.9">
      ・ 菜单「<b>音频识别 · 转乐谱</b>」：WAV/MP3/FLAC/M4A，全部本机解码；Basic Pitch 复音识别（后台 Worker）。<br>
      ・ 方式：自动 / 分离后分轨 / 直接识别；灵敏度可选标准/降噪/灵敏；结果可试听、去杂音、筛选。
      ・ 导入后直接变成<b>时间音符</b>（秒/MIDI），可在钢琴卷帘里任意拖动/改时值，支持撤销。<br>
      ・ 分离出的<b>鼓组 stem</b> 走打击乐专用识别（底鼓/军鼓/拍手/闭镲/开镲/通鼓/边击/吊镲），导入为<b>鼓组轨</b>，可替换/合并已有鼓组轨；需在 stem 行勾选「鼓组」后重新识别。<br>
    </div>
    <div class="h2">③ AI 作曲 / 可视化 / 导出</div>
    <div class="small" style="line-height:1.9">
      ・ 右侧「AI 作曲」一键生成多轨编曲（规则算法，本地、离线），生成后立即变成时间音符可编辑。<br>
      ・ 音乐可视化与主工作站共享同一套音频数据（notes）。<br>
      ・ 菜单可导出 WAV/MIDI、保存/分享工程、导入工程/MIDI；MIDI 导入支持文件内 Tempo Map（变速曲目按各段速度换算为秒），导出按当前工程 BPM 写入单个速度。<br>
      ・ <b>Ctrl+Z / Ctrl+Shift+Z</b> 撤销重做，<b>Ctrl+S</b> 立即保存。<br>
    </div>
    ${sponsorBlock()}
    <div style="margin-top:14px;text-align:right"><button class="btn acc" id="helpClose">开始创作 ${icon('music')}</button></div>`;
  const ov = el('div', '', `<div class="modal-overlay"><div class="modal-card" role="dialog" aria-modal="true" aria-label="使用教程">${content}</div></div>`);
  document.body.appendChild(ov);
  let closing = false;
  const close = () => { if (closing) return; const scrim = ov.firstElementChild; let animated = false; try{ animated = !!(scrim && getComputedStyle(scrim).animationName && getComputedStyle(scrim).animationName !== 'none'); }catch(e){} if (!animated){ ov.remove(); return; } closing = true; scrim.classList.add('closing'); scrim.addEventListener('animationend', () => ov.remove(), { once: true }); setTimeout(() => { if (ov.parentNode) ov.remove(); }, 600); };
  ov.querySelector('#helpClose').addEventListener('click', close);
  ov.addEventListener('click', e => { if (e.target === ov.firstElementChild) close(); });
  const esc = e => { if (e.key === 'Escape'){ close(); document.removeEventListener('keydown', esc); } };
  document.addEventListener('keydown', esc);
}
function sponsorBlock(){ if (!hasSponsor()) return ''; const url = readSponsorUrl(); return `<div style="height:1px;background:var(--line);margin:12px 0"></div><div class="small" style="line-height:1.8">・ 这个工具对你的创作有帮助吗？欢迎 <a href="${url}" target="_blank" rel="noopener noreferrer" style="color:var(--acc);font-weight:700;text-decoration:underline">${icon('coffee')} 请我喝杯咖啡</a> —— 你的支持会用在持续维护与功能更新上。</div>`; }

export function bindExtras(){
  bindPiano();
  if (UI.fileIn) UI.fileIn.addEventListener('change', onFileImport);
  const mf = $('#midiFileIn'); if (mf) mf.addEventListener('change', e => { const f = e.target.files[0]; if (f) importMidiUI(f); e.target.value = ''; });
  document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const k = e.key.toLowerCase();
    if (k === 'z'){ e.preventDefault(); if (e.shiftKey) doRedo(); else doUndo(); }
    else if (k === 'y'){ e.preventDefault(); doRedo(); }
    else if (k === 's'){ e.preventDefault(); quickSave(); }
  });
  refreshUndoUI();
}

export function afterProjectLoad(){
  try{ hooks.ui?.structural?.(true) }catch(e){}
  buildKeyBar(); syncAllUI(); renderInspector(); setPosStatus('就绪');
}

hooks.toolbar = { delTrack, addTrack, clearAll, humanizeAll, clearSelTrack, setPosStatus,
  libSave: (name) => hooks.sidebar?.libSave?.(name), setTab: (t) => hooks.sidebar?.setTab?.(t), showHistory: () => hooks.sidebar?.showHistory?.() };
