# Design: 语音跟随自动提词

> 选型依据见同目录 `research.md`（2026-12-10 核实的 GitHub 现状对比）。

## 1. 技术选型

**sherpa-onnx WASM** + `sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16`（int8：encoder 41MB + decoder 3.4MB + joiner 3.1MB ≈ 47.5MB）+ 官方 wasm 产物（`sherpa-onnx-wasm-asr-main.wasm` ≈ 10MB）。

满足三个硬条件：

| 硬条件 | 结论 |
|---|---|
| 中文流式识别 | 真流式 transducer，逐 chunk 出 partial；中英双语一个模型覆盖（R5 简化：无需语言配置项） |
| iPad Safari | WASM SIMD 需 iPadOS/Safari 16.4+；**无需 SharedArrayBuffer / COOP+COEP / WebGPU**，Caddy 零特殊头 |
| 模型自托管 | js/wasm/data 全静态进 Docker 镜像，同域名分发，零第三方 CDN |

**备选方案（回退触发器）**：若实现期 PoC 发现 wasm 构建链不可行，切换 `moonshine-wasm`（npm + TS API + 官方自托管 `modelsFrom` + 内置 Cache Storage；代价：中文仅 Tiny 档 CER 16.1%）。whisper.cpp / transformers.js / vosk-browser 已被 research.md 排除（伪流式/停更/维护弱）。

**首载体积**：≈ 57.5MB（模型 47.5 + wasm 10），Caddy `Cache-Control: immutable` 长缓存缓解二次访问；MVP 用 HTTP 缓存，Service Worker 预缓存列为后续优化。

## 2. 架构与边界

```
src/
├── composables/
│   ├── useVoiceFollow.js        # 编排层：状态机 + 基线管理（新增）
│   ├── useAsrEngine.js          # Worker 封装：加载/启停/状态（新增）
│   ├── useAudioCapture.js       # getUserMedia + AudioWorklet → 16k PCM（新增）
│   ├── useWebSocket.js          # 不改动同步语义（R3：位置不同步）
│   └── useSpeechRecognition.js  # 保持不动（Web Speech 备胎代码，不启用）
├── utils/
│   └── scriptMatcher.js         # 纯函数：归一化 + 前向模糊匹配（新增）
├── workers/  (放 public/，见 §4)
└── components/
    ├── TeleprompterDisplay.vue  # 改动：语音驱动滚动 + token 定位测量
    └── ControlPanel.vue         # 改动：语音跟随开关 + 状态指示
public/
├── wasm/                        # vendored sherpa-onnx 产物（新增，构建脚本生成）
└── asr-worker.js                # 经典 Worker：importScripts glue + AcceptWaveform 循环（新增）
```

### 状态机（useVoiceFollow）

```
idle ──启用开关(用户手势)──▶ loading ──模型+wasm就绪──▶ ready
loading ──失败──▶ error（回退时间滚动 + 错误提示，可点重试）
ready ──进入提词/播放──▶ listening ──停止提词/关开关──▶ ready/idle
listening ──引擎掉线──▶ error（同上回退）
```

- 语音跟随状态（开关/识别状态）**只存本地 localStorage，不进 WS sync 消息**（R3）
- `listening` 时 `isPlaying=false` 仍继续识别（高亮跟随），只是滚动不动；恢复播放后滚动平滑追到当前匹配位置

### 数据流

```
麦克风 getUserMedia → AudioWorklet(48k→16k 单声道 float32)
  → postMessage(transferable PCM 100ms chunk) → asr-worker.js
  → sherpa-onnx AcceptWaveform → partial text 回传主线程（节流 ~200ms）
  → scriptMatcher.match(recText, tokens, baselineIndex) → 新 readIndex 或 null
  → App.vue：voiceReadIndex（驱动高亮） + voiceTargetIndex（驱动滚动目标）
  → TeleprompterDisplay：rAF 内向 target 平滑插值，到达即停
```

## 3. 匹配算法（scriptMatcher.js，纯函数）

1. **归一化**（稿件 token.clean 已有小写/去标点基础，识别文本需同样处理）：去标点（CJK+latin）、全半角统一、小写、去空白；MVP 不做繁简/数字归一（列入 out of scope）
2. **前向滑窗模糊匹配**：从 `baselineIndex` 起，取窗口 `WINDOW=120` 个 token 的 clean 串；识别文本字符序列对窗口做允许跳过的贪心子序列匹配：逐字符消耗 rec，token 可跳过最多 `MAX_SKIP=3` 个 token；取「消耗完 rec 时跳过数最少、位置最靠后」的匹配终点
3. **阈值与推进**：匹配得分（rec 字符命中率）≥ 0.6 才推进；新终点必须 > 当前终点（**只前进不回退**，R4）；单次推进 ≤ WINDOW（防跳页）；得分不足或 rec 太短（<2 字符）返回 null
4. **partial 与 final**：zipformer 无 final 概念，统一用最新 partial 驱动；匹配成功后缓存已消耗的 rec 前缀长度，下次从增量拼接继续，避免重复回退匹配

## 4. ASR 引擎集成

### Worker（public/asr-worker.js，经典 Worker）

- `importScripts('/wasm/sherpa-onnx-wasm-asr-main.js')` 创建 recognizer（配置指向 `/wasm/` 下模型文件路径）
- 消息协议（主线程 ↔ Worker）：
  - `init {modelDir}` → `ready` / `initError {message}`
  - `start` / `stop`
  - `pcm {float32 buffer}` （transferable，100ms 块）→ `partial {text}`（Worker 内 200ms 节流）
- 不走 Vite 打包（放 `public/`，避免 bundle 处理 Emscripten 胶水）

### 音频采集（useAudioCapture.js）

