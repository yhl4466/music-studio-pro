/* [ai/adapters/mt3.js] YourMT3+ / MT3 识别引擎适配器（本地 Python 推理服务）
   模型：mimbres/YourMT3（Apache-2.0 权重；官方代码仓库 GPL-3.0，未复制进本 MIT 仓库）。
   输入：浏览器上传 WAV（原采样率/单声道由 adapter 编码，服务端按 YourMT3+ 配置重采样到 16kHz）。
   输出：Event IR v2（多轨、带 instrument/role/source 元数据）。
   ========================================================================= */
import { LocalModelServiceAdapter } from './local-service.js';

export class Mt3Adapter extends LocalModelServiceAdapter {
  constructor(opts){
    super(Object.assign({
      baseUrl: 'http://127.0.0.1:8792', modelId: 'yourmt3plus', kind: 'recognition', version: 'mt3-adapter-1'
    }, opts || {}));
    this.id = 'mt3';
    this.label = 'YourMT3+ / MT3';
  }
  async transcribe(task, ctx){ return this._transcribe(task, ctx); }
  async run(task, ctx){ return this._transcribe(task, ctx); }
}

export const MT3_ENGINE_SPEC = {
  id: 'mt3', kind: 'recognition', label: 'YourMT3+ / MT3 识别（本地服务）', version: 'adapter-1',
  description: '多乐器/多轨音频转 Event IR；需要单独安装本地 Python 推理服务与权重（GPU 推荐，CPU 可用但慢）',
  memoryMB: 2048,
  capabilities: {
    polyphonic: true, multitrack: true, instruments: true, drums: true, tempo: true,
    maxSeconds: 300, inputSampleRate: 16000, gpuRecommended: true, cpuSupported: true,
    bundledModel: false, needsLocalService: true, realtime: false, simulation: false
  },
  create: (opts) => new Mt3Adapter(opts)
};
