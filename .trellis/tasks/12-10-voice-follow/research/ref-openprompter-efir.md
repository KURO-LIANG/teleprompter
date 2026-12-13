# 参考项目调研：open-prompter 与 efir

> 调研日期：2026-12-13
> 源码根目录：
> - open-prompter：`/tmp/voice-follow-research/open-prompter`（HEAD `e98c299`，Release 3.5，2026-12-10）
> - efir：`/tmp/voice-follow-research/efir`（HEAD `0d6a151`，Release 1.4.2，2026-11-24）
>
> 下文路径均相对各自源码根目录；为区分同名根文件，`open-prompter/...`、`efir/...` 前缀的路径相对 `/tmp/voice-follow-research`。行号以克隆时的 HEAD 为准。两个项目均完整克隆到本地，结论全部来自源码/仓库内文档，未运行其单元测试或真机。

---

## 一、open-prompter

### 1. 技术架构与数据流

**定位**：iOS 17+/macOS 14+ 原生 SwiftUI 提词器，MIT，单机离线，无账号/无网络请求。README 明确 "no network calls of any kind"（`open-prompter/README.md:81`），语音与相机全部 on-device。

**整体数据流**（从文件到屏幕滚动；图中短文件名均位于 `OpenPrompter/Features/` 对应目录，完整路径见下表）：

```
Markdown 文件
  → swift-markdown 自定义 visitor 解析为 ParsedScript.blocks（README.md:115）
  → VoiceTracker.loadScript(blocks:) 逐 block 分词，token 带 blockIndex（VoiceTracker.swift:259-297）
  → SFSpeechRecognizer / SpeechAnalyzer 累积词流（SpeechBackend.swift:147-182 / SpeechAnalyzerBackend.swift:221-234）
  → FillerWords.strip → 滚动窗口最后 6 词（VoiceTracker.swift:759-765, ScriptAligner.swift:45-47）
  → ScriptAligner.align(cursor, 可见范围, 静默时长) → 新 cursor + confidence（ScriptAligner.swift:170-313）
  → cursorBlockLocation → 块内比例（VoiceTracker.swift:305-322）
  → 视图用真实 block frame + 块内比例 + 半行基线修正算目标像素 Y（TeleprompterView.swift:1779-1806）
  → target = contentY - READ线Y；每帧 voiceTrackingTick 做速度控制（TeleprompterView.swift:1804-1807, 1943-1950）
  → AutoScroller.offset → SwiftUI .offset(y: -offset)（TeleprompterView.swift:459-468）
```

**架构要点**：

| 层 | 实现 | 证据 |
|---|---|---|
| UI | SwiftUI，单页，`TimelineView(.animation)` 驱动逐帧积分 | `open-prompter/README.md:118`；`OpenPrompter/Features/Prompter/TeleprompterView.swift:211-219` |
| Markdown 解析 | apple/swift-markdown + 自定义 ScriptVisitor，剥离 front matter/callout/脚注/方括号 | `open-prompter/README.md:115`；`open-prompter/project.yml:29-35` |
| ASR | 默认 `SFSpeechRecognizer`（强制 on-device）；iOS 26+ Labs 可切 `SpeechAnalyzer` | `OpenPrompter/Features/VoiceTracking/SpeechBackend.swift:134-144`；`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:375-398` |
| ASR 抽象 | `SpeechBackend` 协议，两个后端输出同一种 `[String]` 词流，下游无感 | `OpenPrompter/Features/VoiceTracking/SpeechBackend.swift:44-83` |
| 音频 | 每个后端自建 `AVAudioEngine` input tap（1024 帧）；共享 `AudioSessionCoordinator` 仲裁音频会话 | `OpenPrompter/Features/VoiceTracking/SpeechBackend.swift:200-223`；`OpenPrompter/Features/VoiceTracking/SpeechAnalyzerBackend.swift:261-308`；`OpenPrompter/Features/Recording/AudioSessionCoordinator.swift:60,197` |
| 滚动 | `AutoScroller` 纯函数时间积分 + P 控制器/低通/动量；视图只喂 tick 与 speed | `OpenPrompter/Features/Prompter/AutoScroller.swift:13-332` |
| 文件 | 系统文件协调器读写 iCloud/Obsidian 文件夹；`NSMetadataQuery` 监听 | `open-prompter/README.md:116-117` |

**关键设计：识别后端可替换但下游完全不变**。`VoiceTracker.start()` 只在 iOS 26 且 Labs 开关打开时尝试 `SpeechAnalyzerBackend`；同步不可用或运行中硬失败都会无缝回退 `SFSpeechBackend`，`isActive` 不翻转（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:383-397, 465-481, 526-538`）。自然 `isFinal` 到达时销毁并重新 `start()`，以跨过识别器约 30–60 秒的自然停止（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:487-494`）。

**语言限制**：`startBackend` 把 locale 硬编码为 `en-US`（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:435-441`），token 化、音码、bias 提取也全部按英文设计。它是"英文提词器"，不是可直接多语言化的参考；中文迁移必须同时替换 locale、分词、拼音/音码和词汇增强打分。

**麦克风与录音共存**：注释中的"共享相机音频 CMSampleBuffer"是旧路径（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:10-17`）；当前 live 路径实际由 ASR 后端自己的 `AVAudioEngine` tap 收音（`OpenPrompter/Features/VoiceTracking/SpeechBackend.swift:185-223`），同时录音侧通过 `ensureAudioCaptureRunning()` 拉起共享采集（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1709-1712`），由 `AudioSessionCoordinator` 按 role 仲裁（`OpenPrompter/Features/Recording/AudioSessionCoordinator.swift:60-62, 197-211`）。

---

### 2. 原稿词汇增强机制（文件:行号）

**结论：是。** open-prompter 从整篇稿件中提取"最具区分度"的词/短语，作为 `contextualStrings` 喂给识别器；这是 V3 的主要准确率手段。

#### 2.1 提取器

`ScriptBiasVocabulary.extract(from:cap:)`（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:51-141`）：

- 默认上限 **100 条**（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:51`）。
- 输入整篇稿件正文，不依赖 cursor；`loadScript(...)` 时构建一次（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:243, 296`）。
- 输出保留原始大小写（如 `Kubernetes`、`OpenPrompter`、`Q3`），因为 biasing 需要"希望识别器偏好的拼写"，而不是对齐器的小写形式（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:23-25`）。
- 确定性排序，不用 Set 迭代序；大小写不敏感去重，保留首次出现的 surface form（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:27-29, 75-103, 130-140`）。

**打分规则**（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:152-249`）：

| 信号 | 分值 | 行号 |
|---|---:|---|
| 专有名词（首字母大写、非全大写、非句首） | +3 | `OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:203-206` |
| 全大写缩写（≥2 字母）或点分缩写（U.S.） | +3 | `OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:208-217` |
| CamelCase / 内部大写（OpenPrompter、SwiftUI） | +2 | `OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:219-224` |
| 长度 ≥13 | +2 | `OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:226-229` |
| 长度 ≥9 | +1 | `OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:230-233` |
| 字母+数字混合（iPhone17、Q3） | +1 | `OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:235-239` |

**硬排除**：单字符；filler（与 `FillerWords` 共享集合）；约 150 个英文停用词（the/and/of/…）；纯数字长度 <4；无任何正向信号且长度 <4（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:166-192, 241-246, 426-448`）。频率不加权——同一词出现 40 次也只算一条，避免重新引入 "the 出现 40 次" 的预算浪费（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:78-82`）。

**多词专有名词短语**：2–3 个连续、句中、首字母大写（非全大写）的词组成一条 phrase hint，如 "New York Times"；phrase 分数按每个词 +3 计，因此 3 词短语排在最前（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:105-128, 353-389`）。

#### 2.2 消费方式

- **SFSpeechRecognizer**：`request.contextualStrings = biasVocabulary`，同时 `requiresOnDeviceRecognition = true`、`shouldReportPartialResults = true`（`OpenPrompter/Features/VoiceTracking/SpeechBackend.swift:134-144`）。
- **SpeechAnalyzer（iOS 26+）**：`AnalysisContext().contextualStrings = [.general: biasVocabulary]`，作为现代 biasing API 的直接替代（`OpenPrompter/Features/VoiceTracking/SpeechAnalyzerBackend.swift:154-161`）。
- 注释明确指出：`AnalysisContext.contextualStrings` **可以在运行中重新赋值**，以按 cursor 局部重偏置，但因节奏/延迟风险故意未启用（`OpenPrompter/Features/VoiceTracking/SpeechAnalyzerBackend.swift:158-161`）。也就是说 open-prompter 选择"全稿静态偏置"，不随阅读位置变化。
- 若提取结果为空，则完全不设置 `contextualStrings`，行为等同于旧空窗口（`OpenPrompter/Features/VoiceTracking/SpeechBackend.swift:138-144`）。

#### 2.3 局限（对本项目的直接启示）

