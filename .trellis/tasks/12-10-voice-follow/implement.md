# Implement: 语音跟随自动提词

## 执行顺序

### 步骤 0（POC 前置，最高风险先验证）
- [ ] `scripts/fetch-wasm.sh`：获取/构建 sherpa-onnx WASM SIMD asr 产物（首选官方 release 预编译包；否则 Docker `emscripten/emsdk` 跑 `build-wasm-simd-asr.sh` + file_packager 重打 small-bilingual int8 模型为 `.data`）
- [ ] 产物落位 `public/wasm/`（sherpa-onnx.js、*-asr-main.js/.wasm/.data，约 60MB）
- [ ] 手工验证：临时页面加载 glue → `init` → `ready` → 喂一段 PCM 能出中文 partial
- [ ] 验证 server.js 对 `.wasm` 返回 `application/wasm` MIME（不行则小改 server.js）
- ⚠️ 此步失败 → 停止后续步骤，触发 design.md §1 备选（moonshine-wasm）重新评估

### 步骤 1（纯函数，可独立验证）
- [ ] `src/utils/scriptMatcher.js`：`normalizeText` + `matchForward(recText, tokens, baseline, {window:120, maxSkip:3, threshold:0.6})` → `{newIndex, score}` 或 `null`；只前进、单步上限
- [ ] 浏览器 console 用真实稿件 + 模拟识别串验证匹配行为（错字/跳字/重读/超窗）

### 步骤 2（采集与引擎）
- [ ] `public/audio-worklet.js`：48k→16k 单声道降采样 processor
- [ ] `src/composables/useAudioCapture.js`：getUserMedia + AudioWorklet，100ms PCM 块回调；权限拒绝 → 明确 error
- [ ] `public/asr-worker.js`：经典 Worker，importScripts glue，init/start/stop/pcm 协议，partial 200ms 节流
- [ ] `src/composables/useAsrEngine.js`：Worker 生命周期封装（idle/loading(x%)/ready/listening/error）

### 步骤 3（显示层）
- [ ] `TeleprompterDisplay.vue`：新增 `voiceTargetIndex`/`voiceActive` props；`tokenOffsetTop(i)` 测量缓存（复用 layoutVersion 失效）；`voiceActive` 时 rAF 改为目标平滑追赶（0.15 插值），关闭时间推进分支；交互结束 emit `positionSettled`；readIndex prop 接 voiceReadIndex（高亮领先）
- [ ] 回归确认：`voiceActive=false` 时现有滚动/拖拽/高亮行为零变化

### 步骤 4（编排与 UI）
- [ ] `src/composables/useVoiceFollow.js`：状态机（idle/loading/ready/listening/error）、matcher 调度、baseline 管理
- [ ] `App.vue`：voiceFollowEnabled（localStorage，不同步）、提词启停联动、错误回退（回退时恢复时间滚动 + 提示）、`positionSettled` 对齐 baseline
- [ ] `ControlPanel.vue`：语音跟随开关 + 状态文案（含加载进度）
- [ ] 浮动麦克风按钮（灰/蓝/黄/红四态）+ 调试面板扩展（识别文本 / matched / baseline）

### 步骤 5（文档与验收）
- [ ] README：功能表加"语音跟随"，说明设备门槛（iPadOS/Safari 16.4+）、首载体积、Caddy 缓存建议
- [ ] 按 PRD 验收标准逐条过（桌面 Chrome + iPad Safari）

## 验证命令

```bash
npm run build          # 必须通过
node server.js         # 生产模式单端口 3000，验证 /wasm/* 静态分发与 MIME
npm run dev            # 开发模式联调
```

手工验收矩阵：桌面 Chrome（主流程 + 回退 + 拖拽对齐）、iPad Safari 16.4+（提词 + 跟随）、关闭开关回归时间滚动、断网/拒权限回退路径。

## 风险文件与回滚点

| 文件 | 风险 | 回滚 |
|---|---|---|
| `TeleprompterDisplay.vue` | 核心滚动逻辑被改坏 | `voiceActive` 分支隔离；回归基线：改动前录屏/记录现有行为 |
| `App.vue` | 状态联动影响主从同步 | 语音状态不进 sync 消息；diff 审查 syncState/broadcastScripts 不动 |
| `server.js` | 仅可能加 MIME 映射 | 单点小改，独立提交 |
| `public/wasm/`（+60MB） | 仓库膨胀 | 独立提交，revert 即可移除 |

提交策略：按步骤分commit（POC/引擎/显示/UI/文档），每步可独立 revert；git 可提交，不可推送。
