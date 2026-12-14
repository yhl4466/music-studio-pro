// [test/audio-separate/stub-server.mjs] 分离服务协议桩（**不是**真实分离模型）
// 用途：在没有 Demucs/PyTorch 的环境里验证客户端协议、进度、取消、缓存、stem 解码与多轨合并。
// 它把上传的 WAV 用简单分频（低/中/高/残差）切成 4 份，仅用于集成测试，**不能代表分离质量**。
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

const PORT = parseInt(process.argv[2] || '8791', 10);
const jobs = new Map();
const cache = new Map();   // sha256(audio)+sr -> {stems, sr, duration, rmsDb}

function parseBoundary(ct) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct || '');
  return m ? (m[1] || m[2]) : null;
}
function parseParts(buf, boundary) {
  const out = { fields: {}, audio: null, filename: '' };
  const b = Buffer.from('--' + boundary);
  let p = buf.indexOf(b);
  while (p >= 0) {
    const next = buf.indexOf(b, p + b.length);
    if (next < 0) break;
    const part = buf.subarray(p + b.length + 2, next - 2);
    const sep = part.indexOf('\r\n\r\n');
    if (sep > 0) {
      const head = part.subarray(0, sep).toString('utf8');
      const nm = /name="([^"]+)"/.exec(head);
      const fn = /filename="([^"]*)"/.exec(head);
      const body = part.subarray(sep + 4);
      if (nm) {
        if (nm[1] === 'audio') { out.audio = body; out.filename = fn ? fn[1] : ''; }
        else out.fields[nm[1]] = body.toString('utf8');
      }
    }
    p = next;
  }
  return out;
}
function decodeWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('not wav');
  let p = 12, fmt = null, data = null;
  while (p + 8 <= buf.length) {
    const id = buf.toString('ascii', p, p + 4);
    const size = buf.readUInt32LE(p + 4);
    if (id === 'fmt ') fmt = { ch: buf.readUInt16LE(p + 10), sr: buf.readUInt32LE(p + 12), bits: buf.readUInt16LE(p + 22) };
    if (id === 'data') { data = buf.subarray(p + 8, p + 8 + size); break; }
    p += 8 + size + (size & 1);
  }
  if (!fmt || !data || fmt.bits !== 16) throw new Error('unsupported wav');
  const n = Math.floor(data.length / 2 / fmt.ch);
  const ch0 = new Float32Array(n);
  for (let i = 0; i < n; i++) ch0[i] = data.readInt16LE(i * fmt.ch * 2) / 32768;
  return { samples: ch0, sampleRate: fmt.sr };
}
function encodeWavMono(samples, sr) {
  const n = samples.length, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  return buf;
}
function bandSplit(samples, sr) {
  /* 一阶低通/高通级联，只是"把频段分开"，不是分离算法 */
  const lp = (x, cut) => { const a = Math.exp(-2 * Math.PI * cut / sr); const y = new Float32Array(x.length); let s = 0; for (let i = 0; i < x.length; i++) { s = a * s + (1 - a) * x[i]; y[i] = s; } return y; };
  const low = lp(samples, 200);
  const mid = lp(samples, 1200);
  const high = lp(samples, 4000);
  const bass = low;
  const vocals = new Float32Array(samples.length);
  const drums = new Float32Array(samples.length);
  const other = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    vocals[i] = mid[i] - low[i];
    drums[i] = samples[i] - high[i];
    other[i] = samples[i] - bass[i] - vocals[i] - drums[i];
  }
  return { vocals, drums, bass, other };
}
function downsample(x, from, to) {
  if (from === to) return x;
  const k = Math.round(from / to);
  if (k < 2 || Math.abs(from / to - k) > 1e-6) return x;
  const n = Math.floor(x.length / k);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < k; j++) s += x[i * k + j]; out[i] = s / k; }
  return out;
}
function stats(x) {
  let peak = 0, sum = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; sum += x[i] * x[i]; }
  const rms = Math.sqrt(sum / Math.max(1, x.length));
  return { rmsDb: Math.round(20 * Math.log10(rms + 1e-9) * 10) / 10, peak: Math.round(peak * 1000) / 1000 };
}
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(obj)) }
function stemsMeta(id, entry, base) {
  return Object.keys(entry.stems).map(name => {
    const s = entry.stems[name];
    return {
      id: name, name,
      url: base + '/stems/' + id + '/' + name + '.wav',
      duration: Math.round((s.length / entry.targetSr) * 1000) / 1000,
      sr: entry.targetSr, channels: 1,
      rmsDb: entry.energy[name].rmsDb, peak: entry.energy[name].peak
    };
  });
}

createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  if (url.pathname === '/health') return json(res, 200, {
    ok: true, engine: 'stub-band-split', version: '0.0.0-stub', model: 'stub',
    modelLoaded: true, loading: false, device: 'stub', queue: 0,
    stems: ['vocals', 'drums', 'bass', 'other']
  });
  if (req.method === 'POST' && url.pathname === '/separate') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try{
        const body = Buffer.concat(chunks);
        const boundary = parseBoundary(req.headers['content-type']);
        if (!boundary) return json(res, 400, { error: 'multipart expected' });
        const parts = parseParts(body, boundary);
        if (!parts.audio) return json(res, 400, { error: 'audio field missing' });
        if (/fail\.wav/.test(parts.filename)) return json(res, 500, { error: 'stub failure (intentional)' });
        const slow = /slow\.wav/.test(parts.filename);
        const sr = parseInt(parts.fields.sr || '22050', 10);
        const wav = decodeWav(parts.audio);
        const hash = createHash('sha256').update(parts.audio).update(':' + sr).digest('hex').slice(0, 12);
        const cachedEntry = cache.get(hash);
        if (cachedEntry && !slow) {
          const job = randomUUID().slice(0, 8);
          jobs.set(job, { id: job, state: 'done', progress: 1, stage: 'done', slow: false,
            stems: cachedEntry.stems, energy: cachedEntry.energy, targetSr: cachedEntry.targetSr,
            duration: cachedEntry.duration, t0: Date.now(), cached: true });
          return json(res, 200, { job, cached: true });
        }
        const split = bandSplit(wav.samples, wav.sampleRate);
        const stems = {}, energy = {};
        for (const k of Object.keys(split)) {
          stems[k] = downsample(split[k], wav.sampleRate, sr);
          energy[k] = stats(stems[k]);
        }
        cache.set(hash, { stems, energy, targetSr: sr, duration: split.vocals.length / wav.sampleRate });
        const job = randomUUID().slice(0, 8);
        jobs.set(job, { id: job, state: 'running', progress: 0, stage: 'infer', slow,
          stems, energy, targetSr: sr, sourceSr: wav.sampleRate,
          duration: split.vocals.length / wav.sampleRate, t0: Date.now(), cached: false });
        json(res, 200, { job, cached: false, queue: 0 });
      } catch (e) { json(res, 500, { error: String(e.message || e) }) }
    });
    return;
  }
  const mJob = /^\/jobs\/([a-z0-9-]+)$/i.exec(url.pathname);
  if (mJob) {
    const j = jobs.get(mJob[1]);
    if (!j) return json(res, 404, { error: 'job not found' });
    if (req.method === 'DELETE') { j.state = 'cancelled'; j.cancelled = true; return json(res, 200, { ok: true }) }
    const dur = j.slow ? 6000 : 1200;
    const el = Date.now() - j.t0;
    if (j.state === 'running') {
      j.progress = Math.min(1, el / dur);
      j.stage = j.progress < 0.15 ? 'read' : (j.progress < 0.95 ? 'infer' : 'write');
      if (j.progress >= 1) { j.state = 'done'; j.stage = 'done'; }
    }
    if (j.cancelled) return json(res, 200, { state: 'cancelled', error: '已取消', progress: j.progress || 0, stage: 'cancelled' });
    const out = { state: j.state, progress: j.progress || 0, stage: j.stage, queue: 0, cached: !!j.cached };
    if (j.state === 'done') out.stems = stemsMeta(j.id, j, '');
    return json(res, 200, out);
  }
  const mStem = /^\/stems\/([a-z0-9-]+)\/([a-z]+)\.wav$/i.exec(url.pathname);
  if (mStem) {
    const j = jobs.get(mStem[1]);
    if (!j || !j.stems[mStem[2]]) return json(res, 404, { error: 'no stem' });
    const buf = encodeWavMono(j.stems[mStem[2]], j.targetSr);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': buf.length });
    res.end(buf);
    return;
  }
  if (url.pathname === '/cache') return json(res, 200, { items: [...cache.keys()] });
  json(res, 404, { error: 'not found' });
}).listen(PORT, () => console.log('stub separation service: http://127.0.0.1:' + PORT));