该提取器是**英文/拉丁文字导向**：专有名词靠首字母大写，缩写靠全大写，CamelCase 靠大小写交替，稀有度靠长度。中文没有大小写、没有空格，直接复用只能拿到数字/长串，价值很低。迁移到中文需要替换为：领域词表/术语表、IDF/互信息稀有度、或稿件内重复出现的专名/产品名/人名（可在分词后按词频×长度×非通用词性打分）。这一点在第三节给出改造建议。

---

### 3. 阅读基准线与跟随算法（文件:行号）

#### 3.1 阅读基准线：READ + FEATHER 双线

open-prompter 用两条水平线定义"读到哪里"和"滚动有多跟手"：

- **READ 线**：视口高度比例，默认 **0.05**（屏幕顶部 5%）。刚说出的词应落在这条线上，目的是让眼睛贴近摄像头（`OpenPrompter/Features/Prompter/TeleprompterView.swift:55-63`）。
- **FEATHER 线**：默认 **0.18**；READ 与 FEATHER 的距离 `feather = featherFraction - readFraction` 驱动控制器的 gain 与速度低通系数（`OpenPrompter/Features/Prompter/TeleprompterView.swift:65-77, 1942`）。
- 两条线都可拖拽；READ 拖动会推动 FEATHER 保持原间距，FEATHER 至少低于 READ 0.05（`OpenPrompter/Features/VoiceTracking/VoiceTrackingOverlayLayer.swift:305-333`）。
- 可视化：右侧 28% 宽的绿色 READ 实线 + 向下展开、逐渐透明的"泪滴"形渐变 + 柔和 FEATHER 线；泪滴高度 = 两条线间距，视觉上直接表达"越宽越平滑"（`OpenPrompter/Features/VoiceTracking/VoiceTrackingOverlayLayer.swift:172-195, 210-275, 338-370`）。焦点模式下整体降到 20% 不透明度但仍可拖（`OpenPrompter/Features/VoiceTracking/VoiceTrackingOverlayLayer.swift:31-49`）。
- 左侧另有 1.5pt 阅读进度条，按 `scrollOffset / maxScrollOffset` 填充，纯展示不可交互（`OpenPrompter/Features/Prompter/ReadingProgressBar.swift:15-44`；`OpenPrompter/Features/Prompter/PrompterViewModel.swift:579-588`）。

注意：open-prompter **不高亮当前词/已读词**，屏幕上只有 READ/FEATHER 线和进度条；"当前读到哪"完全由滚动位置表达。这与 efir 的逐词高亮是两种产品选择。

#### 3.2 目标位置计算

每次 cursor 前进（或字号/视口变化）重算一次目标，而不是每帧重算：

1. `cursorBlockLocation` 返回 `(blockIndex, withinBlockFraction)`；fraction = `(块内 token 序号 + 0.5) / 块内 token 总数`（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:305-322`）。
2. 视图从 `vm.blockFrames` 拿该 block 的真实 `minY/height`，`cursorContentY = frame.minY + fraction * frame.height + fontSize * 0.5`（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1779-1783`）。加半行是修正 SwiftUI `Text` frame 从 ascender 顶部开始、而视觉行中心在下方半行的系统性偏差（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1769-1778`）。
3. `readY = viewportHeight * voiceReadFraction`；`target = cursorContentY - readY`（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1804-1807`）。
4. 没有 block frame 时退化为"按字符数线性映射"的旧路径（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1787-1797`；`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:813-898` 的可见范围也是同一线性近似）。

#### 3.3 对齐算法（ScriptAligner）

核心是一个**带位置先验的局部模糊匹配器**，不是全局搜索。

**Token 化**（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:110-158`）：

- 只保留字母/数字，转小写；撇号被丢弃，`they're → theyre`，使其与 their/there 的音码折叠（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:138-146`）。
- 每个 token 同时计算 `PhoneticEncoder` 音码和 `charOffset`（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:116-129`）。
- 音码是 Metaphone 风格的轻量实现：PH→F、TH→0、CH/SH→X、CK→K、B→P、D→T、V→F、Z→S、Q→K、静音前缀 KN/WR/PS 等（`OpenPrompter/Features/VoiceTracking/PhoneticEncoder.swift:26-183`）。README 称其为 "double-metaphone"（`open-prompter/README.md:120`），但源码头注释明确说它是"pragmatic Metaphone-flavored primary code, not the full Double Metaphone"（`OpenPrompter/Features/VoiceTracking/PhoneticEncoder.swift:13-19`）。

**配置参数**（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:44-81`）：

| 参数 | 默认 | 含义 |
|---|---:|---|
| `windowSize` | 6 | 只取识别结果末尾 6 个词参与评分 |
| `lookBack` | 10 | 正常时向后看 10 token（支持短回读） |
| `lookAhead` | 50 | 正常时向前看 50 token（支持段落内跳读） |
| `matchThreshold` | 0.55 | 有效分 ≥ 0.55 才接受；2.0.7 从 0.65 下调，让 2–3 个干净词也能推进 |
| `locality` | 0.02 | 距 cursor 越远，惩罚越强 |
| `forwardBias` | 0.35 | 向后候选先扣 0.35，使回读更难被接受 |
| `phoneticBonus` | 0.1 | 整个窗口音码完全一致时的最大加分 |
| `widenTimeout` | 5.0 s | 超过 5 秒没匹配就放宽搜索窗口 |
| `widenedLookBack/Ahead` | 50 / 150 | 放宽后的硬上限，防止通用词把 cursor 传送到全文远处 |

**评分公式**（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:14-18, 257-286`）：

```
raw_sim      = (1 - wordLevenshtein/N) + phoneticBonus * phoneticRatio
locality_fac = 1 / (1 + locality * |candidate - cursor|)      // 放宽时 locality=0
penalized    = raw_sim * locality_fac
effective    = penalized - (candidate < cursor ? forwardBias : 0)
accept iff effective >= matchThreshold
```

- 词级 Levenshtein：插入/删除/替换都以"整词"为代价 1（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:319-333`）。
- 候选从 `searchStart...searchEnd-bufN` 逐个滑窗评分，取 effective 最大者（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:238-286`）。
- 匹配成功后 `cursor = candidate + bufN`，即指向"下一个待读词"（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:20-23, 295-300`）。
- 置信度 `confidence` 返回的是 penalized 分数，未扣 forwardBias（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:83-95`）。

**可见范围约束**（这是防"通用词传送"的关键）：

- 视图每帧/每次滚动/字号变化调用 `updateVisibleTokenRange(...)`，把当前屏幕可见的 token 范围（上下各留 2 个 margin）写入 tracker（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:794-898`；`OpenPrompter/Features/Prompter/TeleprompterView.swift:1862-1875`）。
- 对齐时把 `visibleRange` 与 cursor 相对窗口**取交集**；两者都必须同意，通用词不能跳到可见范围内但远离 cursor 的同名实例。若 cursor 本身在可见范围外（用户手动拖走），退化为只用 visibleRange，让语音从新位置接管（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:214-237`）。
- 大字号下可见范围可能只剩 5–10 个 token，小于 12 时以 cursor 为中心对称扩到至少 12 个 token，避免"识别到了但窗口里没有候选"（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:873-897`）。

**识别缓冲**：`handleRecognizerResult` 用识别器**累积结果**的末尾 `windowSize` 个词替换滚动缓冲（不是增量追加），所以 partial 回改不会造成重复消费（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:757-765`）。Filler 只剔除 um/uh/er 等保守集合，刻意不剔除 like/so/actually，避免误删稿件中的正常词（`OpenPrompter/Features/VoiceTracking/FillerWords.swift:6-38`）。

---

### 4. 速度控制/惯性滚动/追赶机制（文件:行号）

#### 4.1 两条独立滚动路径

