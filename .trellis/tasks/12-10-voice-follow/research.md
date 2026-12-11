# Research: 浏览器端离线/本地语音识别方案选型（语音跟随自动提词）

- Query: 为 Vue3 + Vite Web 提词器（Docker + Caddy 反代 HTTPS，显端 iPad/手机/大屏）选择浏览器端本地离线 ASR（不走云 API、无 key），实现"朗读者读稿 → 实时匹配稿件 → 自动推进滚动"
- Scope: external（GitHub 现状 + 官方文档 + 模型仓库，核实日期 2026-12-10）
- 硬条件：① 中文流式识别（边读边出结果） ② iPad Safari 可用 ③ 模型可自托管（放入 Docker 镜像由自己域名分发）

---

## 一、结论先行（推荐排序）

> ⚠️ 引用链接注意：vosk 旧地址已失效 —— `alphacephei/vosk-api` 已更名为 **`alphacep/vosk-api`**，`ccssean/vosk-browser` 已失效，现地址为 **`ccoreilly/vosk-browser`**（本轮已逐一验证）。

| 排名 | 方案 | 一句话理由 |
|---|---|---|
| **1** | **sherpa-onnx WASM**（streaming zipformer 中英双语 small，int8 ≈ 47.5MB） | 三个硬条件全部满足且中文流式精度最好；真流式逐字出结果；**不需要 COOP/COEP**；Apache-2.0；项目极度活跃（2026-12-10 当天仍有提交） |
| **2** | **moonshine-wasm**（`@moonshine-ai/moonshine-wasm` npm 包） | 集成体验最好（npm + TS API + 官方流式回调 + Cache Storage 缓存 + 官方支持模型自托管）；MIT 含中文流式模型；短板：中文目前仅 Tiny 档（CER 16.1%），精度弱于 zipformer |

不推荐作主方案的：whisper.cpp / transformers.js（伪流式、chunk 延迟 1~3s，且 whisper 路线在 iPad 上要么慢要么依赖 Safari 26 WebGPU）；vosk-browser（可用但维护弱，npm 三年未发版）；FunASR wasm（demo 级，无 npm 库）。

---

## 二、候选方案对比总表

| 维度 | sherpa-onnx WASM | moonshine-wasm | whisper.cpp stream.wasm | transformers.js (Whisper) | vosk-browser | FunASR wasm demo |
|---|---|---|---|---|---|---|
| **流式能力** | ✅ 真流式（transducer，逐 chunk 出 partial） | ✅ 流式（`onText` 持续更新 + `onLine` 按句提交） | ⚠️ 伪流式（约 3s 音窗循环转写，0.5s 步进） | ⚠️ 伪流式（chunk_length_s 3~5s，TextStreamer 回调） | ✅ 流式（`partialresult` 事件） | ✅ 流式（paraformer-zh-streaming） |
| **中文支持** | ✅ 专用中文/中英双语流式模型多档 | ✅ 中文 Tiny Streaming（唯一档） | ⚠️ 多语言模型含中文，小模型中文效果一般、有静音幻觉风险 | ⚠️ whisper tiny/base 含中文，中文效果一般 | ✅ vosk-model-small-cn-0.22（42MB） | ✅ 中文为主 |
| **模型大小（可用档）** | 中英双语 int8 ≈ **47.5MB**；纯中文 14M int8 ≈ **24MB**；官方 wasm 默认双语大模型 int8 ≈ 190MB（.data 199MB） | 中文 Tiny：34M 参数（HF safetensors 103MB；浏览器端为量化 .ort，约几十 MB，以官方 CDN 清单为准） | ggml tiny 75MB（q5 约 31MB）/ base 142MB | tiny int8 ≈ **39MB**；base int8 ≈ **73MB** | small-cn 42MB（tar.gz） | 两百 MB 量级（int8，未逐一核实） |
| **iOS/iPad Safari** | ✅ WASM SIMD（需 Safari/iOS 16.4+），**无需 SAB/COOP/COEP**，无需 WebGPU | ✅ 纯 WASM（无需 WebGPU），官方 web-stt 示例即浏览器本地运行 | ✅ 但**必须配 COOP/COEP**（SAB 多线程）；性能靠 SIMD | ⚠️ WebGPU 需 Safari 26+（2025-09 起）；WASM 回退在移动端太慢，难实时 | ✅ Web Worker + IDBFS，无需 COOP/COEP | ✅（onnxruntime-web wasm） |
| **许可证** | Apache-2.0（代码+模型） | MIT（代码+所有流式模型，含中文）；仅旧版非流式非英语模型为非商业 Community License | MIT | Apache-2.0 | Apache-2.0 | Apache-2.0 |
| **维护活跃度**（2026-12-10 实测） | ★极高：16.6k★，当天有提交，release v2.0.4（2026-12-09） | 高：11.7k★，最近提交 2026-11-10，npm v0.1.6（2026-11-07） | 极高：56.1k★，当天有提交，v1.9.6（2026-11-23） | 高（库本身）：16.5k★，npm v4.3.2（2026-11-25）；但 **whisper-web demo 已停更（最后提交 2023-12-07）** | 低：531★，最近推送 2025-12-07；npm 0.0.8 停在 2022-12-25 | 高（FunASR 21.3k★，2026-12-08 有提交），但 runtime/web 是 demo 非 npm 库 |
| **集成难度（Vite/Worker）** | 中：vendored wasm 静态文件（js/wasm/data），无官方浏览器 npm 包；需自行封装 JS API，建议包进 Worker | **低**：`npm install @moonshine-ai/moonshine-wasm`，TS API，`MicTranscriber` 一把梭 | 中：vendored wasm（官方单文件构建），Worker 内嵌 | **低**：npm `@huggingface/transformers`，官方支持 Web Worker | 中：npm 包但 3 年未更新，模型 tar.gz 同源加载 | 高：参考 demo 手工移植 |

