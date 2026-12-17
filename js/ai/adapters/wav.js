/* [ai/adapters/wav.js] 浏览器/服务之间的 PCM16 WAV 编码（无依赖，纯函数） */
export function float32ToWavBytes(samples, sampleRate){
  const sr = Math.round(+sampleRate || 22050);
  const n = samples && samples.length ? samples.length : 0;
  const bytes = new Uint8Array(44 + n * 2);
  const dv = new DataView(bytes.buffer);
  const ascii = (off, s) => { for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i) & 0xff; };
  ascii(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); ascii(8, 'WAVE');
  ascii(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  ascii(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++){
    const v = Math.max(-1, Math.min(1, +samples[i] || 0));
    dv.setInt16(44 + i * 2, Math.round(v * 32767), true);
  }
  return bytes;
}
