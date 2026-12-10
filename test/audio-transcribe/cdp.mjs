// [anim/tools/cdp.mjs] 极简 Chrome DevTools Protocol 客户端（零依赖）
// ---------------------------------------------------------------------------
// 为什么手写而不是用 puppeteer：
//   1) 本项目全站「零 npm / 零构建」，宣传片的渲染工具也不该引入 300MB 的依赖树；
//   2) Node 22+ 自带全局 WebSocket，CDP 需要的能力（连接 / send / 事件）不到 150 行；
//   3) 逐帧抓图需要的是「一个长连接 + 反复 captureScreenshot」，
//      puppeteer 的 page.screenshot() 每次都要走一遍导航/等待逻辑，反而更慢。
// ---------------------------------------------------------------------------
// 用法：
//   const b = await launch({ port: 9333, width: 1920, height: 1080 });
//   const p = await b.newPage('file:///.../promo.html');
//   await p.eval('window.__render(12.5)');
//   const png = await p.screenshot();          // Buffer
//   await b.close();

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe',
];

export function findBrowser() {
  for (const p of CANDIDATES) if (p && existsSync(p)) return p;
  throw new Error('找不到 Edge/Chrome，请手动指定 --browser');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 向系统要一个当前空闲的端口。
    多个渲染器 / 多个 subagent 并行跑时，写死端口必然撞车
    （实测：subagent 同时在跑 stills.mjs，固定 9341 直接起不来）。 */
export async function freePort() {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

/** 一个 CDP 会话（已 attach 到某个 target，带 sessionId 打平） */
class Session {
  constructor(conn, sessionId) {
    this.conn = conn;
    this.sessionId = sessionId;
  }
  send(method, params = {}) {
    return this.conn.send(method, params, this.sessionId);
  }
  /** 在页面里执行表达式，返回 JSON 化的结果 */
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('页面内异常: ' + (d.exception?.description || d.text));
    }
    return r.result?.value;
  }
  /** 等页面里的某个表达式返回真值（或超时） */
  async waitFor(expression, { timeout = 20000, interval = 40 } = {}) {
    const t0 = Date.now();
    for (;;) {
      if (await this.eval(expression)) return true;
      if (Date.now() - t0 > timeout) throw new Error('waitFor 超时: ' + expression);
      await sleep(interval);
    }
  }
  /** 抓一帧，返回 PNG Buffer */
  async screenshot({ format = 'png', quality, optimizeForSpeed = true } = {}) {
    const params = {
      format,
      captureBeyondViewport: false,
      fromSurface: true,
      // 让 Chrome 用"快而大"的编码路径：这种平面矢量图 PNG 本来就只有几十 KB，
      // 换来的是编码时间明显下降（本机是 4 核低压 U，这一项很值）
      optimizeForSpeed,
    };
    if (format === 'jpeg') params.quality = quality ?? 95;
    const r = await this.send('Page.captureScreenshot', params);
    return Buffer.from(r.data, 'base64');
  }
  close() {
    return this.conn.send('Target.closeTarget', { targetId: this.targetId }).catch(() => {});
  }
}

class Connection {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id != null) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      } else if (msg.method) {
        for (const cb of this.listeners.get(msg.method) || []) cb(msg.params, msg.sessionId);
        for (const cb of this.listeners.get('*') || []) cb(msg);
      }
    });
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new Connection(ws)));
      ws.addEventListener('error', (e) => reject(new Error('CDP 连接失败: ' + url)));
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      // 定时器必须 unref + 结算时清掉，否则每个请求都会把 Node 的事件循环
      // 多吊住 120 秒，脚本跑完也不退出（抓几千帧就是几千个悬挂定时器）。
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('CDP 超时: ' + method));
      }, 120000);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }
  once(method) {
    return new Promise((resolve) => this.on(method, (p) => resolve(p)));
  }
}

/** 干掉整棵进程树。
    这一点很关键：msedge.exe 只是一个启动器，真正的浏览器是它 fork 出来的一堆子进程。
    只 proc.kill() 顶层，子进程会活下来并继续占着 DevTools 端口 ——
    跑几十次之后机器上会堆满僵尸 msedge（实测一次就攒了 24 个），
    后续启动的新实例会因为端口/资源冲突直接起不来。 */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {}
}

/** 启动一个无头浏览器（失败会自动换端口重试），返回带 newPage() 的句柄 */
export async function launch(opts = {}) {
  let lastErr = null;
  const attempts = opts.retries != null ? opts.retries : 4;
  for (let i = 0; i < attempts; i++) {
    try {
      return await launchOnce(opts);
    } catch (e) {
      lastErr = e;
      await sleep(350 + i * 400);
    }
  }
  throw lastErr;
}

async function launchOnce({
  port,
  width = 1920,
  height = 1080,
  scale = 1,
  browser,
  extraArgs = [],
  keepProfile = false,
} = {}) {
  if (port == null) port = await freePort();
  const exe = browser || findBrowser();
  const profile = mkdtempSync(join(tmpdir(), 'promo-cdp-'));
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--hide-scrollbars',
    '--mute-audio',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--force-device-scale-factor=' + scale,
    '--disable-lcd-text', // 视频输出要灰度抗锯齿：次像素渲染会在彩底上留彩边
    '--font-render-hinting=none', // 大字更干净，避免 1080p 下笔画粗细跳动
    `--window-size=${width},${height}`,
    'about:blank',
    ...extraArgs,
  ];
  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
  proc.unref(); // 别让浏览器子进程把 Node 的事件循环吊住

  // 等 DevTools 起来（机器上同时跑多个实例时启动会明显变慢，给足 30 秒）
  let wsUrl = null;
  for (let i = 0; i < 400; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) {
        wsUrl = (await r.json()).webSocketDebuggerUrl;
        break;
      }
    } catch {}
    await sleep(50);
  }
  if (!wsUrl) {
    killTree(proc.pid);
    throw new Error('浏览器 DevTools 端口未就绪: ' + port);
  }

  const conn = await Connection.connect(wsUrl);

  async function newPage(url) {
    // 注意：不要给 createTarget 传 width/height —— 那要求 newWindow:true，
    // 而新窗口尺寸会被 WM 改掉，反而不可控。视口一律用 Emulation 覆盖。
    const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await conn.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const s = new Session(conn, sessionId);
    s.targetId = targetId;
    await s.send('Page.enable');
    await s.send('Runtime.enable');
    await s.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: scale,
      mobile: false,
    });
    // 页面里的 console 直接转发到渲染器 stdout，方便排查
    conn.on('Runtime.consoleAPICalled', (p, sid) => {
      if (sid !== sessionId) return;
      if (['error', 'warning'].includes(p.type)) {
        console.error('[page]', ...p.args.map((a) => a.value ?? a.description));
      }
    });
    conn.on('Runtime.exceptionThrown', (p, sid) => {
      if (sid !== sessionId) return;
      console.error('[page:异常]', p.exceptionDetails?.exception?.description || p.exceptionDetails?.text);
    });
    if (url && url !== 'about:blank') {
      const loaded = s.conn.once('Page.loadEventFired');
      await s.send('Page.navigate', { url });
      await Promise.race([loaded, sleep(30000)]);
    }
    return s;
  }

  async function close() {
    // 先请浏览器自己优雅退出，再兜底砍整棵树
    try {
      await conn.send('Browser.close');
      await sleep(250);
    } catch {}
    try {
      conn.ws.close();
    } catch {}
    killTree(proc.pid);
    await sleep(150);
    if (!keepProfile) {
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {}
    }
  }

  return { newPage, close, port, browser: exe, proc };
}