- **定速自动滚动（play）**：速度 5–200 px/s，默认 **48 px/s**（`OpenPrompter/Features/Settings/ReadingSettingsView.swift:110-113`；`OpenPrompter/Persistence/Prefs.swift:260`）。`AutoScroller.advance` 用 `dt` 积分，`dt <= 0` 或 `>= 1.0` 时丢弃（处理时钟跳变/恢复）（`OpenPrompter/Features/Prompter/AutoScroller.swift:63-69`）。`apply` 夹在 `[0, maxOffset]`，触底置 `didReachEnd`（`OpenPrompter/Features/Prompter/AutoScroller.swift:73-81`）。
- **语音跟随（voice）**：play 与 voice 互斥；voice 激活时 play 按钮被拦截并闪红提示（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1602-1614, 1833-1855`）。

#### 4.2 语音跟随的速度控制器（AutoScroller.voiceTrackingTick）

模型是"P 控制器 + 速度低通 + 阅读动量"的混合（`OpenPrompter/Features/Prompter/AutoScroller.swift:90-150, 152-318`）：

1. **snap 区**：`feather <= 0.06`（READ 与 FEATHER 几乎重合）直接 `offset = target`，绕过所有平滑，实现近即时跟随（`OpenPrompter/Features/Prompter/AutoScroller.swift:163-184`）。
2. **目标速度估计（阅读语速）**：只在 target 真正变化（新 match 到达）时采样 `delta / elapsed`，用 `0.6/0.4` 低通平滑；这是把纯 P 变成近似 PI 的关键，否则宽 feather 会永久落后约 `targetRate/gain ≈ 125pt`（`OpenPrompter/Features/Prompter/AutoScroller.swift:186-219`）。
3. **feather → (gain, velocityAlpha)**：`normalized=(f-0.05)/0.45`；`gain = 0.9 - normalized*0.5`（0.9→0.4）；`velocityAlpha = 0.15 - normalized*0.13`（0.15→0.02）。紧间距=灵敏，宽间距=平滑（`OpenPrompter/Features/Prompter/AutoScroller.swift:221-246`）。
4. **动量衰减**：`targetVelocity *= 0.20^dt`（半衰期约 0.43s），防止句中换气被当成持续播放；连续朗读时每个 match 都会重新采样，所以不影响跟速（`OpenPrompter/Features/Prompter/AutoScroller.swift:248-259`）。
5. **双分量积分**：动量分量 `targetVelocity * momentumWeight` 直接加到 offset（frame-1 响应，不再经过低通）；位置修正分量 `voiceVelocity = voiceVelocity*(1-alpha) + (distance*gain)*alpha` 单独低通。两者相加后夹到 `±maxVelocity`（`OpenPrompter/Features/Prompter/AutoScroller.swift:261-286`）。
6. **追赶地板（catch-up floor）**：当已确认词落在 READ 线下方、且 lag 超过 `halfway = max(0, viewportHeight/2 - readY)` 后，地板从 0 线性升到 `0.6 * maxVelocity`（在再往下 1/4 视口处到顶）。它绕过低通、frame-1 响应，但只在前向且 `distance > minVelocity*dt` 时生效，防止越过目标振荡（`OpenPrompter/Features/Prompter/AutoScroller.swift:139-150, 288-297`；`OpenPrompter/Features/Prompter/TeleprompterView.swift:1925-1937`）。
7. **停止条件**：`|distance| < 0.5 && |voiceVelocity| < 2 && |momentumComponent| < 2` 时才把 offset 钉到 target 并清零速度，否则宽 feather 的滑行会被中途清零、下一 match 又要从 0 加速（`OpenPrompter/Features/Prompter/AutoScroller.swift:304-316`）。
8. **最大速度随字号缩放**：`maxVel = max(150, fontSize * chaseFactor)`，chaseFactor 用户可调 3–16×，默认 **6×**（约 4 行/秒）；这样"行/秒"的阅读节奏不随字号变化（`OpenPrompter/Features/Prompter/TeleprompterView.swift:79-84, 1916-1924`；`OpenPrompter/Features/Settings/ReadingSettingsView.swift:126-132`；`OpenPrompter/Persistence/Prefs.swift:356`）。控制器每帧 `dt = min(0.1, elapsed)`（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1909-1915`）。

#### 4.3 停顿时"先落位、再放手"

- 超过 **1.0 秒**没有新 match 时，并不立刻清空目标；先检查 `|min(target,maxOffset) - offset| < 4pt`（即滚动已收敛到"可到达的"最后确认词），才清空 `voiceTargetOffset` 并 `resetVoiceVelocity()`。这样暂停时最后说出的词一定先落到 READ 线，不会卡在半屏；同时释放后用户可以自由回滚重读（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1876-1903`）。

#### 4.4 手动滚动与惯性

- 整块提词区域用 `DragGesture(minimumDistance: 10)` 做虚拟滚动：`target = baseline - translation.height`，直接 `scroller.seek(...)`；播放中忽略拖拽（`OpenPrompter/Features/Prompter/TeleprompterView.swift:455-500`）。
- 拖拽第一帧若 voice 正在跟随，立即 `voiceTargetOffset = nil` + `resetVoiceVelocity()`，防止控制器和手指抢滚动（`OpenPrompter/Features/Prompter/TeleprompterView.swift:477-489`）。
- 松手用 iOS 的 `predictedEndTranslation` 做惯性：`duration = min(0.65, max(0.18, distance/1800))`，`easeOut` 动画到预测终点；边界由 `seek` 内部 clamp，形成"减速撞边"而不是过冲（`OpenPrompter/Features/Prompter/TeleprompterView.swift:501-530`）。
- 手指拖动期间，匹配驱动的位置更新被跳过（`manualScrollBaseline != nil` 时直接 return），避免 match 到达把滚动拽走（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1735-1745`）。

---

### 5. 许可证与商业使用限制

- **MIT License**，Copyright (c) 2026 Leland Dutcher（`open-prompter/LICENSE:1-21`；`open-prompter/README.md:11,154-156`）。
- 商业使用**允许**：可自由使用、复制、修改、合并、发布、分发、再许可、销售；唯一实质义务是保留版权声明与许可声明（`open-prompter/LICENSE:2-13`）。
- 无 copyleft、无网络/SaaS 限制、无用户数/收入限制；允许闭源分发和 App Store 上架。
- MIT 不授予商标/品牌权：不能使用 "open prompter" 名称、Logo 暗示背书（`LICENSE` 全文未包含商标授权）。
- 依赖：apple/swift-markdown、swift-collections（`open-prompter/project.yml:29-35`），均为 Apache-2.0 with Runtime Library Exception（Apple 开源项目）；字体 Lexend/Atkinson Hyperlegible 为 SIL OFL（`OpenPrompter/Resources/Fonts/*-OFL.txt`）。ASR 使用系统框架，不随包分发模型。
- 未发现额外 "Commons Clause"、非商业条款或 App Store 特殊限制。

---

### 6. 可借鉴设计清单（按价值排序）

1. **区分度词汇提取 + 识别器 biasing**（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:51-249`）：从整篇已知稿件提取专名/缩写/产品名/长尾术语，限制 100 条，喂 `contextualStrings`/hotwords。对"已知文稿"场景是零成本、直接提升专名命中率的手段；中文需替换打分信号。
2. **可见范围 ∩ cursor 窗口的双重约束 + 最小窗口扩张**（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:204-247`；`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:873-897`）：既防通用词远跳，又保证大字号/窄窗口下仍有足够候选；手动滚出可见范围时允许语音从新位置接管。
3. **位置先验 + 音码折叠 + 词级编辑距离 + 回读惩罚**（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:249-286`；`OpenPrompter/Features/VoiceTracking/PhoneticEncoder.swift:30-183`）：比纯字符 LCS 更能容忍 ASR 同音错字；`forwardBias` 让回读必须"更像"才接受，抑制抖动。
4. **READ/FEATHER 双线语义化**（`OpenPrompter/Features/Prompter/AutoScroller.swift:221-246`；`OpenPrompter/Features/VoiceTracking/VoiceTrackingOverlayLayer.swift:172-275`）：把"基准线位置"和"平滑程度"拆成两个可拖参数，并用泪滴形状可视化；比单一"阅读线 + 固定阻尼"更可调。
5. **追赶地板 + 动量/位置双分量**（`OpenPrompter/Features/Prompter/AutoScroller.swift:139-150, 261-297`）：纯 P 控制器在大 lag 时会渐近爬行；地板提供 frame-1 的最低追赶速度，动量分量解决宽阻尼下的稳态落后。
6. **"先落位再释放"的静默策略**（`OpenPrompter/Features/Prompter/TeleprompterView.swift:1876-1903`）：停顿 1 秒后不立即松手，等最后确认词滚到 READ 且误差 <4pt 再释放，兼顾"停顿即停"和"最后一句要对齐"。
7. **块级真实几何 + 半行基线修正**（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:305-322`；`OpenPrompter/Features/Prompter/TeleprompterView.swift:1769-1783`）：用渲染后的 block frame 替代字符比例线性估算，解决混排字号/标题下的系统性偏移。
8. **后端协议 + 无缝降级 + 自动重挂**（`OpenPrompter/Features/VoiceTracking/SpeechBackend.swift:44-83`；`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:375-397, 465-494`）：引擎可替换、失败可回退、自然结束自动重启；错误信息面向用户可操作。
9. **手动拖动优先 + 预测惯性**（`OpenPrompter/Features/Prompter/TeleprompterView.swift:473-530`）：拖拽时清空语音目标，松手用系统预测速度做 easeOut 惯性，交互手感接近原生滚动。
10. **阅读进度条**（`OpenPrompter/Features/Prompter/ReadingProgressBar.swift:15-44`）：1.5pt 左边缘条，成本极低但能显著改善"还有多少"的空间感。

---

## 二、efir

### 1. 跨平台语音识别架构

#### 1.1 平台与壳层

efir 的支持矩阵：macOS 14+、Windows 10/11 x64、Linux x64/ARM64、Android 8+、普通 HTTPS 浏览器；本地会话走 Wi-Fi，不需要互联网/WebRTC（`efir/README.md:7-13, 51-59`）。

