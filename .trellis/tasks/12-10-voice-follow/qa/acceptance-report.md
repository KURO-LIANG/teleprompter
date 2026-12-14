# 语音跟随自动提词 — 端到端验收报告（两轮）

- 被测：分支 `feature/voice-follow`，首轮 HEAD=81a75a9，复验轮 HEAD=e870c6d
- 方法：Playwright + Chromium；`addInitScript` 覆写 getUserMedia + WebAudio 注入真实语音 wav（sherpa-onnx 官方 test_wav 0/1.wav，中英混读与中文）；采集→Worker→sherpa WASM→matcher→UI 全链路真实，仅物理麦克风仿真；另一 context 走假麦克风 flag（环境不支持，改注入方案）
- 证据：本目录截图/采样/日志（`ac*-` 首轮，`ac*r-` 复验轮）；测试工装在 /tmp/voicefollow-qa（不入库）

## 首轮结论（81a75a9）：6 缺陷，AC2/6/7 部分通过

AC1/3/4/5/8/9 PASS；发现缺陷：
1. [高] `<br>` token offsetTop=0 污染 tokenTopCache → 段落稿件跳顶 + 二分错位（TeleprompterDisplay.vue ensureTokenTops）
2. [中] onPointerUp 无条件 emit positionSettled → 三连击/单击污染 matcher baseline
3. [中] tokenizeText 词分支不切全角标点 → `Monday，today` 合并为不可匹配 token（App.vue + scriptMatcher.js 双端口径）
4. [中] server.js 无缓存头 → AC6 二次访问 61.8MB 全量重下
5. [中] 无 WASM SIMD 探测 → 不兼容浏览器只有通用报错
6. [低] endpoint rule2=1.2s 偏激进 → 自然停顿重置识别流丢上下文

## 复验结论（e870c6d）：6/6 closed，可交付

| 复验项 | 结果 | 关键证据 |
|---|---|---|
| 缺陷1 跳顶 | closed | br 下标 18 对齐场景 offset 稳定 152px（上轮 180→0）；ac1r-br-near-align.png |
| 缺陷2 点击污染 | closed | 三连击/单击后 matched 恒 -1；真实拖拽仍对齐（12→18）；ac1r-click-no-pollution.png |
| 缺陷3 全角断词 | closed | 稿件 `Monday，today` matched 1→8（"TODAY IS" 全匹配）；ac2r-mixed-final.png |
| 缺陷4 /wasm 缓存 | closed | 二次访问 7 个 /wasm 资源 transferSize 全 0（61.8MB→0）；immutable 头下发；`/`、/assets/* 无缓存头（现状保持） |
| 缺陷5 SIMD 探测 | closed | 31 字节标准探针+提示文案进 dist；正常路径不受影响；不兼容→init 即 error 明确提示并回退 |
| 缺陷6 rule2 2.0s | closed | worker 日志：整句朗读零中途重置，仅首尾静音正常触发（ac2r-console.txt） |
| AC1 停顿停走 | PASS | 静音段位移 0.0px；语音段 matched→12、画面 +152px |
| AC3 拖拽续跟 | PASS | 拖拽 60px 对齐后回放语音从新位置继续，68 采样单调不减 |
| AC4 默认关闭 | PASS | 默认未启用 + mic-off 灰态；关闭态时间滚动 30px/s ≈ 原行为 |
| AC5 错误回退 | PASS | 拒权限/模型 404 两场景 8/8：文案含原因、时间滚动不阻断、重试闭环 |
| AC8 同步不变 | PASS | sync 帧审计无语音字段；slave 开语音 0 条新增出站帧 |
| AC9 只前进 | PASS | matcher 自测 9/9；浏览器采样单调不减 |
| AC2 英文/混排 | 部分通过 | 中文+英文词跟随 OK；弱读英文尾段受**采集链路降采样混叠**影响（见遗留观察），非匹配缺陷 |
| AC7 iPad Safari | 待真机确认 | 桌面 Chromium 149 实测 PASS（含 SIMD 加载识别）；iPad 无真机 |

## 遗留观察（不阻塞验收，质量优化方向）

1. **采集链路降采样混叠**：worklet 48k→16k 线性插值无抗叠滤波，弱读英文识别劣化。对照实验：同段音频直喂 16k 识别完整，模拟浏览器链路出现碎片。建议后续：`new AudioContext({ sampleRate: 16000 })` 让浏览器自带高质量重采样，可整体移除朴素降采样器。
2. **撇号归一**：稿件 `don't` vs 模型输出 `dont`（score 0.5 < 0.6 不命中）。可在归一化层剥离撇号解决；短期建议稿件避免撇号。
3. Caddy 生产侧 `/wasm/*` immutable 头需在实际部署的 Caddyfile 层面确认（server.js 已内置，README 有配置说明）。
