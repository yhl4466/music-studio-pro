/* [ai/adapters/text2midi.js] Text2midi 自然语言生成 MIDI 适配器（本地 Python 推理服务）
   模型：amaai-lab/text2midi；解析 prompt + controls，HTTP 调用本地服务，返回 Event IR v2。
   注意：adapter 不做“假生成”；服务未启动/模型未安装时明确报错，DAW 其他功能不受影响。
   ========================================================================= */
import { LocalModelServiceAdapter } from './local-service.js';
import { buildGenerationRequest } from '../generation-request.js';

export class Text2MidiAdapter extends LocalModelServiceAdapter {
  constructor(opts){
    super(Object.assign({
      baseUrl: 'http://127.0.0.1:8792', modelId: 'text2midi', kind: 'generation', version: 'text2midi-adapter-1'
    }, opts || {}));
    this.id = 'text2midi';
    this.label = 'Text2midi';
  }
  buildRequest(task){ return buildGenerationRequest(task); }
  async generate(task, ctx){ return this._generate(task, ctx); }
  async run(task, ctx){ return this._generate(task, ctx); }
}

export const TEXT2MIDI_ENGINE_SPEC = {
  id: 'text2midi', kind: 'generation', label: 'Text2midi 文本生成 MIDI（本地服务）', version: 'adapter-1',
  description: '自然语言 + 结构化控制 → MIDI（Event IR）；需要单独安装模型与本地服务；生成结果不是 DAW 工程 token',
  memoryMB: 3072,
  capabilities: {
    textToMidi: true, multitrack: true, controls: ['style', 'mood', 'instruments', 'bpm', 'key', 'mode', 'meter', 'bars'],
    maxTokens: 2048, gpuRecommended: true, cpuSupported: true, bundledModel: false,
    needsLocalService: true, realtime: false, simulation: false
  },
  create: (opts) => new Text2MidiAdapter(opts)
};
