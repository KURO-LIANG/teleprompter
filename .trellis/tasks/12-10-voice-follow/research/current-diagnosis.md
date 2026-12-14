# 现有项目诊断：语音跟随链路九项对照

> 基准：2026-12-13 代码（分支 feature/voice-follow，HEAD≈6fd8bb6）。
> 依据：本会话多轮实测数据（用户真实麦克风 + 内置浏览器采样）+ 源码走读。
> 结论标注：❌缺失 / ⚠️部分实现 / ✅达标

## 1. Sherpa-ONNX 模型及解码参数 ⚠️

- 模型：`sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16` int8（encoder 41MB + decoder 3.4MB + joiner 3.1MB），WASM SIMD 单线程（`public/wasm/`，fetch-wasm.sh 构建）。
- 解码：`decodingMethod: 'greedy_search'`，端点 `rule1MinTrailingSilence: 2.4 / rule2MinTrailingSilence: 2.0 / rule3MinUtteranceLength: 20`（public/asr-worker.js:194-201）。
- **诊断**：参数本身合理；但模型档位是 small（官方同族 bilingual-2023-02-20 为 190MB，精度显著更高）——实测中文字错误率 ~40-50%，是定位不稳定的**第一根因**。`hotwordsFile` 为空——已知文稿场景可做词汇/热词增强（open-prompter 的 vocabulary biasing 方向）。

## 2. 音频采集和重采样 ⚠️

- 链路：getUserMedia 原始收音（WebRTC 处理链关闭——实测其压电平）→ AudioContext 默认 48k → AudioWorklet `pcm-downsampler` 线性插值降采样 16k → 自适应增益（RMS 目标 0.12、上限 24x）+ 峰值限制器（0.75/peak）+ 相对噪底静音门控（public/audio-worklet.js）。
- **诊断**：经三轮修复（压电平/削顶/门控误吞）链路已"能用"，但线性插值无抗混叠滤波仍是快语速识别劣化的残留因素；曾试 `AudioContext({sampleRate:16000})` 在 macOS Chrome 上反而压电平（已回退）。正确姿势参考 prompter/efir 的采集层设计（待研究代理结论）。

## 3. 流式识别结果重复消费 ✅

- partial 为累积文本，匹配每次全量重算（useVoiceFollow.handleRecognized 尾部锚定），无消费游标。曾实现"已消费前缀"游标，被 partial 回改（今天三→今天天）打穿，已弃用（commit fb7fc71）。
- **诊断**：无重复消费；Worker 端 `lastPartialText` 去重 + 200ms 节流正常（asr-worker.js maybePostPartial）。

## 4. 文稿匹配是否过度依赖汉字精确匹配 ❌（最大算法短板）

- 现状：匹配基于 `token.clean`（NFKC+小写+去标点）**精确相等**。
- 实测影响：同音/近音替换错字（小九→小玖、早上→上网）在 LCS 中计 0 分。乱码豁免评分（分母排除稿件中不存在的识别字，commit cf800cf）解决了"纯乱码稀释"，但**替换型错字仍拉低得分**——用户实测错字率 40-50% 时，定位得分被压在 0.5-0.7 区间，匹配表现脆弱。
- **这是"识别不准 → 定位不准"的核心算法缺口：缺同音（拼音）等价类匹配。**

## 5. 拼音容错与局部序列对齐 ❌ / ⚠️

- 拼音：完全没有。中文 ASR 错字以同音字为主（玖/九、早/找），拼音等价类匹配（或编辑距离按拼音距离加权）是针对性最强的一刀。
- 局部对齐：窗口内全局 LCS ≈ 近似局部对齐 ✓（天然容忍缺失/乱序），但**无加权**（所有错字等价）。

## 6. 动态搜索窗口 ❌

- 固定 `window: 120` token（scriptMatcher DEFAULT_MATCH_OPTIONS）。无基于语速（tokens/秒滑窗统计）或置信度的动态伸缩，也无"锚定后收缩窗口防误跳、失锚后扩张窗口重扫"的状态化窗口。

## 7. 跟读置信度与位置约束 ⚠️

- 已有雏形：双档接受（score≥0.6 立即推进；0.45-0.6 需相邻提案连续 2 次——时间一致性平滑）、单调前进、单步 ≤ 窗口、命中数 ≥2 下限（cf800cf）。
- 缺：显式置信度评分（应融合：LCS 得分、命中率、错字/乱码率、音量门控状态、提案一致性历史）；**低置信度冻结**（评分徘徊时冻结推进、防抖动）；位置约束只有单调+窗口，无"预期位置带"（按语速预测当前应在的位置，越界拒绝）。

## 8. 脱稿检测与重新定位 ❌

- 现状：失配时 LCS 得分低 → 不推进（被动冻结）；手动拖拽可重锚（onManualPosition，拖拽结束 positionSettled → baseline 对齐）。
- 缺：连续 N 秒低分 → 判定脱稿 → 状态提示 + 主动全文重扫描（用当前识别片段在全文找最佳锚点自动重定位，需防误锚：候选位置需连续多帧一致）。open-prompter/prompter 的 catch-up/re-anchor 机制待研究代理结论。

## 9. 滚动逻辑与语音识别耦合 ⚠️

- 现状：识别侧设 `voiceTargetIndex`（最新匹配点），Display rAF 每帧 `scrollOffset += (target-offset)*0.15` 平滑追赶（TeleprompterDisplay.vue voiceActive 分支）。
- **诊断**：耦合度可接受（单一 target 输入），但缺：
  - **预测/确认分离**（prompter 模式：predicted position 立即驱动视觉，confirmed position 才作匹配基准）
  - 语速预测外推（按最近 tokens/s 把目标前推 0.3-0.5s，抵消识别固有 ~1s 延迟）
  - 追赶速度自适应（距离大时加速、接近时减速到位，消除"突跳感"）

## 补充诊断（清单外）

- **引擎抽象已就绪**：local/webspeech 双引擎共享匹配管线（commit 10dd392）——多引擎接入架构与参考项目方向一致，新增拼音匹配应做在**共享匹配层**（两引擎同时受益）。
- **ASR 无词级置信度输出**：sherpa wasm 不提供 per-token confidence，置信度只能由匹配质量推导——参考项目若用带置信度引擎，属引擎能力差异。
- **无标点**：zipformer 输出无标点，归一化已覆盖 ✓。
- **实测量化基线**（本轮真实朗读）：识别 ~50% 字错/丢；跟随成功率：全稿 27 字推进到 matched 23，延迟 ~1s；卡死场景 = 替换错字密集段（已通过乱码豁免缓解一半）。

## 优化优先级预判（待参考项目研究佐证后定稿）

1. **拼音等价 + 加权 LCS**（同音 0.2/异音 1.0 权重编辑距离）——直击替换错字
2. **置信度评分 + 低置信冻结 + 动态窗口**
3. **脱稿检测与全文重锚定**
4. **预测/确认分离 + 语速外推 + 平滑滚动升级**
5. 模型档位升级（190MB 可选）与热词增强