| 平台 | 壳层 | 语音实现 | 证据 |
|---|---|---|---|
| macOS | SwiftUI + WKWebView，内嵌 FlyingFox HTTP/WS 服务器 | `SFSpeechRecognizer`，强制 on-device | `efir/README.md:74,87-90`；`mac/Sources/AppModel.swift:96-149`；`mac/Sources/NativeSpeech.swift:50-66` |
| Windows/Linux | Rust + Tauri 2 + WebView2/WebKitGTK，axum HTTP/WS | Vosk C API（`libvosk.dll/dylib/so`），cpal 采集 | `desktop/Cargo.toml`；`desktop/src/speech.rs:84-161` |
| Android | Kotlin Activity + WebView + NanoHTTPD/NanoWSD 前台服务 | 系统 `SpeechRecognizer` on-device，API 31+ | `efir/README.md:74`；`android/app/src/main/java/app/efir/android/NativeSpeech.kt:23-37` |
| 浏览器（静态托管） | 纯前端 ES modules + PeerJS/WebRTC | Web Speech API（`SpeechRecognition`） | `efir/README.md:11-14, 74`；`web/js/voice.js:10-12` |

本地服务器端口 8765 起，冲突时递增到 8865；macOS 通过 Bonjour `_efir._tcp` 发布（`mac/Sources/AppModel.swift:95-158`；`docs/platforms.md:81-87`）。服务器只负责静态文件与 WebSocket 转发，**不存储稿件、不解释播放命令**（`efir/README.md:79-80`；`docs/platforms.md:3-6`）。连接上限 32，消息上限 16 MiB，队列按帧数与字节数双限（`mac/Sources/LocalServer.swift:24-28, 99-105`；`docs/platforms.md:122-126`）。

#### 1.2 共享层抽象：`window.efirNative` capability contract

所有平台在加载 ES modules 之前注入同一个 `window.efirNative` 对象，版本 1，字段包括 `platform/deviceName/role/uiLanguage/publicOrigin/addresses/capabilities/postMessage`（`docs/platforms.md:8-28`）。Web 代码只按 **capability** 分支，不按 OS 名分支（`web/js/platform.js:33-47`；`docs/platforms.md:26-28`）。

JS → 壳层的语音动作：`voiceStart {lang, session}`、`voiceStop`、`voiceModel {lang}`；壳层事件：`onTranscript(text, isFinal, session)`、`onState('listening'|'hearing'|'denied'|'unsupported', message, session)`（`docs/platforms.md:30-60`）。`session` 是识别会话 UUID，页面用它丢弃上一会话的迟到回调（`docs/platforms.md:58-60`；`mac/Sources/NativeSpeech.swift:24-31, 93-107`）。

Android 通过 `WebMessageListener` + document-start script 注入同样的桥，且做精确 origin 校验（`android/app/src/main/java/app/efir/android/MainActivity.kt:421-487`；`docs/platforms.md:127-130`）。桌面端 Tauri 只允许本地 controller URL 与其窗口 label 调用原生动作（`docs/development.md:78-80`）。

#### 1.3 识别生命周期与容错

- **macOS**：`SFSpeechAudioBufferRecognitionRequest.requiresOnDeviceRecognition = true`、`taskHint = .dictation`（`mac/Sources/NativeSpeech.swift:63-66`）；每个识别任务最多活 **50 秒**，到时主动重启，避免长会话退化（`mac/Sources/NativeSpeech.swift:115-126`）；`isFinal`/error 后 0.15s/1s 重启，连续 3 次失败才报 unsupported（`mac/Sources/NativeSpeech.swift:109-149`）；每次重启用新的 `recognitionGeneration` UUID，旧回调直接丢弃（`mac/Sources/NativeSpeech.swift:91-92, 132-149`）。
- **Android**：API 31+ 且 `SpeechRecognizer.isOnDeviceRecognitionAvailable` 才支持（`android/app/src/main/java/app/efir/android/NativeSpeech.kt:23-25, 42-51`）；`EXTRA_PREFER_OFFLINE=true`、`EXTRA_PARTIAL_RESULTS=true`（`android/app/src/main/java/app/efir/android/NativeSpeech.kt:27-37`）；API 33+ 用 `checkRecognitionSupport` 确认目标语言已安装，API 34+ 可 `triggerModelDownload`（`android/app/src/main/java/app/efir/android/NativeSpeech.kt:122-161, 199-281`）；`ERROR_NO_MATCH/SPEECH_TIMEOUT` 自动 300ms 重启，`RECOGNIZER_BUSY` 800ms 重启（`android/app/src/main/java/app/efir/android/NativeSpeech.kt:94-119`）。
- **桌面 Vosk**：运行时库懒加载（`desktop/src/speech.rs:103-160`）；`Speech` 用单独线程串行处理识别请求，快速切换语言时丢弃被覆盖的旧请求（`desktop/src/speech.rs:37-75`）；音频 16 个缓冲 × 2048 样本的池化队列，partial 结果最多每 **100ms** 取一次（`desktop/src/speech.rs:162-195, 283-310`）。
- **浏览器 Web Speech**：`continuous=true`、`interimResults=true`、`maxAlternatives=1`；`onend` 后 120ms 自动重启，`start()` 抛异常则 500ms 重试（`web/js/voice.js:104-141`）；只把最后一条 result 与上一条拼接后送入匹配（`web/js/voice.js:113-121`）。

---

### 2. 共享文稿匹配逻辑（跨平台一致的核心算法在哪）

**位置：`web/js/voice.js` 的 `VoiceTracker._hear`（`web/js/voice.js:143-190`），配套归一化在 `web/js/words.js:3-11`。**

所有平台都加载同一份 `web/`（`efir/README.md:87`；`docs/platforms.md:3-6`），Android/桌面/macOS 只是 WebView 壳，因此这个文件就是跨平台唯一匹配实现。控制器和提词端都 `import { VoiceTracker }`：控制器用于"用电脑麦克风识别"模式（`web/js/controller.js:16, 659-668`），提词端用于"用手机麦克风识别"模式（`web/js/prompter.js:16, 301-315`）。

#### 2.1 归一化与分词

- `wordChunks(text)`：按空白或**单个汉字**切分；汉字无需空格，每个汉字是一个 token；印地语元音符号留在词内（`web/js/words.js:1-5`；`docs/platforms.md:144-146`）。
- `normWord(text)`：NFKC → 小写 → 俄语 `ё→е` → 去掉阿拉伯语变音符号（U+064B–U+0652、U+0670）→ 只保留 Unicode 字母/组合符号/数字；无字母数字则返回空串（`web/js/words.js:7-11`）。这保证 Chromium/WebKit/不同 ICU 版本下 token 索引一致（`web/js/words.js:1-2`）。

#### 2.2 `_hear` 算法：尾部锚定 + 反向局部对齐

输入是识别器的**累积文本**。算法先取"尾部最后 6 个可匹配词"：

- 从文本末尾按 256 字符窗口扩张，直到取满 6 个词或到达开头；窗口起点若落在 UTF-16 代理对中间则回退 1 字符（`web/js/voice.js:143-154`）。
- 如果这 6 个词与上次完全相同，直接返回，避免重复计算（`web/js/voice.js:156-159`）。

搜索过程（`web/js/voice.js:161-190`）：

1. 当前 cursor 为 `cur`；搜索 `j ∈ [cur-50, cur+70]`，把 `j` 当作"最后一个识别词"在稿件中的锚点（`web/js/voice.js:164-167`）。
2. `sim(tail[K-1], W[j]) < 0.3` 的锚点直接跳过（`web/js/voice.js:168-169`）。
3. 从 `j-1` 开始反向匹配 `tail[K-2..0]`：
   - 直接匹配得分 `a`，`score += a`；
   - 若直接匹配失败，尝试跳过稿件中的一个词（识别漏词），匹配 `W[si-1]`，得分 `b * 0.75`；
   - 仍失败则视为识别多出一个词/filler，`score -= 0.25`（`web/js/voice.js:170-177`）。
4. 位置惩罚：向前 `d*0.012`（每词仅 0.012，鼓励前进）；向后 `0.4 + (-d)*0.03`（回读代价高得多）（`web/js/voice.js:178-180`）。
5. 取最终分最高的候选；接受阈值是**方向相关**的（`web/js/voice.js:183-187`）：
   - 向后（`d < 0`）：需要 `bestScore >= 2.2`；
   - 向前且多词：`>= 1.3`；
   - 只有一个词时：默认 `>= 99`（几乎不接受），除非它距离 cursor ≤3 且长度 ≥5，此时阈值 0.9。
6. 接受后 `cur = best`，回调 `onIndex(best)`（`web/js/voice.js:188-189`）。

#### 2.3 相似度函数

`sim(a,b)`（`web/js/voice.js:45-56`）：

- 基础权重 `w`：单个汉字 token 取 1；其他取 `min(1, 0.35 + min(len_a,len_b)*0.16)`——短词权重低，减少 "的/了/是" 之类高频短词的误导（`web/js/voice.js:47`）。注意这条正则只匹配**单个**汉字，2 字词仍按长度公式降权。
- 完全相同：返回 `w`。
- 长度 <3：返回 0（不做模糊）。
- 俄语词干：共同前缀 ≥4 且 ≥ `m-2`，返回 `0.8w`（`web/js/voice.js:51-53`）。
- 编辑距离 ≤1：返回 `0.8w`（`web/js/voice.js:54`）。
- 其余 0。`lev1` 是 O(n) 的单编辑距离判定（`web/js/voice.js:31-43`）。

#### 2.4 复杂度与行为特征