---

## 三、逐项评估细节

### 1. sherpa-onnx WASM（首选）

**项目现状**（GitHub API 实测 2026-12-10）：
- [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)：16,556 stars，最近推送 2026-12-10（当天），Apache-2.0，最新 release [v2.0.4（2026-12-09）](https://github.com/k2-fsa/sherpa-onnx/releases)
- README 明确 "It also supports WebAssembly"；`wasm/` 目录含 asr、vad-asr、tts、vad 等，覆盖流式 ASR

**流式/实时性**：
- 官方 WASM 构建即流式 zipformer transducer，边说边出部分结果；[在线 demo（中英双语 Zipformer，HuggingFace Space）](https://huggingface.co/spaces/k2-fsa/web-assembly-asr-sherpa-onnx-zh-en)可现场验证
- [wasm 文档](https://k2-fsa.github.io/sherpa/onnx/wasm/index.html)：官方 demo 覆盖 English Zipformer、**Chinese+English (Zipformer)**、Chinese+English (Paraformer)、中英粤 Paraformer

**中文模型与确切大小**（逐一核实）：
| 模型 | 用途 | int8 大小 |
|---|---|---|
| `sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16` | **中英双语流式（推荐主模型）** | encoder 41MB + decoder 3.4MB + joiner 3.1MB ≈ **47.5MB**（[模型文档](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/online-transducer/zipformer-transducer-models.html)） |
| `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23` | 纯中文流式（超轻量） | 20.6 + 1.8 + 1.7 ≈ **24MB**（[HF 文件清单](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23)） |
| `sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20` | 中英双语（官方 wasm demo 默认，精度更高） | 174 + 13 + 3.1 ≈ **190MB**（官方 wasm 产物 .data = 199MB） |
| `sherpa-onnx-streaming-zipformer-multi-zh-hans-2023-12-12` | 简体中文流式 | 67 + 1.2 + 1.0 ≈ **69MB** |

中英混读**必须用双语模型**（zipformer-bilingual-zh-en）；纯中文稿件可用 14M/多中文模型进一步缩小体积。

**构建与部署要求**（来自 [wasm/asr CMakeLists](https://github.com/k2-fsa/sherpa-onnx/blob/master/wasm/asr/CMakeLists.txt) 与 [构建文档](https://k2-fsa.github.io/sherpa/onnx/wasm/build.html)）：
- Emscripten + SIMD（`./build-wasm-simd-asr.sh`），关键 flags：`-s FORCE_FILESYSTEM=1 -s INITIAL_MEMORY=512MB -s ALLOW_MEMORY_GROWTH=1`，**无 pthreads → 不需要 SharedArrayBuffer → 不需要 COOP/COEP 头**，任意静态服务器（`python3 -m http.server`）即可部署
- 产物：`index.html` / `app.js` / `sherpa-onnx.js`（9KB）/ `sherpa-onnx-wasm-asr-main.js`（90KB）/ `sherpa-onnx-wasm-asr-main.wasm`（10MB）/ `sherpa-onnx-wasm-asr-main.data`（模型权重包，可用 Emscripten file_packager 换成 small/14M 模型重打，或改造为按 URL 分文件加载）

**模型加载/自托管/缓存**：
- 产物全静态文件，直接放进 Docker 镜像由 Caddy 分发即可（模型可预打进 .data 或同域名分文件）；无第三方 CDN 依赖
- 浏览器端默认 HTTP 缓存（.wasm/.data 大文件配 Caddy `Cache-Control` 即可）；无内置 IndexedDB 持久化，需要时可自行用 Cache Storage/OPFS 缓存模型文件

**集成方式**：
- 无官方浏览器 npm 包（npm `sherpa-onnx` 2.0.4 为 Node addon；社区有 [`speech-asr`](https://www.npmjs.com/package/speech-asr)（1.1.6，"Browser-based real-time speech recognition using sherpa-onnx WebAssembly"，2025-12 更新）等封装，但成熟度一般）
- 实践做法：把官方 build 产物 vendored 进 `public/wasm/`，在 **Web Worker** 里加载 `sherpa-onnx-wasm-asr-main.js`，主线程只做 UI（Emscripten 模块在 Worker 运行无障碍，官方示例未包 Worker，需自行封装）

**麦克风采集**：`getUserMedia` + AudioWorklet（Safari 14.1+），重采样为 16kHz 单声道 float32 PCM 喂给 `AcceptWaveform`。

### 2. moonshine-wasm（次选，集成体验最佳）

**项目现状**：
- [moonshine-ai/moonshine](https://github.com/moonshine-ai/moonshine)：11,703 stars，最近推送 2026-11-10，release v0.1.6（2026-11-06）
- 注意：旧库 [`@moonshine-ai/moonshine-js`](https://github.com/moonshine-ai/moonshine-js)（仅英/西语）已于 2026-08 归档，官方统一到新库 "Moonshine Voice"
- npm：[`@moonshine-ai/moonshine-wasm`](https://www.npmjs.com/package/@moonshine-ai/moonshine-wasm) v0.1.6（2026-11-07 发布），MIT

**流式 API**（[wasm 绑定 README](https://github.com/moonshine-ai/moonshine/blob/main/language-bindings/wasm/README.md)）：
```ts
import { MicTranscriber } from '@moonshine-ai/moonshine-wasm';
const mic = new MicTranscriber()
  .onText((text) => console.log('…', text))   // 流式部分结果
  .onLine((line) => console.log('✓', line.text)); // 按句提交
await mic.load(); await mic.start();
```
- 还支持 `Transcriber.load({ language: 'en' })` 语言参数与 **keyterms 自定义词表**（可在朗读过程中动态替换——对"匹配提词稿"场景有增益）

**中文支持**：
- ✅ 有：`moonshine-streaming-tiny-zh`（34M 参数，流式，MIT，[HF 仓库](https://huggingface.co/moonshine-ai/moonshine-streaming-tiny-zh)，safetensors 103.1MB；量化 .ort 资产由官方 CDN 分发，具体以 [download.moonshine.ai](https://download.moonshine.ai) 清单为准）
- ⚠️ 精度短板：官方[模型表](https://moonshine-voice.readthedocs.io/en/latest/models/available-models/)中文 Tiny Streaming CER 16.1%（远弱于 zipformer-small 的中文效果），且**中文只有 Tiny 一档**（无 Small/Medium）
- ⚠️ 文档示例默认 `language: 'en'`；JS 端加载 zh 模型文档未显式示范，**需 PoC 实测**

**模型加载/自托管/缓存**（[官方文档](https://moonshine-voice.readthedocs.io/en/latest/using/downloading-models/)，明确支持）：
- 默认从 `https://download.moonshine.ai/` 下载，自动存入 **Cache Storage（`moonshine-models-v1`）**
- **自托管：官方支持** —— "Pass `modelsFrom` / a custom `baseUrl` when you host the assets yourself instead of using the CDN"，可直接指向自己 Docker 域名

**许可证**（[license 文档](https://moonshine-voice.readthedocs.io/en/latest/license/)）：
- 代码 MIT；**所有流式模型（含中文 Tiny Streaming）MIT**，可商用；仅旧版"非流式非英语"模型（如 zh-base）是非商业 Community License（已被流式版取代，避免使用即可）

**浏览器兼容**：纯 WASM（onnxruntime 后端），无需 WebGPU、无需 COOP/COEP；官方 [examples](https://moonshine-voice.readthedocs.io/en/latest/examples/) 含 `web-stt`（"Real-time speech recognition in the browser via WebAssembly; nothing is uploaded"）。

### 3. whisper.cpp（whisper.wasm / stream.wasm）— 不推荐做实时跟随

- [ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp)：56,081 stars，当天有提交，MIT，v1.9.6（2026-11-23）
- `examples/stream.wasm`：浏览器实时麦克风转写（[在线 demo](https://ggml.ai/whisper.cpp/stream.wasm/)）；桌面版 stream 每 0.5s 采样、约 3s 音窗连续转写 → **伪流式，延迟秒级**
- **部署硬要求**：[examples/server.py](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server.py) 明确添加 `COOP: same-origin` + `COEP: require-corp`（注释："Add required headers for SharedArrayBuffer"）→ 需要多线程 wasm + 跨域隔离头
- 模型：ggml tiny 75MB / base 142MB（fp16），q5 量化约 31MB / 57MB（[官方模型仓库](https://huggingface.co/ggerganov/whisper.cpp)）；多语言模型含中文，但 tiny/base 中文准确率一般，且 whisper 在静音处有"幻觉重复文本"的通病——对"读稿跟随"是致命体验问题
- 模型自托管可行（模型文件同域名分发即可）；集成需 vendored wasm，无 npm

### 4. transformers.js + whisper-web — 不推荐做实时跟随

- [huggingface/transformers.js](https://github.com/huggingface/transformers.js)：16,491 stars，当天有提交，Apache-2.0；npm [`@huggingface/transformers`](https://www.npmjs.com/package/@huggingface/transformers) v4.3.2（2026-11-25），官方支持 Web Worker
- **[Xenova/whisper-web](https://github.com/Xenova/whisper-web)（3.3k★）最后提交 2023-12-07，两年未维护、无 LICENSE 文件 → 不要作为代码基座**
- 官方现役示例：[realtime-whisper-webgpu](https://huggingface.co/spaces/Xenova/realtime-whisper-webgpu)（WebGPU 实时流式，whisper-base）
- 流式本质仍是 **chunk 模式**（`chunk_length_s` 3~5s 分窗 + TextStreamer 回调），延迟 1~3s 起
- **Safari 限制**：WebGPU 于 Safari 26（2025-09，WWDC25）起默认启用（[WebKit](https://webkit.org/blog/17848/release-notes-for-safari-technology-preview-238)）；旧 Safari 只能走 WASM 后端，移动端实时性不可用
- 模型大小（[onnx-community/whisper-tiny](https://huggingface.co/onnx-community/whisper-tiny) / [whisper-base](https://huggingface.co/onnx-community/whisper-base) 实测）：tiny int8 = 9.7MB(encoder) + 29.3MB(decoder) ≈ **39MB**；base int8 ≈ **73MB**；多语言含中文
- 模型加载：默认从 HF Hub 拉取并用**浏览器 Cache API** 缓存；`env.remoteHost`/`allowLocalModels` 可指向自托管地址 → 三个方案里自托管文档最完善
- 定位建议：适合"离线整段转写/导出字幕"等非实时需求；不适合做"读一句跟一句"的滚动推进

### 5. vosk-browser — 可用备胎，不推荐主选

- 现地址 [ccoreilly/vosk-browser](https://github.com/ccoreilly/vosk-browser)：531 stars，最近推送 2025-12-07，Apache-2.0；上游 [alphacep/vosk-api](https://github.com/alphacep/vosk-api) 15,310 stars（2026-12-02 有提交，组织已由 alphacephei 更名 alphacep）
- npm `vosk-browser` 0.0.8：**最后发布 2022-12-25，三年未发版**（仓库有零星维护）
- 优点（本轮核实）：专门编译为 **Web Worker** 运行；`partialresult` 事件真流式；模型 tar.gz 同源 URL 加载，worker 内用 Emscripten **IDBFS 挂载 /vosk（IndexedDB 持久化模型）**；GitHub Pages demo 未设 COOP/COEP 头仍可跑 → **无需跨域隔离**
- 中文模型：`vosk-model-small-cn-0.22` **42MB**（[官方模型页](https://alphacephei.com/vosk/models)）；大模型 1.3GB 不适合浏览器
- 硬伤：单维护者、Kaldi 时代方案，中文新模型生态与新硬件优化远不如 sherpa-onnx；示例代码还在用废弃的 createScriptProcessor

### 6. FunASR wasm（runtime/web）— 关注项

- [modelscope/FunASR](https://github.com/modelscope/FunASR)：21,276 stars，2026-12-08 有提交；`runtime/web` 提供 funasr-wasm-demo（onnxruntime-web + paraformer-zh-streaming，纯浏览器本地）
- 缺点：demo 级工程，无 npm 库、无稳定浏览器 API；流式 paraformer 中文模型 int8 两百 MB 量级（未逐一核实）；集成成本高。若未来要做"两遍扫描"高精度中文方案可回头看

---

## 四、iOS/iPad Safari 兼容性（硬条件②）

| 特性 | Safari/iOS 最低版本 | 对方案的影响 |
|---|---|---|
| WASM 基础 | iOS 11+ | 无影响 |
| **WASM fixed-width SIMD** | **iOS 16.4+**（2023-03） | sherpa-onnx 官方 wasm 为 SIMD 构建 → iPad 需 iPadOS 16.4+（2023 年起设备基本全覆盖）；更老设备需自行非 SIMD 重编 |
| WASM Threads / SharedArrayBuffer | iOS 15.2+，**且必须 COOP/COEP 跨域隔离** | 只有 whisper.cpp 路线需要；sherpa-onnx / moonshine / vosk-browser 均不需要 |
| WebGPU | **Safari 26**（2025-09 起）默认启用 | 仅 transformers.js WebGPU 提速用；非必需，且旧系统 iPad 无 WebGPU |
| getUserMedia + AudioWorklet | Safari 14.1+；必须 HTTPS + 用户手势授权 | 所有方案共用；生产站已是 HTTPS，满足 |

依据：[WASM 浏览器支持综述](https://localmode.dev/blog/compatibility/wasm-support)、[SAB 支持表](https://www.testmuai.com/learning-hub/sharedarraybuffer-browser-support)、[WebAssembly features 官方表](https://webassembly.org/features)、[Safari 26 WebGPU（WWDC25）](https://discuss.privacyguides.net/t/news-from-wwdc25-webkit-in-safari-26-beta/28226)、[LiteRT issue #10903](https://github.com/google-ai-edge/LiteRT/issues/10903)

**Caddy 跨域隔离头配置**（仅当选择 whisper.cpp/多线程 wasm 路线时需要；sherpa-onnx/moonshine 路线**不需要**，不加头反而省去 COEP 对第三方资源的 CORP 限制）：

```caddyfile
example.com {
    header {
        Cross-Origin-Opener-Policy "same-origin"
        Cross-Origin-Embedder-Policy "require-corp"
    }
    # 模型大文件建议加长缓存
    @wasm path /wasm/*
    header @wasm Cache-Control "public, max-age=31536000, immutable"
}
```
（语法依据 [Caddy header 指令文档](https://caddyserver.com/docs/caddyfile/directives/header)；COOP/COEP 语义见 [MDN](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Cross-Origin-Opener-Policy)）

---

## 五、模型加载与缓存策略（硬条件③：自托管）

| 方案 | 自托管 | 浏览器缓存 | 首次加载体验 |
|---|---|---|---|
| sherpa-onnx WASM | ✅ 最彻底：js/wasm/data 全部产物进 Docker 镜像，同域名分发，零外部依赖 | HTTP 缓存（配 immutable 长缓存即可）；如需离线二次秒开可自行存 Cache Storage/OPFS | 双语 small int8 ≈ 47.5MB + wasm 10MB ≈ **60MB 首载**；纯中文 14M ≈ 24MB + 10MB ≈ 35MB |
| moonshine-wasm | ✅ 官方支持：`modelsFrom`/`baseUrl` 指向自己域名 | ✅ 内置：Cache Storage `moonshine-models-v1`（二次访问秒开；`?fresh=1` 强制刷新） | zh tiny 量化资产约几十 MB（以 CDN 清单为准） |
| whisper.cpp | ✅ 模型 bin 文件同域名分发 | HTTP 缓存 | tiny q5 ≈ 31MB，base ≈ 142MB |
| transformers.js | ✅ `env.remoteHost`/local models | ✅ 内置 Cache API（按 URL 缓存模型文件） | tiny int8 ≈ 39MB |
| vosk-browser | ✅ 模型 tar.gz 同域名分发 | ✅ 内置 IndexedDB（IDBFS /vosk） | small-cn 42MB |

> 首载体验优化通用做法：把模型文件与 wasm 一起进镜像 → Caddy `Cache-Control: immutable` → 首次访问后浏览器缓存命中； sherpa-onnx 路线如需"永不重复下载"，可加一段 Service Worker 把模型存 Cache Storage（与 moonshine 内置机制同理）。

---

## 六、与"语音跟随"的匹配策略建议（简述）

- 用**流式部分结果**（zipformer partial / moonshine onText）做"提前提示"，用**提交句**（moonshine onLine / vosk result / zipformer 稳定结果）做滚动推进锚点，避免用抖动的 partial 直接驱动滚动
- 匹配算法：稿件与识别文本都做归一化（去标点、全半角统一、繁简归一、数字归一）后，用滑窗编辑距离/最长公共子序列在稿件上找识别句位置，推进到句尾；中英双语模型对中英混排稿件更稳
- 纯流式 transducer 无标点输出，匹配必须自己归一化；moonshine 的按句提交（onLine）天然贴合"一句一推"

---

## 七、硬条件满足情况汇总（前 2 名）

| 硬条件 | ① sherpa-onnx WASM | ② moonshine-wasm |
|---|---|---|
| 中文流式 | ✅ 最好：双语 zipformer 专用流式模型多档可选 | ✅ 有但仅 Tiny 档，CER 16.1% 偏高；JS 端加载 zh 模型需 PoC 实测 |
| iPad Safari 可用 | ✅ WASM SIMD，iPadOS 16.4+，无 SAB/COOP-COEP/WebGPU 依赖 | ✅ 纯 WASM，无特殊头与 WebGPU 依赖 |
| 模型自托管 | ✅ 全静态产物进镜像即可（官方 wasm 构建流程成熟） | ✅ 官方 `modelsFrom`/`baseUrl` 自托管 + 内置 Cache Storage |

**最终建议**：主选 **sherpa-onnx WASM + streaming-zipformer-small-bilingual-zh-en（int8 47.5MB）**（纯中文稿可用 zh-14M 24MB 减负），vendored wasm 进 `public/wasm/` 并封装 Worker；若希望 npm 集成与内置模型缓存、且能接受先用 Tiny 档中文精度，则 **moonshine-wasm** 是最省事的路径，建议两个各做半天 PoC 实测中文识别效果后定稿。

---

## Caveats / 待实测

1. moonshine-wasm 在 JS 端加载中文模型（`language: 'zh'` / 模型 spec）文档未显式示范，需 PoC 验证；量化 .ort 实际大小未直接抓到（404 探测失败），以 download.moonshine.ai 实际清单为准
2. sherpa-onnx 无官方浏览器 npm 包，Worker 封装与 .data 重打包（file_packager）是主要集成工作量；`speech-asr` 等社区包成熟度未验证
3. FunASR streaming paraformer、SenseVoice（非流式）的浏览器侧模型大小未逐一核实，仅量级参考
4. 中文 ASR 精度对比基于各官方基准表（moonshine zh CER 16.1% vs zipformer 官方 demo 体验），**同一批朗读语料的横评未做**，建议 PoC 阶段用真实稿件实测
5. whisper 静音幻觉问题为社区已知通病（未附单一来源），对自动跟随影响大，本报告据此将 whisper 路线降级
