# public/wasm/ — sherpa-onnx WASM (SIMD) 流式 ASR 运行时

语音跟随自动提词（task `12-10-voice-follow`）的本地离线 ASR 引擎产物。
全部文件由 `scripts/fetch-wasm.sh` 生成/下载，**勿手改二进制**。

## 文件清单

| 文件 | 说明 | 实测大小 |
|---|---|---|
| `sherpa-onnx-wasm-web.js` | Emscripten 胶水（MODULARIZE，`EXPORT_NAME="SherpaOnnx"`，导出 `FS`，**无 .data 预打包**） | 91KB |
| `sherpa-onnx-wasm-web.wasm` | SIMD 构建 wasm 二进制（sherpa-onnx v1.13.7 + onnxruntime-wasm-simd 1.27.1 静态链接；导出完整 C API 故比 asr 专用构建的 ~10MB 略大） | 14.2MB |
| `sherpa-onnx-asr.js` | 官方 JS 封装层：`OnlineRecognizer` / `OnlineStream` / `createOnlineRecognizer`（纯 JS，模型无关，可 importScripts） | 53KB |
| `models/encoder.int8.onnx` | streaming-zipformer-small-bilingual-zh-en-2023-02-16 编码器 int8 | 43.0MB |
| `models/decoder.int8.onnx` | 解码器 int8 | 3.5MB |
| `models/joiner.int8.onnx` | 连接器 int8 | 3.2MB |
| `models/tokens.txt` | 词表（cjkchar 建模单元） | 56KB |

首载体积合计 ≈ 61MB（模型 49.7MB + wasm 14.2MB）。

- 模型：`sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16`（Apache-2.0），中英双语流式 transducer，int8 全量化。
- 构建方式与版本号见 `scripts/fetch-wasm.sh` 头部注释；重新生成跑该脚本即可。
- 与 design.md 初稿命名的差异：原计划 `sherpa-onnx-wasm-asr-main.js(.wasm/.data)` 是
  `wasm/asr` 大模型内嵌构建的产物名。POC 采纳了 `wasm/web` 构建（glue 支持运行时
  FS 写入模型、分文件缓存，见 design.md §8 偏好），故文件名以官方 `wasm/web`
  产物名为准，**没有** `.data`。

## Worker 接入契约（asr-worker.js 实现指引）

经典 Worker 内（`importScripts` 均可用）：

```js
importScripts('/wasm/sherpa-onnx-asr.js');        // 1. 封装层（定义全局类）
importScripts('/wasm/sherpa-onnx-wasm-web.js');   // 2. 定义全局工厂函数 SherpaOnnx

const Module = await SherpaOnnx({
  // .wasm 与 glue 同目录；显式指定避免依赖 scriptDirectory 推断
  locateFile: (p) => '/wasm/' + p,
  print: () => {},           // 静音 C 端 stdout
  printErr: (t) => console.warn('[sherpa]', t),
});
// SherpaOnnx() 返回 thenable Module，await 后 FS/导出函数就绪
```

### 模型加载（运行时写入虚拟 FS）

浏览器中 fetch 同源模型文件后写入 Emscripten FS（`FS` 已在
EXPORTED_RUNTIME_METHODS 中导出）：

```js
for (const f of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) {
  const res = await fetch('/wasm/models/' + f);
  const buf = new Uint8Array(await res.arrayBuffer());
  Module.FS.writeFile('/' + f, buf);   // MEMFS 根目录可直接创建文件
}
```

大文件建议分两个阶段报告进度：`fetch` 流式读（`res.body.getReader()`）报下载
百分比，`FS.writeFile` 是内存操作（瞬时）。

### 创建 recognizer（配置参数模板）

```js
const recognizer = createOnlineRecognizer(Module, {
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: {
      encoder: '/encoder.int8.onnx',
      decoder: '/decoder.int8.onnx',
      joiner: '/joiner.int8.onnx',
    },
    tokens: '/tokens.txt',
    numThreads: 1,          // wasm 单线程构建，只能为 1
    provider: 'cpu',
    debug: 0,
  },
  decodingMethod: 'greedy_search',
  enableEndpoint: 1,              // 语句结束检测
  rule1MinTrailingSilence: 2.4,
  rule2MinTrailingSilence: 1.2,
  rule3MinUtteranceLength: 20,
});
```

### 流式识别循环（16kHz 单声道 float32，[-1,1]）

```js
const stream = recognizer.createStream();
// 每 100ms PCM 块：
stream.acceptWaveform(16000, float32Chunk);
while (recognizer.isReady(stream)) recognizer.decode(stream);
const text = recognizer.getResult(stream).text;   // 无标点的中英混排文本（partial 语义）
if (recognizer.isEndpoint(stream)) recognizer.reset(stream);  // 静音断句（可选）
```

要点：
- transducer 无 final 概念，`getResult().text` 即最新累积 partial；驱动匹配节流由调用方处理。
- 输出**无标点**；英文一律**全大写**（如 `昨天是 MONDAY`），中英间有空格分隔——匹配归一化需小写化（design.md §3 已含）。
- `acceptWaveform` 内部按传入 sampleRate 重采样；采集端仍应输出 16k。
- 端点检测（enableEndpoint）静音超限触发 `isEndpoint`，`reset(stream)` 后从空上下文继续识别。
- 结束时 `stream.free(); recognizer.free();` 释放 wasm 内存。

## POC 实测记录（2026-12-11，Node 22 环境）

- `WebAssembly.validate` 通过；glue/wrapper `node --check` 通过。
- 模型 4 文件 FS.writeFile 后 recognizer 创建 ~500ms。
- 官方 test_wavs 0.wav（中英混读 10.1s）：流式 partial 输出 `昨天是 MONDAY` →
  `THE AFTER TOMORROW是星…`；1.wav（中文 5.1s）：`这是第一种第二种叫呃`。
- 解码耗时 453ms/10.1s ≈ 22 倍实时（单线程 Node；浏览器中留有充足余量）。

## 环境要求

- WASM SIMD：Safari/iPadOS 16.4+、Chrome 91+、Firefox 89+；低于门槛不要初始化引擎。
- 无 SharedArrayBuffer / COOP+COEP / WebGPU 依赖（单线程 SIMD 构建）。
- INITIAL_MEMORY=512MB 起步、ALLOW_MEMORY_GROWTH 开启；模型写入 MEMFS 约 +50MB。
- 服务器须对 `.wasm` 返回 `application/wasm`（`server.js` MIME 表已含）。