- 复杂度约 `O(120 * 6)` 次 `sim`，每次常数级（最多一次 lev1），单次 partial 更新开销很小，适合主线程/低端手机。
- 天然容忍：识别漏词（0.75 折扣跳过）、识别多词/filler（-0.25）、同音/近音（lev1 0.8w）、俄语词尾变化（词干 0.8w）。
- 回读需要 2.2 分，正常前进只需 1.3 分，因此"重读一句"会回退，而"少量口误"不会把位置拉回（`web/js/voice.js:186`）。仓库的浏览器测试明确验证了"前进后重读同一句会回到前面的词"（`tests/browser.mjs:190-194`），并覆盖中/印地/阿拉伯三种文字（`tests/browser.mjs:327-350`）。
- 控制器与提词端共享同一匹配器；`voiceIdx` 通过 `cmd {c:'voiceIdx'}` 在设备间同步（`web/js/controller.js:659-668`；`web/js/prompter.js:289-294`）。主从各自可以选"谁听"（`voiceDevice`）。

**与 open-prompter 的差异**：efir 不做整段词级 Levenshtein，也不使用音素编码；它用"最后一个词锚定 + 反向逐词 sim + 跳词折扣"，更轻、更偏向"局部增量"；open-prompter 用固定 6 词窗口对每个候选做完整词级编辑距离，更重但评分更平滑。两者都用"位置惩罚/局部性"防止远跳。

---

### 3. 阅读基准线与滚动引擎（文件:行号）

#### 3.1 基准线

- 稿件解析时把每个可匹配词包成 `<span class="w" data-i="N">`，同时生成 `words[]` 与 `sections[]`；`[方括号]` 为 note，`**粗体**` 为强调，`#` 行为 section（`web/js/stage.js:13-60`）。
- `Stage.measure()` 一次性测量每个词 span 的 `offsetTop + offsetHeight/2`，存 `Float32Array tops`；同时用相邻 tops 差 >1px 识别换行起点 `lines[]`，并对几何做 FNV 哈希 `geometry`（`web/js/stage.js:240-260`）。这就是"每个词的精确像素基线"。
- 阅读线位置 `markerY = markerPos% * viewportHeight`，默认 **40%**（`web/js/stage.js:264`；`web/js/store.js:28`）。`markerPos` 可 5–95% 调节，且可按显示器单独覆盖（`web/js/display-profile.js:2-19`）。
- 视觉：`.marker` 绝对定位在 `--my`；默认 `band` 是覆盖一整行高度的半透明色带 + 上下细边；`line` 是实线；`arrows` 是左右三角箭头（`web/css/app.css:286-302`；`web/js/store.js:29`）。上方还有渐隐遮罩 `.fade-top`，高度到阅读线附近（`web/css/app.css:282-284`）。
- 词高亮：`stage.setRead(idx)` 给 `0..idx` 加 `.read`、给 `idx` 加 `.now`；voice 模式下 `.read` 透明度 0.32（`dimRead=true` 默认），`.now` 用强调色（`web/js/stage.js:321-330`；`web/css/app.css:276-279`；`web/js/store.js:37`）。关闭 `dimRead` 则已读词不变暗（`.no-dim`）。

#### 3.2 目标位置与插值

- `posForWord(i) = clamp(tops[i] - markerY)`：把第 i 个词的视觉中心放到阅读线上（`web/js/stage.js:272-277`）。
- `wordAt(pos)`：在 tops 上二分，找第一个 `top >= pos + markerY - 4` 的词（`web/js/stage.js:307-317`）。
- `Engine.step(dt)`（`web/js/stage.js:417-436`）：
  - voice 模式：每帧 `target = stage.posForWord(engine.voiceIdx)`（`web/js/stage.js:423-424`）；
  - 普通播放：`pos += pxPerSec(speed) * dt`，到 `max` 停（`web/js/stage.js:425-428`）；
  - 平滑：`k = 1 - exp(-dt * (voice ? 5 : 9))`，`pos += (target-pos)*k`；误差 <0.5px 时直接吸附并清空 target（`web/js/stage.js:430-434`）。
- 普通速度换算：`pxPerSec = speed * fontSize * lineHeight * 0.12`，speed 1 ≈ 0.12 行/秒，与字号无关（`web/js/stage.js:266-270`）。速度范围 0.1–20，步进 0.1；UI 每次 ±0.2（`web/js/session.js:65-67`；`web/js/prompter.js:399-400`）。
- 渲染只在 `offset` 变化时写 `translate3d(0,-offset,0)`；`FrameLoop` 只在 `engine.moving` 时继续 rAF，静止时完全停帧（`web/js/stage.js:332-339`；`web/js/frames.js:24-35`）。

#### 3.3 手动交互与重锚

- 提词端：pointerdown 记录起点，移动超过 8px 才算拖拽；拖拽直接 `requestSeek(pos - dy, false)`；未移动的点击 = 播放/暂停；滚轮直接 seek（`web/js/prompter.js:405-432`）。
- 触摸锁：播放/语音时默认锁触摸；点锁图标或**长按 0.7 秒**临时解锁滚动（`web/js/prompter.js:408-449`）。
- seek 时若处于 voice 模式，同时 `engine.voiceIdx = stage.wordAt(pos)` 并把匹配器 `tracker.setPosition(i)` 对齐到新位置，语音从新位置继续（`web/js/prompter.js:259-267`）。
- 布局变化（字号/边距/旋转）时 `relayout` 先记住"当前阅读线对应的词 i + 词内偏移 + 原行高"，应用新布局后按新行高换算回像素位置，避免阅读位置跳走（`web/js/stage.js:62-78`）。
- 跨屏同步用 `captureSession`：保存 `word`、`offset`（相对词的行内偏移）、相邻行锚点 `anchor {a,b,f}`、视口、layout、geometry；同布局同 geometry 直接复用像素，否则用 `a/b/f` 在目标屏插值（`web/js/session.js:3-16, 36-50`）。`restoreSession` 同时恢复 `mode/voiceIdx/playing/speed`（`web/js/session.js:52-63`）。

#### 3.4 语音与控制器的状态同步

- 提词端状态最多 **30Hz** 发送：`now - lastSent < 33ms` 时合并到下一帧；并用一个包含 pos/playing/speed/mode/voiceIdx/voiceState/geometry/layout 的签名去重，无变化不发（`web/js/prompter.js:471-488`）。
- 控制器预览按 `d*0.35` 向目标插值，并按 RTT/2 给普通播放做前向补偿（`web/js/controller.js:553-562`）。
- 语音模式下控制器只镜像 `voiceIdx` 与状态；若 `voiceDevice==='prompter'`，控制器不自己跑识别（`web/js/controller.js:543-551`）。

---

### 4. 性能测试（测什么、结论）

#### 4.1 测什么

`tests/performance.mjs` 用真实 Chromium 页面，1 个控制器 + 默认 3 个隔离 reader（视口 844×390、1600×900、500×900），长稿件（约 700 句重复 + 首尾标题），每轮采样 **8 秒**（`tests/performance.mjs:6-9, 44-57, 64-66`）。

注入的测量点（`tests/performance.mjs:15-40`）：

- `requestAnimationFrame` 计数；
- `localStorage.setItem` 次数与写入字节数；
- WebSocket `send` 次数/字节数，并区分 `state`、`followState` 包；
- `MutationObserver` 统计 `.stage` DOM mutation 与屏幕标签/metadata mutation；
- CDP `Performance.getMetrics`：`TaskDuration`（主线程 CPU%）、`ScriptDuration`、`LayoutCount`、`RecalcStyleCount`；
- `JSHeapUsedSize`、DOM 节点数、`video.getVideoPlaybackQuality().totalVideoFrames`。

采样场景（`tests/performance.mjs:95-103`）：

1. `paused-http-video`：暂停；
2. `scrolling-http-video`：普通滚动；
3. `voice-settled-http-video`：语音模式、位置已稳定。

断言（`tests/performance.mjs:146-156`）：

- 单 reader 时 `followStates == 0`（不重复发 follower 快照）；
- 暂停时 `followStates == 0`；
- metadata mutation ≤ 8（屏幕标签不无谓重写）；
- 屏幕保护视频仍在播放且有解码帧，但解码帧数 ≤ `2fps * duration + 3`；
- 位置写入 `writeBytes < 1024`（不因每帧位置重写整篇稿件）；
- 非滚动场景 `raf <= 8`（静止时无持续动画）；
- 原生窗口隐藏 600ms 内 Gamepad/预览帧为 0（`tests/performance.mjs:104-120`）；
- reduced-motion 首页 demo ≤2 帧、离屏 demo ≤2 帧，回到视口恢复（`tests/performance.mjs:125-144`）。

#### 4.2 结论（仓库记录的数据）

`docs/performance-audit.md:20-38` 的 8 秒样本对比：

