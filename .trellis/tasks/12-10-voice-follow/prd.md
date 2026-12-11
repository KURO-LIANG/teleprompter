# 语音跟随自动提词

## Goal

提词时通过语音识别匹配已读内容，自动跟进滚动与高亮位置：朗读者说了才走、停顿即停，替代当前纯时间驱动的滚动（TeleprompterDisplay.vue:114）。目标设备为朗读者正对的提词端（从显端 iPad/手机/大屏），桌面 Chrome 同样可用。

## Background（代码勘察结论）

- `src/composables/useSpeechRecognition.js` 已存在但未启用（Web Speech API 备胎，README 标注"备用，当前未启用"）；错误文案显示曾遇 Google 语音服务网络受限 → 用户明确要求**本地离线、不走云 API**
- `TeleprompterDisplay.vue:55,72-74` 已预留 `readIndex` prop + `effectiveReadIndex = max(scrollReadIndex, props.readIndex)` 外部位置接管钩子，App.vue 未使用 → 语音高亮领先滚动的现成通道
- 分词为字/词两级（App.vue `tokenizeText` :159，token 带 `clean` 归一化字段），高亮由滚动位置推导
- 滚动为时间驱动 `scrollOffset += speed * 0.1` 每帧（TeleprompterDisplay.vue:114），手动拖拽/滚轮临时接管
- 主从同步仅 text/字号/速度/镜像/播放状态，**不同步位置**（commit 717ff66 刻意恢复主从各自独立提词）→ 语音跟随延续此语义
- 技术选型依据：`research.md`（7 个 GitHub 候选对比，2026-12-10 核实）

## Requirements

### R1 跟随机制：纯语音驱动 + 掉线兜底
- 语音跟随开启时滚动完全由识别结果驱动：说了才走，停顿即停；时间推进分支停用
- 引擎不可用（权限被拒/模型加载失败/运行中掉线）时自动回退时间滚动并提示，可重试
- `isPlaying=false` 时识别继续（高亮跟随），仅滚动暂停；恢复播放后滚动平滑追到匹配位置

### R2 识别方案：sherpa-onnx WASM 本地离线
- **sherpa-onnx WASM**（SIMD 构建，Apache-2.0）+ `streaming-zipformer-small-bilingual-zh-en int8`（模型 ≈47.5MB + wasm ≈10MB）
- 真流式 partial 结果驱动；无需 SharedArrayBuffer / COOP+COEP / WebGPU；iPadOS/Safari 16.4+ 与桌面现代浏览器可用，低于门槛给出明确提示并保持其余功能
- 模型与 wasm 产物随 Docker 镜像自分发（`public/wasm/`），零第三方 CDN；Caddy 对 `/wasm/*` 加 immutable 长缓存
- 备选回退：wasm 构建链不可行时切换 moonshine-wasm（design.md §1）

### R3 识别设备与同步：各设备本地识别、位置不同步
- 延续主从各自独立提词（commit 717ff66），不新增 WS 消息；语音跟随开关与状态仅存本地 localStorage，不进 sync

### R4 容错与偏离：只前进 + 滑窗模糊匹配
- 归一化（去标点/全半角/小写）后，从 baseline 向后开窗（120 token，跳过容差 3，命中率阈值 0.6）模糊匹配，命中即推进
- 只前进不回退（重读画面不倒退）；单次推进 ≤ 窗口上限（防跳页）
- 手动拖拽/滚轮优先级最高，交互结束后 matcher baseline 对齐当前行，语音从新位置继续

### R5 语言：双语模型覆盖中英，无需语言配置项
- 中英双语单模型同时识别中文与英文稿件（较原"语言下拉"方案简化，用户结果不变：中英文均可跟随）

### R6 开关入口与权限时机
- 编辑模式控制面板加"语音跟随"开关（本地生效）；提词浮动控制条加麦克风按钮（灰=关/黄=加载中(含进度)/蓝=监听中/红=错误）
- 点击开关（用户手势）即请求麦克风权限并开始模型加载；进入提词直接生效
- 调试面板（三连击）扩展显示识别文本/匹配位置/baseline

## Acceptance Criteria

验收方式：浏览器端到端（Playwright + 真实语音 wav 注入），两轮，报告见 `qa/acceptance-report.md`。

- [x] AC1 开启语音跟随进入提词，正常朗读（含少量口误/错漏字）时滚动与高亮跟随朗读进度推进，停顿超过 2 秒画面不再移动
- [x] AC2 英文段落与中英混排稿件均可跟随（英文词/混排已实测；弱读英文受采集降采样混叠影响，属质量优化项，见 qa 报告遗留观察）
- [x] AC3 手动拖拽到新位置后，继续朗读，语音从新位置跟随
- [x] AC4 关闭语音跟随（开关或麦克风按钮）恢复现有时间滚动，行为与改动前一致；功能默认关闭
- [x] AC5 拒绝麦克风权限 / 模拟模型加载失败时自动回退时间滚动并显示错误原因，提词其余功能不受阻断，可重试
- [x] AC6 模型与 wasm 仅从自有域名加载（无第三方 CDN 请求），首次加载有进度提示，二次访问命中浏览器缓存（61.8MB→0）
- [ ] AC7 桌面 Chrome 与 iPad Safari（iPadOS 16.4+）实测通过；`npm run build` 通过
  - [x] `npm run build` 通过；桌面 Chromium 149 实测通过（含 SIMD 加载与识别）
  - [ ] iPad Safari 待用户真机确认（SIMD 探测与降级提示已实现，不兼容时明确提示并回退）
- [x] AC8 主从同步行为不变：另一台设备开关语音跟随互不影响，sync 消息不含语音字段
- [x] AC9 匹配只前进不回退，单次推进不超过窗口上限；重读时画面不倒退

## Out of Scope

- 跨设备位置同步（一人念多屏跟的广播模式）
- 云端/API 识别（Web Speech API、付费 ASR）
- 繁简归一、数字/日期归一化匹配
- 离线 PWA / Service Worker 模型预缓存（HTTP 缓存够用，列为后续优化）
- 纯中文 24MB 小模型、更多语言、说话人分离
- moonshine-wasm 集成（仅作构建链失败时的回退方向）

## Technical Notes & Risks

- 架构、Worker 协议、匹配算法参数、wasm 获取方式见 `design.md`；执行清单与验证命令见 `implement.md`
- 最高风险：emsdk 构建链（步骤 0 前置 POC 验证，失败即触发备选）
- 首载体积 ≈57.5MB，immutable 缓存缓解；iPadOS <16.4 明确提示不可用
- 回滚：`voiceFollowEnabled` 默认关闭 + 分步独立 commit，revert 即回滚