- `getUserMedia({audio: {echoCancellation, noiseSuppression: true}})` → AudioWorklet（`public/audio-worklet.js`，Safari 14.1+）降采样 48k→16k 单声道；AudioWorklet 不可用时降级 ScriptProcessor 并 console 警告
- 必须用户手势触发（R6：开关点击时请求权限）

### wasm 产物获取（scripts/fetch-wasm.sh）

- 首选：Docker `emscripten/emsdk` 镜像跑官方 `build-wasm-simd-asr.sh`，产物经 file_packager 重打 `.data`（内嵌 small-bilingual int8 模型），输出到 `public/wasm/`
- 备选：若官方 release 附带预编译 wasm 产物（含模型 .data 的 asr tarball），直接下载解包
- 产物进 git（体积约 60MB，仓库可承受；避免 CI 依赖 emsdk）——若不可行再改为发布时下载脚本
- **构建细节（POC 第一步验证）**：官方 wasm 胶水是否支持运行时传模型 URL；若 `.data` 必须预打包，用 file_packager 重打（`--use-preload-plugins`）

## 5. TeleprompterDisplay 改动

- 新 props：`voiceTargetIndex`（Number，-1=无）、`voiceActive`（Boolean）；沿用现有 `readIndex` prop 传 voiceReadIndex（高亮领先滚动，走 `effectiveReadIndex = max(...)` 现成钩子，TeleprompterDisplay.vue:72-74）
- **token 定位测量**：新增 `tokenOffsetTop(i)`（读 span 元素 `offsetTop`，缓存数组；text/fontSize/resize 时失效——复用 `layoutVersion` 失效机制）
- 目标偏移：`targetOffset = tokenOffsetTop(target) + contentPaddingTop - clientH * 0.33`（对齐现有 reading-line top:33%）
- rAF 循环：`voiceActive` 时不做时间推进（TeleprompterDisplay.vue:114 分支），改为 `scrollOffset += (targetOffset - scrollOffset) * 0.15` 的平滑追赶，距离 < 1px 停止
- 手动拖拽/滚轮结束（`onPointerUp`/交互超时）时，emit `positionSettled(readIndexAtLine)` → App 把 matcher baseline 对齐到当前行（R4：拖拽后语音从新位置继续）
- 兼容守卫：`voiceActive` 为 false 时一切走现有路径（时间驱动），零回归风险

## 6. App.vue / ControlPanel.vue 改动

- App：`voiceFollowEnabled`（localStorage `teleprompter.voiceFollow`，不同步）、engine 状态 refs、提词启动/停止联动 engine 生命周期、错误回退（`voiceActive=false` → 时间滚动恢复）
- ControlPanel：新增"语音跟随"开关（附状态文案：未启用/加载中 x%/监听中/错误+原因）；不打进 syncState/broadcastScripts
- 提词浮动条：麦克风按钮（灰=关 / 蓝=监听中 / 黄=加载中 / 红=错误），点击即切换，切换走用户手势请求权限
- 调试面板（三连击）扩展：显示识别文本、匹配 index、baseline——验收和现场调参用

## 7. 兼容性与部署

- **浏览器门槛**：iPadOS/Safari 16.4+（WASM SIMD）、桌面 Chrome/Edge/Firefox 现代版；低于门槛 → 引擎不初始化，提示"设备不支持本地语音识别"，其余功能不受影响
- **HTTPS**：getUserMedia 硬要求；现有部署（Caddy + Let's Encrypt）满足；`localhost` 开发亦满足
- **Caddy**：`/wasm/*` 加 `Cache-Control: public, max-age=31536000, immutable`；**不加** COOP/COEP（SIMD 无线程构建不需要，加了反而限制第三方资源 CORP）
- **server.js**：开发与生产均静态服务 `public/wasm/*`，无需改动（确认 MIME：.wasm 需 `application/wasm`，Node http 需显式映射，server.js 可能要小改）

## 8. 权衡记录

| 决定 | 备选 | 取舍理由 |
|---|---|---|
| sherpa-onnx vendored wasm | moonshine-wasm（npm 一把梭） | 中文精度（Tiny CER 16.1% 不可接受）> 集成便利；备选保留为构建链失败时的回退 |
| 模型内嵌 .data 重打 | 改造 glue 按 URL 分文件加载 | 官方构建链原生支持 .data，改动最小；分文件加载若 PoC 简单则优先（缓存粒度更细）→ POC 决定 |
| partial 直接驱动匹配 | 等 final 句再推 | transducer 无 final；200ms 节流 + 前进单调即可稳定 |
| 产物进 git | CI 构建或运行时下载 | 本仓库无 CI；60MB 可承受；保证 `npm run build` 即完整可用 |
| 语音状态仅本地 | 全房间同步 | R3 已决：延续主从独立提词，避免新增 WS 协议与冲突策略 |

## 9. 风险与回滚

| 风险 | 等级 | 缓解 |
|---|---|---|
| emsdk 构建链在本机不可行 / 官方 glue 不支持运行时配置 | 中 | POC 前置（implement 步骤 1）；备选路径：moonshine-wasm 或预编译产物直下 |
| 中文识别率与稿件匹配率不达预期 | 中 | 调试面板现场观察；阈值/窗口参数可调；双语模型已选 small 档（精度优于 tiny） |
| iPad 旧设备（<16.4）不可用 | 低 | 明确提示 + 功能回退，不影响其他功能 |
| 47.5MB 首载流量 | 低 | Caddy immutable 缓存；纯中文 24MB 模型作为后续体积优化选项 |
| 回滚 | — | 所有改动收敛在新增文件 + TeleprompterDisplay/App/ControlPanel 各一小段；`voiceFollowEnabled` 默认关闭，回滚即关开关 revert 提交 |