| 指标 | 基线 | 优化后 |
|---|---:|---:|
| 未变化副屏标签 mutation（滚动） | 1476 | 0 |
| 未变化副屏标签 mutation（暂停 / 语音稳定） | 24 / 24 | 0 / 0 |
| 控制器主线程 CPU（滚动） | 9.23% | 7.86–8.50%（三次样本） |
| 控制器 + 3 readers 发送字节（滚动） | 499,523 | 449,037（最终样本） |
| 主 reader 动画回调（暂停 / 语音稳定） | 0 / 0 | 0 / 0 |
| 隐藏的原生控制器 + Gamepad（600ms） | 36 回调 | 0 |
| reduced-motion 首页 demo（600ms） | 36 回调 | 0 |
| 离屏首页 demo（600ms） | 持续循环 | 0 |

`docs/verification.md:99-113` 的另一组 8 秒样本：

| Reader 状态 | 动画帧 | localStorage 写 | 主线程 CPU |
|---|---:|---:|---:|
| 暂停 | 0 | 0 | 0.072% |
| 滚动 | 481 | 1 次 / 54 字节 | 1.325% |
| 语音位置稳定 | 0 | 0 | 0.085% |

原生侧：Rust relay 在"故意超大慢下载"压力用例中峰值 RSS 从 393.3 MiB 降到 12.5 MiB（`docs/performance-audit.md:37`）。审计同时明确：这些是浏览器主线程/字节数测量，**不是电池测量**；CPU 数字有噪声，不能当作所有设备的保证（`docs/performance-audit.md:35, 49-53`；`docs/verification.md:112-113`）。

#### 4.3 对本项目最有价值的性能做法

1. **静止即停帧**：`FrameLoop` 只在 `engine.moving` 时继续 rAF（`web/js/frames.js:24-35`）。
2. **只在 offset 变化时写 transform**，避免每帧重排（`web/js/stage.js:332-339`）。
3. **状态包 30Hz + 签名去重**，无变化不发（`web/js/prompter.js:471-488`）。
4. **几何缓存 + layoutSignature 失效**：只有字号/字体/行高/边距/阅读线等布局键变化才重新测量；颜色、镜像等外观变化不触发重排（`web/js/display-profile.js:26-31`；`web/js/stage.js:146-158`）。
5. **位置持久化与稿件分离**：每帧只写很小的 position 记录，不重写整篇稿件（`docs/performance-audit.md:12`；`tests/performance.mjs:154`）。

---

### 5. 模型与配置

#### 5.1 各平台模型

| 平台 | 模型/资产 | 配置方式 | 证据 |
|---|---|---|---|
| macOS | 系统 `SFSpeechRecognizer` 的 on-device 模型（系统"键盘→听写"语言包） | 选择 `voiceLang`（如 `ru-RU`）；若系统无该语言 on-device 支持则报 unsupported 并提示下载 | `mac/Sources/NativeSpeech.swift:50-66` |
| Windows/Linux | Vosk 模型目录（用户下载解压），运行时 `libvosk` 随包 | 文件选择器选目录；校验 `am/final.mdl` 与 `conf/model.conf` 存在；按语言存入 `models: HashMap<lang, PathBuf>` | `desktop/src/main.rs:223-249`；`desktop/src/speech.rs:103-160` |
| Android | 系统 on-device 识别服务 + 语言包 | API 31+；API 33+ `checkRecognitionSupport` 检查已安装语言；API 34+ `triggerModelDownload` 触发下载 | `android/app/src/main/java/app/efir/android/NativeSpeech.kt:23-37, 122-161, 199-281` |
| 浏览器 | Web Speech API（浏览器/系统提供） | `voiceLang`；本地 HTTP 下手机麦克风不可用，提示改用控制端麦克风 | `web/js/voice.js:10-12, 77-89`；`docs/usage.md:85-100` |

- 模型**不随包分发**（`efir/README.md:30, 79-81`；`docs/development.md:59-74`）；Vosk 运行时按目标平台单独 fetch 并校验 SHA-256（`docs/development.md:59-63`）。
- 默认语音语言 `ru-RU`（`web/js/store.js:39`）；默认听音设备在本地模式下强制为 `controller`（即运行桌面应用的电脑麦克风），静态网页模式默认 `prompter`（`web/js/store.js:40, 88, 253`）。
- 桌面 Vosk 的识别器采样率直接取当前输入设备配置（`desktop/src/speech.rs:214-217`），音频以 16 个 2048 样本缓冲池传递，partial 最多 100ms 一次（`desktop/src/speech.rs:162-195, 283-310`）。
- 可配置的阅读/显示参数包括：字号 16–240、行高 1–2.4、字距 -0.04–0.2em、左右/上下边距、阅读线 5–95%、镜像 H/V、主题、阅读线样式 band/line/arrows、阅读线颜色、是否暗化已读词（`web/js/store.js:7-40`；`web/js/display-profile.js:2-19`）。

---

### 6. 许可证与商业使用限制

- **MIT License**，Copyright (c) 2026 FedyaLight（`efir/LICENSE:1-21`；`efir/README.md:121-124`）。
- 商业使用**允许**，义务同样是保留版权与许可声明（`efir/LICENSE:2-13`）。无 copyleft、无 SaaS 限制、无 App Store 限制。
- 第三方组件需单独遵守其许可证（`efir/README.md:116-119`）：
  - Vosk API 0.3.45、Kaldi、OpenFST：**Apache-2.0**（`desktop/licenses/THIRD-PARTY.txt:1-6`）；
  - FlyingFox 0.27.1：**MIT**（`mac/Vendor/README.md:1-7`）；
  - NanoHTTPD/NanoWSD：**BSD**（`android/app/src/main/assets/licenses/THIRD-PARTY.txt:6-8`）；
  - AndroidX、Kotlin、ZXing：**Apache-2.0**（`android/app/src/main/assets/licenses/THIRD-PARTY.txt:1-5`）；
  - Web vendor：PeerJS、qrcode-generator、mammoth、Google Fonts 等，各自许可证与 SHA-256 记录在 `web/vendor/SOURCES.json` / `web/vendor/licenses/`（`efir/README.md:116-119`）。
  - Vosk 语言模型由用户自行安装，模型本身有各自许可证（`desktop/licenses/THIRD-PARTY.txt:13-14`）。
- 结论：efir 的**原始代码**可闭源商用/二次分发；若随包分发 Vosk 运行时，需要保留 Apache-2.0 NOTICE，并注意 Kaldi/OpenFST 的 Apache-2.0 义务；若使用其品牌/图标/名称，MIT 不授予商标权。

---

### 7. 可借鉴设计清单（按价值排序）

1. **共享 JS 匹配器（尾部锚定 + 反向局部对齐 + 跳词折扣）**（`web/js/voice.js:143-190`）：实现短、复杂度低、天然容忍漏词/多词/近音，而且控制器与提词端完全同一份代码。对本项目"Web + wasm"是最直接的参考实现。
2. **逐词 DOM 几何（tops 数组）+ 二分 `wordAt` + `posForWord`**（`web/js/stage.js:240-260, 272-277, 307-317`）：比字符比例线性估算精确得多，天然处理换行、字号、边距、镜像；测量一次缓存，布局变化才失效。
3. **显式阅读线 + 当前词高亮/已读词暗化**（`web/js/stage.js:321-330`；`web/css/app.css:276-302`）：用户能同时看到"基准线在哪"和"机器认为我读到哪"，调试和信任成本都低。
4. **方向相关阈值（前进 1.3 / 回读 2.2）**（`web/js/voice.js:183-187`）：一条参数就实现了"允许重读、拒绝抖动"，比全局阈值更贴合朗读行为。
5. **静止停帧 + transform-only 渲染 + 30Hz 状态去重**（`web/js/frames.js:24-35`；`web/js/stage.js:332-339`；`web/js/prompter.js:471-488`）：Web 提词器性能的三条硬纪律，直接可搬。
6. **布局变化按"词 + 行内偏移"重锚**（`web/js/stage.js:62-78`；`web/js/session.js:3-16, 36-50`）：字号/旋转/多屏不同换行时保持阅读位置，适合本项目 iPad/手机/桌面多端。
7. **capability bridge + 单 transcript sink + session UUID**（`docs/platforms.md:8-60`；`web/js/voice.js:14-29`）：新增/替换 ASR 引擎时，UI 与匹配层不改；迟到回调用 session 丢弃。
8. **识别会话自动重启策略**（mac 50s / web onend 120ms / Android 300–800ms）：长会话稳定性的低成本兜底（`mac/Sources/NativeSpeech.swift:115-149`；`web/js/voice.js:131-140`；`android/app/src/main/java/app/efir/android/NativeSpeech.kt:94-119`）。
9. **模型配置 UX**：Vosk 选目录并校验 `am/final.mdl` + `conf/model.conf`；Android 检查/下载语言包并给出可操作错误（`desktop/src/main.rs:223-249`；`android/app/src/main/java/app/efir/android/NativeSpeech.kt:122-161, 199-281`）。
10. **触摸锁 + 长按解锁 + 点击播放/暂停**（`web/js/prompter.js:405-449`）：提词器现场误触是高频问题，交互成本低、收益直接。

---

## 三、可迁移到"Web 提词器 + sherpa-onnx wasm + 已知文稿实时定位"的设计总结

结合本项目现状（Vue 提词端、sherpa-onnx streaming zipformer small bilingual int8、`useVoiceFollow` + `scriptMatcher.js`、固定 120 token 窗口、字符级 LCS、`scrollOffset += (target-offset)*0.15`）与两个参考项目，给出可直接落地的设计结论。现状依据见同目录 `current-diagnosis.md` / `design.md`。

### 3.1 匹配层：从"固定窗口字符 LCS"升级为"尾部锚定 + 局部对齐 + 拼音等价"

**建议保留**：`token.clean` 归一化、只前进的单调性、手动拖拽重锚、partial 节流。这些与参考项目一致，且已被本项目验收。

**建议替换/新增**：

1. **尾部锚定而非全窗口扫描**（来自 efir `web/js/voice.js:161-190`）
   - 取累积 partial 的最后 6–8 个可匹配 token（中文按字，英文按词），先与上次 tail 比较，相同则跳过。
   - 以最后一个识别 token 在稿件中的候选位置 `j` 为锚点，反向匹配前面的 5–7 个 token；允许"稿件跳一个词"（0.75 折扣）和"识别多一个词/filler"（-0.25）。
   - 搜索范围 `j ∈ [baseline - 50, baseline + 70]`，比固定 120 token 更聚焦；失配时再扩大。
   - 这样每次只做约 120×6 次轻量相似度，不需要对 120 token 做全局 LCS，低端 iPad 也更稳。

2. **中文拼音等价类**（针对本项目最大短板：同音错字）
   - 参考 open-prompter 的 `PhoneticEncoder` 思路（`OpenPrompter/Features/VoiceTracking/PhoneticEncoder.swift:30-183`），但中文应改为 **拼音（带声调/不带声调）等价类**，而不是英文 Metaphone。
   - 建议评分：完全相同 1.0；同拼音同声调 0.9；同拼音异声调 0.75；同声母韵母但声调不同 0.7；编辑距离 1 的汉字 0.4；其他 0。短词/单字权重降低，避免"的/了/是"主导。
   - 对中英混排：英文 token 继续用 efir 的 `lev1`（`web/js/voice.js:31-56`）或 open-prompter 的词级 Levenshtein（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:319-333`）。
   - 拼音表可以内置在 `scriptMatcher.js` 或独立 `pinyin.js`，按 token 惰性计算并缓存；不要在匹配热路径里查在线词典。

3. **方向相关阈值 + 置信度组合**
   - 前向接受阈值低、回读阈值高（efir 1.3 vs 2.2，`web/js/voice.js:186`；open-prompter `forwardBias=0.35`，`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:65`）。
   - 本项目已有"0.6 立即推进 / 0.45–0.6 连续两次"的双档机制（`.trellis/tasks/12-10-voice-follow/research/current-diagnosis.md:39-41`），建议保留并扩展为：
     `confidence = w1*matchScore + w2*marginOverSecondBest + w3*consistencyHistory + w4*audioGate`；
     低于阈值时**冻结推进**而不是接受弱匹配，避免"错字密集段被拖走"。
   - 增加"最佳候选与次佳候选的分差"作为防误跳项：分差小说明稿件中有重复短语，宁可不推进。

4. **动态窗口（替代固定 120）**
   - 正常：前向 50、后向 10（open-prompter `OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:49-51`）。
   - 连续 N 秒无匹配：扩到前向 150、后向 50（open-prompter `widenedLookAhead/Back=150/50`，`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:77-78`），并取消 locality 惩罚（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:249`）。
   - 扩窗后仍要求"连续多帧候选一致"才接受，防止一个通用词把位置传到远处；参考 open-prompter 的可见范围交集约束（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:214-237`）。
   - 窗口大小可再按最近语速（tokens/s）微调：语速快时前向略大，语速慢/停顿长时收缩。

5. **可见范围约束（Web 版可直接实现）**
   - 用逐词 `offsetTop` 二分得到当前视口对应的 token 区间，上下各留 2 个 token margin；匹配时与 cursor 窗口取交集；若 cursor 在视口外（用户手动拖走），只用可见区间，让语音从新位置接管（open-prompter `OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:794-898`，`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:214-237`）。
   - 大字号/窄视口下可见 token 可能 <12，以 cursor 为中心扩到至少 12 个（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:873-897`）。

6. **脱稿/失配重锚**
   - efir 的做法本质上是"每次 partial 都重新在 cur±窗口找最佳锚点"，没有单独的脱稿状态；open-prompter 用 5 秒超时扩窗 + 150 token 上限（`OpenPrompter/Features/VoiceTracking/ScriptAligner.swift:70-78`）。
   - 建议本项目增加显式状态：连续 `T_low` 秒低分 → 标记 `searching`，扩窗全文但限制在前向 150/后向 50；只有连续 2–3 帧同一候选且分数过阈值才重锚；否则保持冻结并提示"未匹配到稿件"。这比"无限扩窗"安全。

### 3.2 词汇增强：把"已知稿件"变成 sherpa-onnx 的偏置

- **可迁移机制**：open-prompter 从整篇稿件提取 100 条最具区分度的词/短语，作为 `contextualStrings` 喂给识别器（`OpenPrompter/Features/VoiceTracking/ScriptBiasVocabulary.swift:51-141`）；这证明"已知文稿 → 识别偏置"在产品上是有效的。
- **中文适配**：不能直接复用英文的大小写/长度打分。建议：
  - 用稿件分词后的 **IDF/互信息** 或"稿件内频率 × 词长 × 非通用词性"打分；
  - 显式收录人名、地名、产品名、型号、英文缩写、数字串（`Q3`、`iPhone17`、`GPT-5`）；
  - 维护一个可选的"术语表/别名表"（用户可编辑），优先级最高；
  - 上限控制在 100–200 条，避免 hotword 预算被通用词占满。
- **接入 sherpa-onnx 的前提**：hotword/contextual biasing 是否可用取决于模型与解码器（transducer 的 hotwords、或者带 context graph 的模型）。需要先确认当前 `streaming-zipformer-small-bilingual-zh-en` + wasm 构建是否支持 `hotwordsFile`/`hotwordsScore`；若不支持，退化为：
  1. 用同一词表做 **识别后校正**（同音/近音替换候选）；
  2. 在匹配层给这些词更高的相似度权重/更低阈值；
  3. 换用支持 hotwords 的模型档位（如更大的 bilingual 或带 hotword 的 transducer）。
- **不要**照搬 open-prompter 的"运行中按 cursor 重新 biasing"：其作者明确因节奏/延迟风险未启用（`OpenPrompter/Features/VoiceTracking/SpeechAnalyzerBackend.swift:158-161`），本项目在 wasm 单线程下更不应每句重设。

### 3.3 阅读基准线与滚动：从"固定 0.15 插值"升级为"速度控制 + 追赶地板 + 落位释放"

1. **逐词几何，而不是字符比例**
   - 渲染时为每个 token 包 `<span data-i>`，布局后测量 `offsetTop + offsetHeight/2` 缓存为 `tops[]`；`wordAt(pos)` 二分；`posForToken(i)=tops[i]-readLineY`（efir `web/js/stage.js:240-260, 272-277, 307-317`）。
   - 这比本项目当前"按字符比例估行"更精确，且与 Vue 的 `v-for` 渲染兼容：在 `nextTick` + `ResizeObserver` 后测一次，`layoutVersion` 变化才重测。
   - 当前 `tokenOffsetTop(i)` 设计（`.trellis/tasks/12-10-voice-follow/design.md:98`）方向正确，建议直接采用 efir 的 `tops` 数组 + 二分，而不是每次 `offsetTop` 读取。

2. **阅读线放在顶部 1/3 左右，并显式可视化**
   - 本项目设计是 `contentPaddingTop - clientH*0.33`（`.trellis/tasks/12-10-voice-follow/design.md:99`），与 open-prompter 的 READ=0.05、efir 的 markerPos=40% 都属于"上方基准线"家族；0.33 是合理的中间值。
   - 建议增加一条可拖拽的阅读线 + 可选"平滑带"（open-prompter READ/FEATHER 的简化版）：线位置决定目标，带宽度决定阻尼。对 Web 实现，可以用一个绝对定位的横线 + 半透明渐变带，不参与布局。

3. **速度控制器（替代固定 0.15）**
   - 用 rAF 时间戳算 `dt`，夹到 `[0, 0.1]`（efir `web/js/frames.js:28`；open-prompter `OpenPrompter/Features/Prompter/TeleprompterView.swift:1909-1915`）。
   - 基础 P 控制：`desiredVel = distance * gain`；对 `desiredVel` 做低通：`vel = vel*(1-alpha) + desiredVel*alpha`；`offset += vel*dt`。
   - 增益随"平滑带宽度"映射：紧带 → gain 大/alpha 大（快速跟手）；宽带 → gain 小/alpha 小（平滑滑行）。可直接参考 open-prompter 的 `gain=0.9→0.4`、`alpha=0.15→0.02`（`OpenPrompter/Features/Prompter/AutoScroller.swift:221-246`）。
   - **追赶地板**：当 `lag = target - offset` 超过"阅读线到屏幕中点"的距离后，叠加一个从 0 线性升到 `0.6*maxVel` 的最低速度（open-prompter `OpenPrompter/Features/Prompter/AutoScroller.swift:139-150`）。这是解决"大 lag 时 P 控制器渐近爬行"的关键。
   - **最大速度**：`maxVel = max(150, fontSize * factor)`，factor 默认 6、可调 3–16（open-prompter `OpenPrompter/Features/Prompter/TeleprompterView.swift:1924`；`OpenPrompter/Features/Settings/ReadingSettingsView.swift:130`）。本项目的字号单位是 px，可直接对应。
   - **动量**：可选。用最近两次 target 变化估算阅读速度 `targetVelocity`，低通后按 0.2/s 衰减，直接叠加到 offset；连续朗读时保持跟速，停顿后自然衰减（open-prompter `OpenPrompter/Features/Prompter/AutoScroller.swift:186-219, 248-286`）。如果首版不想复杂，可先只做 P + 地板 + 低通，动量作为第二阶段。

4. **静默释放与手动优先**
   - 连续 1.0 秒无新匹配：不要立刻清 target；先判断 `|min(target,maxOffset)-offset| < 4px`，落位后再清 target 并重置速度（open-prompter `OpenPrompter/Features/Prompter/TeleprompterView.swift:1876-1903`）。这样"停顿即停"和"最后一句对齐阅读线"同时成立。
   - 手动拖拽/滚轮开始：立即清空 voice target + 重置速度；拖拽结束把 matcher baseline 对齐到当前阅读线对应的 token（本项目已有 `onManualPosition`，`.trellis/tasks/12-10-voice-follow/research/current-diagnosis.md:45`；efir `web/js/prompter.js:259-267`）。
   - 拖拽惯性：Web 可以用 pointer 事件的最近速度做 `easeOut`，或用 `scroll-behavior`；open-prompter 用 `predictedEndTranslation` + 0.18–0.65s easeOut（`OpenPrompter/Features/Prompter/TeleprompterView.swift:501-530`），可作为交互参考。

5. **预测/确认分离 + 语速外推**
   - 本项目诊断已指出需要"预测位置立即驱动视觉、确认位置作为匹配基准"（`.trellis/tasks/12-10-voice-follow/research/current-diagnosis.md:52`）。
   - 建议：`confirmedIdx` 来自匹配器；`predictedIdx = confirmedIdx + readingRate * 0.3~0.5s`（readingRate 用最近 tokens/s 估计）；视觉目标用 `predictedIdx`，匹配基线仍用 `confirmedIdx`。
   - 外推必须有上限（例如不超过 confirmed + 8 个 token），否则停顿/回读时会过冲。
   - efir 的控制器预览用 `pxPerSec(speed) * RTT/2` 做前向补偿（`web/js/controller.js:555`），是网络延迟补偿的简化版；本地 wasm 的延迟主要来自 ASR，外推窗口应比 RTT 更大。

### 3.4 ASR 生命周期与工程化

1. **引擎抽象**：保留本项目 `local/webspeech` 双引擎共享匹配管线的做法（`.trellis/tasks/12-10-voice-follow/research/current-diagnosis.md:58`），把 sherpa worker 封装成 `start/stop/onPartial/onError`，匹配层只吃 `string`。
2. **会话 generation/session id**：每次 start/restart 生成新 id，worker 回传携带 id，主线程丢弃旧 id 的迟到 partial（efir `docs/platforms.md:58-60`；`mac/Sources/NativeSpeech.swift:24-31, 93-107`）。
3. **重启策略**：sherpa 流式识别在 endpoint 后需要 `reset`/重建 stream；参考 efir 的短延迟重启（web 120ms、mac 50s 主动重启、Android 300–800ms），不要等用户手动点。
4. **状态机**：`idle/loading/ready/listening/error`，错误必须把原因透出（权限、模型缺失、wasm 不支持、worker 崩溃），并自动回退时间滚动（本项目 R1/R6 已定义）。
5. **热词/术语表加载**：在 `init` 时随模型一起传入，不要在每次 partial 时改；若运行中更新，重建 recognizer 而不是改内部状态。

### 3.5 性能与工程纪律（直接适用于 Vue）

- **静止停帧**：rAF 循环只在 `voiceActive || playing || |target-offset|>0.5` 时继续；暂停且稳定后取消 rAF（efir `web/js/frames.js:24-35`）。
- **避免每帧 Vue 响应式写**：把 `scrollOffset` 写到 DOM 的 `transform`（ref 直接操作），不要每帧改 reactive 对象触发整棵组件重渲染；只有 token 高亮索引变化时才更新 class（efir `web/js/stage.js:332-339`；`web/js/stage.js:321-330`）。
- **几何缓存**：`tops[]` 在文本/字号/视口/边距/行高变化时失效；镜像/颜色变化不重测（efir `web/js/display-profile.js:26-31`；`web/js/stage.js:146-158`）。
- **状态同步 30Hz + 签名去重**：若本项目未来做多端同步，可照搬 efir 的 33ms 节流 + 快照签名（`web/js/prompter.js:471-488`）。
- **长稿 DOM 成本**：efir 给每个词包 span 并保留全部 DOM（不做虚拟化），因为精确布局/匹配需要全部词；对本项目长稿（数万字）需要评估 span 数量。若 DOM 过大，可只给"当前窗口 ±N 行"包 span，但匹配 token 索引仍用全文数组；测量时只测可见窗口。这是 efir 未覆盖的边界（其性能测试稿件是一句约 700 次重复，`tests/performance.mjs:65`）。

### 3.6 明确不建议照搬的部分

- **open-prompter 的英文中心词汇提取**：中文无大小写，专名/缩写信号失效，必须重写打分。
- **open-prompter 的字符比例可见范围**：它是线性近似，项目自己也在注释里承认大字号下会偏（`OpenPrompter/Features/VoiceTracking/VoiceTracker.swift:800-812`）；Web 端有精确 DOM 几何，不应退回复刻这个近似。
- **efir 的"永远可回读"策略**：本项目验收 AC9 明确"只前进不回退"（`.trellis/tasks/12-10-voice-follow/prd.md:59`）。若保留只前进，需要把 efir 的"回读强阈值"改为"长停顿 + 强匹配才允许小步回退"或"完全禁止回退但允许手动重锚"；两者取其一，不要既禁止回退又用回读阈值。
- **efir 的 `voiceLang` 默认 ru-RU**：本项目是中文优先，默认应为 `zh-CN`/双语模型，不能继承该默认值。
- **efir 的 30Hz 全状态广播**：本项目 R3 明确"位置不同步"（`.trellis/tasks/12-10-voice-follow/prd.md:30`），不需要引入该协议；只借鉴其节流/去重思想即可。

### 3.7 建议的落地顺序（按收益/风险）

1. **拼音等价 + 加权相似度**（直击 40–50% 同音错字，改动集中在 `scriptMatcher.js`，可单测）。
2. **尾部锚定 + 反向局部对齐 + 方向阈值**（替换固定窗口 LCS；保留现有 baseline/单调约束）。
3. **逐词 tops 几何 + 阅读线目标**（替换字符比例估算；解决"高亮/滚动对不上行"）。
4. **P + 低通 + 追赶地板 + 静默落位释放**（替换固定 0.15 插值；先不做动量）。
5. **动态窗口 + 低置信冻结 + 脱稿重锚**（在 2 的基础上加状态机）。
6. **热词/术语表**（先确认 sherpa wasm 的 hotword 支持；不支持则做识别后校正/匹配加权）。
7. **预测/确认分离 + 语速外推**（最后做，依赖 3/4 的稳定几何与控制）。
8. **性能纪律**（静止停帧、transform-only、几何缓存、避免每帧响应式写）——可与 1–4 并行。

---

## 附：结论可信度与未覆盖范围

- 两个项目的许可证、README、核心链路源码均已阅读；`file:line` 均可在上述 HEAD 复核。未逐行审阅两个仓库的全部文件（open-prompter 含相机/录制/远端控制等大量非语音模块，efir 含 vendored FlyingFox 与站点资源）。
- 未运行 open-prompter 的 XCTest（需要 Xcode/iOS SDK），未运行 efir 的 Playwright/Vosk 测试；性能数字来自仓库内 `docs/performance-audit.md`、`docs/verification.md` 与 `tests/performance.mjs` 的记录，不是本次实测。
- open-prompter 是原生 iOS/macOS 项目，没有 Web 实现；其算法迁移到 Web 需要重写几何测量与音频管线。
- efir 的匹配器有浏览器测试覆盖（含中/印地/阿拉伯文字与重读，`tests/browser.mjs:190-194, 327-350`），但测试使用注入的 transcript 字符串，不等价于真实麦克风/真实 ASR 错误分布；Vosk 的离线解码测试是 ignored 的手动用例（`desktop/src/speech.rs:320-398`）。
- 两个项目都没有公开的"中文同音错字率/跟随延迟"量化对比；本项目的 40–50% 字错率与 ~1s 延迟来自本项目实测（`.trellis/tasks/12-10-voice-follow/research/current-diagnosis.md:61`），不能直接归因于参考项目。
