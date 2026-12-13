# 参考项目调研：voice-teleprompter-android (Suflyor) 与 VoiceCue

> 调研方式：直接阅读本地克隆的源码、构建文件、测试与文档，不以 README 功能宣传代替实现事实。结论全部给 `文件:行号`。
>
> 路径约定：
> - `[A]` = `/tmp/voice-follow-research/voice-teleprompter-android`
> - `[V]` = `/tmp/voice-follow-research/VoiceCue`
>
> 版本：
> - Suflyor 克隆提交 `c67cd93c7151272833fcd5b669e4809ba4fc8696`（2026-12-12，`Release notes: point to the lite version with in-app updates`）。
> - VoiceCue 克隆提交 `907c086b9af677928f93bfcd8b38dcabcba0216a`（2026-09-09，`feat: add CPU streaming voice following and bounded audio recovery`）。

---

## 一、voice-teleprompter-android

### 1. 技术架构（模块图/数据流）

**技术栈与形态**

- 原生 Android + Kotlin + Jetpack Compose，`minSdk 29 / targetSdk 36`（`[A]/app/build.gradle.kts:26-31`）。
- 语音识别用 sherpa-onnx 1.13.8 AAR，本地 CPU 推理，模型 int8；完整 APK 无网络权限，模型可内置或通过“语音包”离线导入（`[A]/app/build.gradle.kts:127-128`、`[A]/README.md:30-38`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SpeechPacks.kt:31-39`）。
- UI 既可在应用内提词，也可作为悬浮窗覆盖在相机/短视频应用上；还有前台服务保证录音（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionService.kt:22-52`）。

**模块划分**

```text
app/src/main/java/com/olerast/suflyor/
├── ui/           Compose 界面：编辑、排练、设置、提词
├── session/      SessionEngine / SessionService / RecordingMonitor / SessionPlatform
├── speech/       AudioCapture / AsrEngine / SherpaAsr / SpeechPacks / MicRouter
├── track/        ScriptTracker（核心匹配器）
├── script/       ScriptModel / ScriptLayout / SpeechLang / TextNorm / CharNorm / WordNorm
├── doc/          文档导入（txt/md/pdf/docx/pptx）
├── overlay/      悬浮窗、按键、镜像
├── data/         文稿库与恢复
└── diag/         诊断日志
```

**端到端数据流**

```text
AudioRecord 线程（~100 ms/块，PCM16 mono）
  → AudioCapture.readLoop：Short→Float、RMS/dB、数字静音检测
  → SessionEngine.onAudio（仍在音频线程）
  → SessionEngine.feedRecognizer
  → AsrEngine.accept(samples, sampleRate)（SherpaAsr，@Synchronized）
  → AsrUpdate(text, isFinal)
  → SessionEngine.onAsr：SpeechLang.words(text)
  → finalWords 队列（history=16/28）+ partialWords（整体替换）
  → ScriptTracker.onHypothesis(finalWords + partialWords)
  → Update(position, nextToken, strong, evidence, reason)
  → State(position, nextToken, partial, ...) → Compose UI / 悬浮窗
```

关键代码位置：

- 音频线程到识别器：`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:487-552`。
- 识别结果到 tracker：`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:554-602`。
- tracker 到下一 token：`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:95-115`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:577-583`。
- 悬浮窗/前台服务：`[A]/app/src/main/java/com/olerast/suflyor/overlay/OverlayController.kt`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionService.kt:22-52`。

**线程与并发模型**

- `AudioCapture` 独占一个高优先级音频线程（`THREAD_PRIORITY_URGENT_AUDIO`），按 100 ms 块回调（`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:154-208`）。
- `SherpaAsr.accept` 加 `@Synchronized`，识别器状态只在音频线程推进；`reset()` 只置 `@Volatile resetPending`，下一次 `accept` 生效，避免主线程等待一个 chunk（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:38-53`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:84-91`）。
- `SessionEngine` 用 `lock` 保护 model/tracker/finalWords/partialWords；状态更新通过 `platform.dispatch` 回主线程（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:92-100`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:160-165`）。
- `epoch` 每次手动跳转/换稿自增；解码中的旧结果带旧 epoch，回来后直接丢弃（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:112-114`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:292-307`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:561-564`）。

---

### 2. Sherpa-ONNX 模型与参数（模型名/量化/采样率/解码与端点配置，文件:行号）

**模型清单**

| 语言 | 模型 | 量化/体积 | 采样率/特征 | 备注 |
|---|---|---|---|---|
| 俄语 RU | alphacep `vosk-model-small-streaming-ru` 的 sherpa-onnx int8 导出 | int8，约 28 MB（语音包 22.8 MB） | 16 kHz，80 维 fbank | 内置；`Zipformer ru small int8`（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:105-110`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SpeechPackCatalog.kt:24-25`） |
| 英语 EN | icefall LibriSpeech streaming Zipformer 2023-06-26 | int8，约 73 MB（语音包 60 MB） | 16 kHz，80 维 | 内置；输出大写（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:107`、`[A]/docs/speech-models.md:5-19`） |
| 土耳其语 TR | seda-v0.2-tiny（c16 streaming Zipformer2） | int8，约 7 MB | 16 kHz，80 维 | 内置；无 BPE 词表，不走 hotwords（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:108`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:222-238`） |
| 中文 ZH | `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23` | int8，语音包 26 681 675 B（约 26.7 MB） | 16 kHz，80 维 | 语音包安装；`Zipformer zh 14M 2023-02 int8`，Apache-2.0（`[A]/app/src/main/java/com/olerast/suflyor/speech/SpeechPackCatalog.kt:32-33`、`[A]/docs/speech-models.md:16`） |
| 韩语 KO | KsponSpeech Zipformer 2024-06 | int8，约 123 MB | 16 kHz，80 维 | 语音包；字符级跟踪（`[A]/app/src/main/java/com/olerast/suflyor/speech/SpeechPackCatalog.kt:30-31`） |
| 阿拉伯语 AR | PengChengStarling multilingual 2025-02 | int8，约 253 MB | 16 kHz，80 维 | 语音包；WordNorm.AR（`[A]/app/src/main/java/com/olerast/suflyor/speech/SpeechPackCatalog.kt:34-35`） |
| 其他欧洲语 | Kroko community 64-L | int8/混合，约 55–120 MB | 16 kHz，80 维 | 语音包；1.28 s chunk（`[A]/docs/speech-models.md:5-20`） |

**模型文件与量化选择**

- 内置模型固定三件套：`encoder.int8.onnx`、`decoder.onnx`、`joiner.int8.onnx`（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:124-129`）。
- 语音包用 `pick(stem)` 在目录里优先选文件名含 `int8` 的 `.onnx`，没有则退回任意版本；decoder 通常是 fp32（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:179-195`）。
- `FeatureConfig(sampleRate = 16000, featureDim = 80)`，`numThreads = 2`，`provider = "cpu"`，`modelType = "zipformer2"`（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:122-136`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:185-195`）。

**解码参数**

- 默认 `greedy_search`；只有同时满足“hotwords 开启 + 模型有 `bpe.vocab`”才用 `modified_beam_search`（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:134-135`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:144-150`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:193-204`）。
- beam 参数：`maxActivePaths = 4`，`hotwordsScore = 1.5f`（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:145-146`）。
- hotwords 由稿件生成：`ScriptModel.biasWords()` 取“informative + 非数字 + 权重≥1”的词，最多 2000 个；`hotwordList()` 再按语言过滤（俄语 4+ 西里尔、英语 4+ A-Z/撇号等），最多 1500 个，用 `/` 连接（`[A]/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt:55-85`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:213-240`）。
- 中文语音包当前不带 `bpe.vocab` 时，`bpe=false`，即 `greedy_search`；代码注释明确“speech packs ship no BPE vocabulary”（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:176-178`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:236-237`）。

**端点（endpoint）参数**

```kotlin
EndpointConfig(
  rule1 = EndpointRule(false, 2.0f, 0.0f),
  rule2 = EndpointRule(true, 0.8f, 0.0f),
  rule3 = EndpointRule(false, 0.0f, 12.0f),
),
enableEndpoint = true
```

（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:137-143`；语音包同参 `[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:196-201`）

- `rule2(true, 0.8, 0)` 是主路径：说过话后 0.8 s 静音即切句；代码注释写“Close an utterance after 0.8 s of silence following speech”（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:137-138`）。
- `rule1(false, 2.0, 0)`：无语音要求、2 s 尾静音。
- `rule3(false, 0, 12)`：最长 12 s 强制切句。
- 切句后 `recognizer.reset(stream)` 并清空 `lastText`，把当前文本作为 `isFinal=true` 的一次 `AsrUpdate` 返回（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:54-65`）。

**流式步长**

- 内置模型（俄/英/土）chunk 约 0.32 s；Kroko 语音包 1.28 s；中/韩/阿 0.32 s（`[A]/docs/speech-models.md:20`、`[A]/README.md:172`）。

**中文专项：字符级而不是分词**

- `SpeechLang.ZH` 绑定 `CharNorm.ZH`（`[A]/app/src/main/java/com/olerast/suflyor/script/SpeechLang.kt:29`）。
- 中文的 `wordRegex = "\\p{IsHan}|[\\p{L}\\p{N}&&[^\\p{IsHan}]]+"`：每个汉字一个 token，连续的拉丁/数字串保持一个 token（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:31-36`）。
- 识别器输出也用同一 `wordRegex` 切成单字（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:57-58`）。
- 为补偿“单字信息量小”：
  - `tail = 14`（一次匹配最近 14 个单位），`history = 28`（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:45-47`）。
  - `unitsPerWord = 1.7f`（中文平均 1.7 字/词，用于字数、语速、计时）（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:49-50`）。
  - `weight`：停用字 0.2，其他 0.5；数字/外文 0（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:70-76`）。
  - `similarity`：同字 1.0；两个不同单字若普通话拼音（无声调）相同给 0.85；韩语同初声+中声、韵尾不同给 0.75；否则 0（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:78-87`）。
  - 拼音表 `zh_pinyin.txt` 从 Unihan 的 kMandarin 生成，运行时懒加载（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:103-117`、`[A]/THIRD_PARTY_NOTICES.md:39-41`）。
  - 数字：若稿件用阿拉伯数字，识别出的中文数词（“二百万”）在稿件词表里不存在时被丢弃，避免变成多余的“heard word”（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:93-99`）。
  - 中文不做前缀匹配（`canBePrefix=false`）（`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:91`）。

**语言自动检测**

- 按字母表多数投票：西里尔→RU；拉丁→EN/TR/其他包语言；韩文→KO；希伯来→HE；阿拉伯→AR；汉字→ZH。汉字按“一个字约等于一个词的一部分”双倍计数（`[A]/app/src/main/java/com/olerast/suflyor/script/SpeechLang.kt:168-216`）。
- 拉丁文稿再按功能词区分英语/西语/葡语等；土耳其语用 `ı İ ğ Ğ ş Ş` 或 `ç/ö/ü` 比例判定（`[A]/app/src/main/java/com/olerast/suflyor/script/SpeechLang.kt:213-237`）。

---

### 3. 音频采集与重采样（文件:行号）

**采集**

- `AudioRecord.Builder`，`ENCODING_PCM_16BIT`、`CHANNEL_IN_MONO`、settings 采样率（默认 48000，可切 16000）（`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:118-130`、`[A]/app/src/main/java/com/olerast/suflyor/App.kt:88-90`、`[A]/app/src/main/java/com/olerast/suflyor/ui/SettingsScreen.kt:511-523`）。
- 明确拒绝 `CAMCORDER` 和 `VOICE_COMMUNICATION`，避免抢走相机应用的麦克风；设置界面提供 `VOICE_RECOGNITION`、`MIC`、`UNPROCESSED` 三档；API 30+ 设 `setPrivacySensitive(false)`（`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:62-65`、`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:96-98`、`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:126-130`、`[A]/app/src/main/java/com/olerast/suflyor/ui/SettingsScreen.kt:499-510`）。
- 缓冲区 `maxOf(minBuf * 4, sampleRate * 2)`；读取块 `sampleRate / 10`，即 100 ms（`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:129`、`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:175`）。
- `Short` → `Float`：`s / 32768f`；同时算 RMS、dBFS、`digitalSilence`（全零）和 `isSilencedBySystem`（`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:194-206`、`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:89-93`）。
- 读取失败时重开 `AudioRecord`：400/800/1600 ms 三次退避，每会话最多 5 次，防止音频服务重启/路由切换导致永久失效（`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:180-192`、`[A]/app/src/main/java/com/olerast/suflyor/speech/AudioCapture.kt:214-237`）。

**重采样在哪里做**

- 应用层**没有**自己的重采样器。`AudioCapture` 把设备采样率原样传给 `SherpaAsr.accept(samples, sampleRate)`，再由 `stream.acceptWaveform(samples, sampleRate)` 交给 sherpa-onnx（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:43-55`）。
- sherpa-onnx 的 `FeatureConfig` 固定 `sampleRate = 16000`，因此 48 kHz 输入由库内部按目标 16 kHz 处理（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:123`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:186`）。这一点在应用源码里只能看到“传实际采样率”，具体重采样实现位于 sherpa-onnx 库内部，不在本仓库。
- 默认 48 kHz 的考虑：部分设备原生麦克风就是 48 kHz，直接开 48 kHz 可避免 Android 层再做一次重采样；设置里保留 16 kHz 选项（`[A]/app/src/main/java/com/olerast/suflyor/App.kt:88-90`、`[A]/app/src/main/java/com/olerast/suflyor/ui/SettingsScreen.kt:516-522`）。

**与识别器的节流/静音策略**

- `<1 s` 的数字静音仍照常喂给识别器（噪声门/短静音不应打断端点判断）；超过 1 s 才停喂（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:520-521`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:686-687`）。
- 暂停/非 VOICE 模式不喂音频；从暂停恢复时先 `engine.reset()`，避免暂停前的音频补完一个词（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:534-552`）。
- 麦克风彻底失败时不再重试，`micFailed=true`，文本改为定时滚动（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:604-610`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:641-657`）。

---

### 4. ScriptTracker 文稿匹配算法详解（伪代码级，文件:行号）

核心文件：`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt`。

#### 4.1 预处理：把稿件变成带权词序列

- 只保留 `Token.spoken=true` 的词；标题、`[舞台指示]` 不参与匹配（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:26-28`、`[A]/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt:117-127`、`[A]/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt:195-213`）。
- `anchors[j]`：该词是否是“显示行/句子/段落的第一词”，读者回读、跳行通常从 anchor 开始（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:32-33`、`[A]/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt:168-178`）。
- `lineIndex[j]`：到该词为止经过了多少个 anchor，用来算“相隔几行”（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:35-42`）。
- `weightedBefore[j]`：到该词为止有多少个“informative word”（weight>0）；数字权重 0，所以“12 345 678”不算 3 个词的距离（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:44-45`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:84-86`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:207-211`）。
- 词汇表 `vocab/vocabId`：相同词只算一次相似度，`simCache` 缓存 `(heard word → 每个 distinct script word 的相似度)`（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:47-51`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:230-235`）。
- 连字符字母名链（俄语）：把 “Би-ту-би” 这种 2–3 个字母的片段链展开成粘连形式，供识别结果重组（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:57-70`、`[A]/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt:140-161`）。

**词权重公式**

```kotlin
val stems = words.map { lang.stem(it) }
val df = stems.groupingBy { it }.eachCount()
weights[j] = base[j] * (0.35f + 0.65f / df[stems[j]])
```

（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:77-83`）

- `base` 来自语言规则：俄语/英语/土耳其语 `TextNorm/EnglishNorm/TurkishNorm.weight`，中文 `CharNorm.weight`。
- 同一个词干在稿件里出现次数越多，权重越低；专有名词、长词权重接近 1，功能词 0.2，2 字词 0.3，3 字词 0.6。
- 俄语 `stem` 取前 5 个字母；英语做轻量后缀剥离；中文原样（`[A]/app/src/main/java/com/olerast/suflyor/script/SpeechLang.kt:101-108`、`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:89`）。

#### 4.2 主入口 `onHypothesis`（伪代码）

```text
onHypothesis(hypothesis):
    heard = hypothesis
        .filter(not empty)
        .filter(not in lang.fillers)
        .filter(not in lang.softFillers OR in vocab)     // "yani/şey" 这类兼作实词的填充词，稿件里有才保留
    hyp = lang.prepareHypothesis(heard, vocab, scriptHasDigits, chains)
            .takeLast(lang.tail)                         // 俄/英/土 8 词；中/韩 14 字
    if hyp empty or hyp == lastHyp or script empty:
        return noMove("no new words")
    lastHyp = hyp

    candidates = align(hyp)                              // 全稿局部对齐，返回“以最后/倒数第二 heard 词结尾”的候选
    if candidates empty: return noMove("no match")

    best = candidates.maxBy { net(it) }
    target = best.end + 1                                // 下一个待读词
    delta = wordDelta(target)                            // 以 informative word 计的距离；后退至少 -1

    // 1) 正常跟随：前方 0..3 个 informative word，分数过线即可
    if delta in 0..3:
        if best.score < 0.6: return noMove("weak follow")
        pendingTarget = -1
        return move(target, "follow")

    rival = max net of candidates with |end - best.end| > 3
    lead = net(best) - rival

    // 2) 邻近行：上下 2 行以内、30 个词以内，从 anchor 开始
    if isNear(best):
        anchored = anchors[best.start]
        quick = anchored
             and best.evidence >= 0.9
             and lead >= 0.4
             and (best.strong >= 2 or (best.strong >= 1 and best.endsWithPrefix))
        solid = best.strong >= 3 and best.evidence >= 0.9 and lead >= 0.4
        if quick or solid:
            pendingTarget = -1
            return move(target, delta < 0 ? "back (retake)" : "jump ahead")

    // 3) 远跳：回读很远 / 跳过一大段 / 从中间开始
    strong = best.strong >= 3 and best.evidence >= 1.4 and lead >= 0.6
    if not strong:
        return noMove("weak jump ...")

    confirmed = pendingTarget >= 0 and target - pendingTarget in 0..2
    pendingTarget = target
    if not confirmed and best.evidence < 3.2:
        return noMove("jump pending confirmation")
    pendingTarget = -1
    return move(target, delta < 0 ? "back (retake)" : "jump ahead")
```

（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:130-176`）

**决策常量**

| 常量 | 值 | 含义 |
|---|---:|---|
| `TAIL` | 8 | 一次匹配最近 8 个词（中文/韩文用 14 个单位） |
| `FOLLOW_MAX` | 3 | 前方 0–3 个 informative word 视为“正常跟随” |
| `FOLLOW_MIN_SCORE` | 0.6 | 正常跟随的最低路径分 |
| `NEAR_LINES` | 2 | “邻近行”允许的显示行差 |
| `NEAR_WORDS` | 30 | “邻近行”允许的词距 |
| `NEAR_MIN_EVIDENCE` | 0.9 | 邻近行最低证据 |
| `NEAR_MARGIN` | 0.4 | 邻近行相对竞争候选的最低领先 |
| `JUMP_MIN_EVIDENCE` | 1.4 | 远跳最低证据 |
| `JUMP_SURE_EVIDENCE` | 3.2 | 远跳“一次确认”的证据阈值 |
| `JUMP_MARGIN` | 0.6 | 远跳相对竞争候选的最低领先 |
| `MATCH_SIM` | 0.72 | 词相似度达到该值算 match |
| `PREFIX_SIM` | 0.75 | 未说完的最后一个词按前缀匹配时的相似度 |
| `MISMATCH` | -0.7 | 错一个词（同时算跳过稿件词 + 多听词） |
| `GAP_HYP` | 0.6 | 多听一个词的代价 |
| `GAP_SCRIPT` | 0.35 | 跳过稿件一个词的代价（再乘该词权重） |
| `LAST_WORD_PENALTY` | 0.4 | 以倒数第二个 heard 词结尾的候选惩罚 |
| `MAX_GAP` | 2 | 连续跳过/多听的最大长度 |

（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:418-442`）

#### 4.3 `align`：全稿局部对齐 DP

`align(hyp)` 返回“每个可能的稿件结束位置 j 上，以 hyp 的最后或倒数第二个词结尾的最佳路径”。

DP 状态（每个 cell）：

- `h`：路径分数；
- `strong`：强匹配计数（`sim >= 0.72`，前缀匹配不算强）；
- `ev`：证据累计（`weight * sim`）；
- `ends`：该 cell 是否以匹配结束；
- `scriptGap` / `hypGap`：连续跳过稿件词 / 多听 heard 词的计数，最大 2；
- `start`：路径起点（用于判断是否 anchor）；
- `prefix`：最后一步是否是前缀匹配。

转移（`i` = heard 前缀长度，`j` = 稿件词前缀长度）：

```text
if weights[j-1] == 0:                      // 数字/外文：透明，直接复制左边 cell
    h[i][j] = h[i][j-1]
    ends = false
    continue

sim = similarity(hyp[i-1], words[j-1])
isMatch = sim >= 0.72
isStrong = isMatch
if not isMatch and i == m and lastMayBePrefix and isSpokenPrefix(hyp[i-1], words[j-1]):
    isMatch = true; isStrong = false; sim = 0.75; weight *= 0.5

mismatchAllowed = prev.scriptGap[j-1] < 2 and prev.hypGap[j-1] < 2
diag  = isMatch        ? prev.h[i-1][j-1] + weight * (1 + sim)
      : mismatchAllowed? prev.h[i-1][j-1] - 0.7
      : 0
up    = prev.hypGap[j]  < 2 ? prev.h[i-1][j] - 0.6 : 0
left  = cur.scriptGap[j-1] < 2 ? cur.h[i][j-1] - 0.35 * max(weight, 0.1) : 0

best = max(0, diag, up, left)
```

（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:241-325`）

几个关键设计：

1. **局部对齐**：所有 cell 初始 0，负分直接归 0，所以不需要全局对齐；一段话可以从稿件任意位置开始匹配（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:283-317`）。
2. **跳过/多听都有限制**：`MAX_GAP = 2`，防止“前面读对的旧词”通过长 gap 泄漏到远处一个常见词的匹配上（注释见 `[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:361-363`）。
3. **非俄语 strict gap**：`strictGapRuns = lang != RU`，英语、土耳其语以及所有 speech-pack 语言一旦进入 gap run，直到下一次 match 才重置，防止用“跳一个词 + 多听一个词”交替跨过 “in twenty twenty five” 这类数字短语；俄语保留旧行为（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:294-316`、`[A]/app/src/main/java/com/olerast/suflyor/script/SpeechLang.kt:149-156`）。
4. **前缀匹配**：只对最后一个 heard 词生效，要求长度 ≥2 且是稿件词的前缀；权重减半、sim 固定 0.75、不算 strong。这样“还没说完的词”能提前推进，但不会单独证明一次远跳（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:257-264`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:415-416`）。
5. **候选提取**：只看最后一行的 `ends`，以及倒数第二行（`rowPrevLast`）的 `ends`；后者减 `LAST_WORD_PENALTY=0.4`。这允许“识别器还没吐出最后一个词”时仍能定位（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:326-350`）。

#### 4.4 `net`：位置先验/移动代价

```text
net(c) = c.score - cost
cost =
  0.0   if delta in 0..3                         // 正常跟随，不惩罚
  0.3   if isNear(c) and startsAtAnchor(c)       // 邻近行，从行首开始
  0.9   if delta in -3..-1                       // 小回读
  1.0   if delta < 0                             // 远回读
  0.6   if delta <= 12                           // 小前跳
  1.2   otherwise                                // 大前跳
```

（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:186-198`）

- `delta` 是 informative word 距离，不是字符距离；数字不增加距离（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:207-211`）。
- `isNear` = 行差 ≤2 且词距 ≤30（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:200-205`）。
- 这个 cost 把“就近解释”写进了候选排序：同样分数下，正常跟随 > 邻近行 > 小回读 > 小前跳 > 远跳。

#### 4.5 手动跳转与位置表示

- `position` 是 spoken-word 空间的下一个待读词（0..size），`nextTokenIndex()` 映射回完整 token 下标；`tokenIndexAt(pos)` 用 `spokenIdx` 做映射（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:93-115`）。
- `jumpToToken(tokenIndex)` 用 `binarySearch` 找第一个 ≥ tokenIndex 的 spoken word，然后 `reset(p)`（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:123-128`）。
- `reset(toPosition)` 只重置 position/pending/lastHyp，不动权重/词表（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:117-121`）。
- `Update` 返回 `moved/position/nextToken/matches/score/reason`；`matches` 是 strong 数，`score` 是 evidence（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:102-110`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:178-184`）。

#### 4.6 复杂度

- 每次更新对整篇稿件做 `m × w` 的 DP（`m` = tail，`w` = 稿件 spoken words），并复用行缓冲区；实测 40 倍长稿（约数千词）每次更新 <25 ms（测试断言 `[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:326-338`）。
- 相似度按 (heard word, distinct script word) 缓存，避免重复计算（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:230-235`）。

---

### 5. 流式结果确认/去重、置信度、容错与脱稿恢复（文件:行号）

#### 5.1 识别器输出的“partial/final”契约

- `AsrEngine.accept` 返回 `AsrUpdate(text, isFinal)`；没有逐词置信度字段（`[A]/app/src/main/java/com/olerast/suflyor/speech/AsrEngine.kt:15-28`）。
- `SherpaAsr` 只在文本变化时返回 partial；端点时返回 final 并 reset（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:54-65`）。
- 阿拉伯语有一个额外的“非阿拉伯字符结果丢弃”保护（`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:57`）。

#### 5.2 SessionEngine 的去重/确认

```text
onAsr(upd):
    words = lang.words(upd.text)
    lock:
        if fromEpoch != epoch: return                 // 手动跳转/换稿后的旧结果
        if upd.isFinal:
            finalWords += words
            while finalWords.size > lang.history: finalWords.removeFirst()
            partialWords = []
        else:
            partialWords = words                    // 整体替换，不是追加

        before = tracker.position
        if not paused and scroll == VOICE:
            moved = tracker.onHypothesis(finalWords + partialWords)
        pos = tracker.position
        if pos < before: displayPos = pos           // 回读时显示位置可以回退
        ...
```

（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:554-602`）

- `finalWords` 是最近 `lang.history` 个已确认词：俄/英/土 16，中/韩 28（`[A]/app/src/main/java/com/olerast/suflyor/script/SpeechLang.kt:129-131`、`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:46-47`）。
- `partialWords` 是当前 utterance 的完整假设，每次 partial 整体替换；final 时清空（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:121-122`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:565-571`）。
- `ScriptTracker` 里还有一次 `hyp == lastHyp` 的相等判断，避免同一 partial 重复跑 DP（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:135`）。
- **没有 utterance id / final 去重**：如果识别器把同一个 final 重复发送，`finalWords` 会重复追加；项目依靠 tracker 的“同一位置/证据不足不跳”来吸收，而不是显式去重。这是与 VoiceCue 的 `sameAsLastAccepted` 的显著差异（对照 `[V]/src/core/matching/reading-tracker.ts:104-108`、`[V]/src/core/matching/reading-tracker.ts:133-136`）。

#### 5.3 置信度：没有概率，只有“证据”

- tracker 不输出 0–1 置信度，而是：
  - `strong`：强匹配词数；
  - `evidence`：`Σ weight * similarity`；
  - `score`：路径分（包含 `weight*(1+sim)`、mismatch/gap 惩罚）；
  - `lead`：最佳候选与“远处竞争候选”的净分差。
- 决策用这些绝对量 + 相对 lead，而不是模型置信度；因此阈值是手工调出来的经验值（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:140-175`）。
- 失败原因字符串会写日志：`"weak follow"`、`"weak jump to ..."`、`"jump to ... pending confirmation"`（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:145-173`，日志格式 `[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:585-589`）。

#### 5.4 漏读/多读/错读的容错

- 错一个词：`MISMATCH=-0.7`，同时增加 `scriptGap` 和 `hypGap`，但最多连续 2 个（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:265-271`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:438-439`）。
- 漏读稿件词：`GAP_SCRIPT=-0.35*weight`，并按权重缩放；跳过长词代价更大（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:273`）。
- 多听词/填充词：`GAP_HYP=-0.6`；识别器填充词在进入 tracker 前已被 `fillers` 过滤（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:133-134`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:272`）。
- 数字/外文/舞台指示：weight 0，DP 中透明；不阻塞跟随（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:53-54`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:247-254`、`[A]/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt:195-213`）。
- 常见词乱序（“модель и камера…”）不会乱跳：权重低 + `MAX_GAP` + `lead` 要求（测试 `[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:83-92`）。

#### 5.5 脱稿检测与重新定位

- **没有显式“脱稿”状态/计时器**。识别到与稿件不匹配的内容时，`align` 可能没有候选或候选证据不足，直接 `noMove`；位置保持不动（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:135-139`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:168-170`）。
- 重新定位的三种路径：
  1. **正常跟随**：前方 0–3 词，1 个 decent match 即可。
  2. **邻近行**：2 行/30 词内，从 anchor 开始；2 个强词，或 1 强词 + 下一个词的前缀即可。
  3. **远跳**：3 个强词、evidence ≥1.4、lead ≥0.6；且默认需要“下一次更新落到同一目标 ±2 词”确认，除非 evidence ≥3.2 一次到位。
- 这解决了“回读上一行”“跳读一段”“从中间开始”三类场景，同时用 `pendingTarget` 防止一次噪声把位置扔到远处（`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:150-175`）。
- 手动兜底：`jumpToToken`、`stepLine`、`stepSection`、`restart`（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:219-290`）。

#### 5.6 会话状态管理

- `SessionEngine.State` 包含 `mode`（IDLE/IN_APP/OVERLAY）、`starting/listening/paused`、`scroll`（VOICE/AUTO/SOUND）、`autoFallback`、`micFailed`、`levelDb`、`silencedBySystem`、`digitalSilence`、`partial/lastFinal`、`nextToken/position/total`、`recordings`、`foregroundApp`、`error`、`countdown`、`loadingModel`（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:50-90`）。
- `Mode` 决定录音/悬浮窗；`Scroll` 决定是否语音跟随、定时滚动、还是“有人说话才滚”（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:52-63`）。
- `setScript` 先 `asr.reset()` 再 `epoch++`，确保旧语言/旧稿结果不会污染新稿；新语言会异步换模型（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:169-195`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:198-217`）。
- 空闲 150 s 后释放模型，避免常驻几十 MB（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:426-439`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:689`）。
- 显示位置 `displayPos` 有“提前量”：说话中（900 ms 内有 partial）显示 `position + leadWords`，并限制不超过 `position + maxLead`；正常跟随时不会自己往回走，回读/跳转时才回退（`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:124-126`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:577-583`、`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:676-678`）。

---

### 6. 测试用例揭示的规格

#### 6.1 `ScriptTrackerTest`（俄语，核心行为）

| 测试 | 规格 |
|---|---|
| `followsExactReading` | 逐词读完整稿，position 必须到 `words.size`（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:48-53`） |
| `toleratesWrongEndingsDroppedWordsAndFillers` | 每 7 词丢 1 词、每 5 词改错结尾、每 9 词插 `э`，最终 position ≥ size-2（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:55-69`） |
| `staysPutOnSilenceAndOffScriptTalk` | 读到第 10 词后说“ой подождите…”/重复同一 hypothesis，position 不变（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:71-81`） |
| `noJumpsOnScatteredCommonScriptWords` | 把稿件里的常见词乱序说出，全程 position 不变（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:83-92`） |
| `retakeOfTheLineJustRead` | 读完一行后从行首重读 4 词，position 回到 `lineStart+4`（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:94-104`） |
| `retakeOfShortLineStartingWithFunctionWords` | 短行以功能词开头也能回读（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:106-115`） |
| `retakeFarBack` | 读到较后位置后从“главное”重读 5 词，直接定位，且途中不落到别处（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:117-127`） |
| `skipsABlockFarAhead` | 从第 12 词跳到“третья”，5 词内到位，途中不游走（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:129-139`） |
| `returnsToPreviousLineAfterTwoWords` | 从下一行回到上一行行首，2 词即到位（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:141-150`） |
| `oneWordAndTheStartOfTheNextAreEnoughNearby` | 1 个强词 + 下一个词的前 3 个字母即可推进（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:152-162`） |
| `skipsToNextLineAfterTwoWords` | 跳到下一行，2 词到位（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:164-173`） |
| `skipsAPhraseNearby` | 邻近跳过一个短语，5 词到位（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:175-183`） |
| `randomSessionsStayOnTrack` | 200 会话 × 6 段；55% 继续、17% 前跳 5–40 词、18% 回退 3–30 词、10% 脱稿；每段 12% 丢词/15% 错结尾；离轨段 ≤3%（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:185-223`） |
| `wordsNeededToFindANeighbouringLine` | 300 次上下 1–2 行重定位，平均 ≤2.6 词，6 词内未找到 ≤5%（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:225-255`） |
| `partiallySpokenLastWordMovesEarly` | 最后词只说前 3 个字母也能提前推进 1 词（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:257-268`） |
| `stageDirectionsAreNotExpected` | `[Показать три модели]` 显示但不参与匹配（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:270-274`） |
| `latinWordsMatchRussianRecognition` | “YouTube”→“ютуб”、“Instagram”→“инстаграм”、“Ёж”→“еж”、重音符号去除；`сделал/сделали`、`дома/домой` ≥0.72，`камера/дрон` <0.72（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:276-285`） |
| `unmatchedBracketDoesNotHideLaterNotes` | 未闭合 `[` 不会吞掉后续 `[Показать товар]`；合法括号注释仍被跳过（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:287-306`） |
| `numbersDoNotStallFollowing` | 稿件写 `12 345 678`，识别器说“двенадцать миллионов триста…”也能跟到底（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:308-324`） |
| `longScriptStaysFast` | 40 倍长稿，300 次更新，每次 <25 ms（`[A]/app/src/test/java/com/olerast/suflyor/ScriptTrackerTest.kt:326-338`） |

#### 6.2 压力测试与指标（测试即规格）

- `TrackerStressTest` 用同一套模拟器覆盖 RU/EN/EN digits/Egyptian AR：200 会话 × 6 段，每段 8 词；支持继续/前跳/回退/脱稿；统计离轨段、跳读追平、回读追平、脱稿恢复、错误跳转、邻近行所需词数（`[A]/app/src/test/java/com/olerast/suflyor/TrackerStressTest.kt:59-181`、`[A]/app/src/test/java/com/olerast/suflyor/TrackerStressTest.kt:391-428`）。
- 噪声模型：12% 丢词、15% 长词错结尾；英语 harsh noise 还包括功能词替换、缩写展开、插入 THE/UH（`[A]/app/src/test/java/com/olerast/suflyor/TrackerStressTest.kt:269-367`）。
- 指标基线（`[A]/docs/tracker-metrics.md:5-13`）：
  - RU noise：17/1200 (1.42%) 离轨；skip 追平 4.53 词；return 3.49 词；脱稿恢复 2.21 词；错误跳转 0；邻近行 2.52 词。
  - EN noise：23/1200 (1.92%)；skip 4.77；return 3.43；错误跳转 0；邻近行 2.63。
  - EN clean：0/1200；错误跳转 0。
  - EN harsh：69/1200 (5.75%)；错误跳转 17。
  - EN digits noise：24/1200 (2.00%)。
- 指标定义（`[A]/docs/tracker-metrics.md:17-26`）：on track = `abs(position - expected) <= 1`；skip/return catch-up 是“从跳转开始到首次回到 on track”的平均词数；wrong jump 是“原本 on track，移动后落到 >1 词外”。

#### 6.3 中文/韩文/希伯来文

- `detectsByAlphabet`：中文、韩文、希伯来、阿拉伯按字母表检测；中文稿里夹杂英文产品名仍是中文；俄语稿里一个韩文词仍是俄语（`[A]/app/src/test/java/com/olerast/suflyor/CjkHebrewTest.kt:32-41`）。
- `chineseCharactersMatchBySound`：`中`→`zhong`；“再/在”同音相似度 ≥0.8；“大/家”=0；`我买了DJI无人机` 切成 `我/买/了/dji/无/人/机`；拉丁 `dji` 视为 foreign、weight 0（`[A]/app/src/test/java/com/olerast/suflyor/CjkHebrewTest.kt:43-54`）。
- `koreanSyllablesMatchByLetters`：`갔/감` 同初声+中声、韵尾不同 ≥0.72；`가/나`=0（`[A]/app/src/test/java/com/olerast/suflyor/CjkHebrewTest.kt:56-63`）。
- `hebrewPrefixesAndFinalLetters`：带/不带 `ו` 前缀相似 ≥0.85；元音符号丢弃；final mem 归一（`[A]/app/src/test/java/com/olerast/suflyor/CjkHebrewTest.kt:65-74`）。
- `tracksChineseWithHomophoneErrors`：识别结果用“再/家”等同音错字，position 仍到 total-1 以内（`[A]/app/src/test/java/com/olerast/suflyor/CjkHebrewTest.kt:76-83`）。
- `tracksKoreanWithoutSpaces`：韩文模型输出整句无空格，仍能跟到底（`[A]/app/src/test/java/com/olerast/suflyor/CjkHebrewTest.kt:85-92`）。
- `tracksHebrew`：希伯来文逐词跟踪（`[A]/app/src/test/java/com/olerast/suflyor/CjkHebrewTest.kt:94-100`）。
- `countsWordsNotCharacters`：中文 spokenWords = round(spokenTokens/1.7)；俄语 1:1（`[A]/app/src/test/java/com/olerast/suflyor/CjkHebrewTest.kt:102-109`）。

#### 6.4 会话层测试

- `followsPartialAndFinalResults`：partial “BRIGHT LANTERNS GUIDE” 推进到第 3 词；final 第一行推进到第 6 词，`partial` 清空、`lastFinal` 保留（`[A]/app/src/test/java/com/olerast/suflyor/SessionEngineTest.kt:20-33`）。
- `rereadingASentenceMovesTheHighlightBack`：读第二行后重读第一行，position 从 10 回到 4（`[A]/app/src/test/java/com/olerast/suflyor/SessionEngineTest.kt:35-45`）。
- `pausesRecognitionAndResetsItWhenResuming`：暂停时不 `accept`；恢复时 `reset` 一次，避免暂停前音频补词（`[A]/app/src/test/java/com/olerast/suflyor/SessionEngineTest.kt:47-66`）。
- `keyPressDiscardsAnInFlightResult`：按键发生在解码中、结果返回后，旧结果不能覆盖手动跳转；stale partial 也不能激活显示提前量（`[A]/app/src/test/java/com/olerast/suflyor/SessionEngineTest.kt:68-86`）。
- `keyPressDiscardsAResultAlreadyQueuedForDisplay`：已经排到主线程队列的状态更新也要被 epoch 丢掉（`[A]/app/src/test/java/com/olerast/suflyor/SessionEngineTest.kt:88-102`）。
- `sectionKeysGoToTheNextSectionThenToThisOnesStartThenToTheOneBefore`：下一节 → 本节开头 → 上一节开头（`[A]/app/src/test/java/com/olerast/suflyor/SessionEngineTest.kt:104-124`）。

#### 6.5 语言专项与字母名

- `LetterNamesTest`：`Би-ту-би`/`БиТуБи` 在识别器粘连/拆开、元音错听时都能重组；字母链会被标记并加入 hotwords（`[A]/app/src/test/java/com/olerast/suflyor/LetterNamesTest.kt:44-87`）。
- 俄语弱化元音：`алираст/олераст`、`маскве/москве` ≥0.72；`палата/полета` 等普通词不能靠元音互换误匹配（`[A]/app/src/test/java/com/olerast/suflyor/LetterNamesTest.kt:89-114`）。

---

### 7. 许可证与商业使用限制

- **代码许可证：GNU GPL v3.0**。仓库根目录 `LICENSE` 是 GPL-3.0 全文；README 明确“GNU General Public License v3.0 … Modified versions you distribute must stay open source under the same license”（`[A]/LICENSE:1-3`、`[A]/README.md:316-318`）。
- **含义（非法律意见）**：
  - GPL-3.0 允许商业使用，但如果你分发修改后的应用/衍生作品，必须以 GPL-3.0 提供完整对应源代码，不能闭源分发。
  - 若只是内部使用、不分发，GPL 的义务范围与分发不同；但把代码嵌入对外发布的 Web 前端/客户端，通常构成分发，需要评估。
  - 不能把 Suflyor 的 `ScriptTracker` 等 GPL 代码直接复制进闭源商业产品；可以学习算法思想后独立实现，但“独立实现”需要避免代码结构、注释、测试用例的实质性相似。
- **模型/依赖许可证**（与代码许可证分离）：
  - sherpa-onnx：Apache-2.0；ONNX Runtime：MIT（`[A]/THIRD_PARTY_NOTICES.md:5-10`）。
  - 俄语/英语模型：Apache-2.0；土耳其语 seda-v0.2-tiny：CC BY-SA 4.0；Kroko 多数：CC BY-SA；中文/韩文/阿拉伯：Apache-2.0（`[A]/THIRD_PARTY_NOTICES.md:9-14`、`[A]/THIRD_PARTY_NOTICES.md:39-51`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SpeechPackCatalog.kt:30-35`）。
  - 中文 14M 模型是 Apache-2.0；文档还明确“没有采用更大的中文 Zipformer，因为其权重未声明许可证”（`[A]/docs/speech-models.md:34`）。
  - CC BY-SA 模型若被微调/改造，可能触发 share-alike；原样分发通常需要署名与许可证提示。
- **结论**：Suflyor 适合作为“算法与交互设计参考”；若目标 Web 项目要闭源/商业分发，不能直接复制其 GPL 代码。模型可以单独按各自许可证使用，但需保留 NOTICE/署名。

---

### 8. 可借鉴设计清单（按价值排序）

1. **带频率权重的全稿局部对齐 + 候选竞争**（最高价值）
   - 不是简单“找子串”，而是对“最近 8 词/14 字”做带权 DP，输出多个候选，用 `net = score - movement cost` 排序，再用 `lead` 排除歧义。
   - 直接解决：错词、漏词、多词、数字、常见词乱序、重复短语。
   - 参考：`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:77-91`、`:230-352`、`:186-198`。

2. **三档移动策略：跟随 / 邻近行 / 远跳**
   - 正常跟随 1 个 decent match；邻近行 2 个强词或 1 强词+前缀；远跳 3 个强词+证据+领先+二次确认。
   - 这是“灵敏”和“稳定”之间非常实用的折中。
   - 参考：`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:143-175`。

3. **informative word 距离 + weight 0 透明机制**
   - 数字、外文、舞台指示不参与距离/匹配；功能词权重低；长词/专有名词权重高。
   - 让“12 345 678”“YouTube”“[Pause]”不会打断跟踪。
   - 参考：`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:44-55`、`:207-211`、`:247-254`。

4. **中文单字级 + 拼音同音相似度**
   - 每个汉字一个 unit，tail=14、history=28、unitsPerWord=1.7；同音字 0.85；停用字 0.2。
   - 对中文 ASR 的同音错字非常有效。
   - 参考：`[A]/app/src/main/java/com/olerast/suflyor/script/CharNorm.kt:31-99`、`:123-130`。

5. **final/partial 分离 + history 窗口 + epoch 防陈旧结果**
   - final 追加到 16/28 词历史，partial 整体替换；手动跳转/换稿用 epoch 丢弃旧解码结果。
   - 这是流式 UI 不“回跳/乱跳”的基础设施。
   - 参考：`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:112-126`、`:554-602`。

6. **端点 0.8 s + 100 ms 音频块 + 最后词前缀匹配**
   - 0.8 s 静音切句，兼顾低延迟和句子完整性；最后词前缀匹配让 UI 提前 1 个词动。
   - 参考：`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:137-143`、`[A]/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:257-264`。

7. **稿件词 hotwords（BPE 模型）**
   - 用稿件中的长词/专有名词做偏置，提升识别率；只对 BPE 词表模型启用，避免无效配置。
   - 参考：`[A]/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt:55-85`、`[A]/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:213-240`。

8. **显示提前量 + 回读时显示可回退**
   - 说话中显示 `position + leadWords`，但不超过 `position + maxLead`；回读时 `displayPos` 跟随回退。
   - 参考：`[A]/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:124-126`、`:577-583`。

---

## 二、VoiceCue

### 1. 技术架构（模块图/数据流）

**技术栈**

- Electron 44 + React 19 + TypeScript（strict）+ electron-vite + Vitest；Windows-first、local-first（`[V]/package.json:2-46`、`[V]/README.md:3-9`、`[V]/README.md:104-108`）。
- 本地 ASR 两条路线：
  - 默认 Local Whisper：faster-whisper `small`，Python worker，CPU INT8（`[V]/docs/local-speech.md:5-7`、`[V]/local-asr/worker.py:21-38`）。
  - 本地实时流式：sherpa-onnx 1.13.7 + 中英双语 Zipformer，Python worker 的 `--streaming` 模式（`[V]/docs/streaming-speech.md:5-10`、`[V]/local-asr/streaming.py:1-40`）。
  - 可选 Cloud：OpenAI-compatible `/v1/audio/transcriptions`（`[V]/src/main/speech/openai-compatible-speech-provider.ts:34-49`）。
  - Mock：确定性 fixture，供开发/测试（`[V]/src/main/speech/mock-speech-provider.ts:28-79`）。

**模块划分**

```text
src/
├── main/         Electron 主进程：窗口、IPC、session、speech、storage
├── preload/      contextBridge 暴露窄 API
├── renderer/     React：稿件库/编辑器、Prompter 悬浮窗
├── core/
│   ├── matching/ 纯 TS：normalizer、Levenshtein、FuzzyMatcher、ReadingTracker、PositionRecovery
│   ├── script/   稿件模型、Markdown parser、token 化
│   ├── audio/    PCM chunker、StreamingQueue、EnergyVad
│   └── session/  SessionState 类型
└── shared/       跨进程类型、IPC channel 常量
```

（`[V]/README.md:110-122`）

**端到端数据流（流式模式）**

```text
Renderer: getUserMedia → AudioContext({sampleRate:16000})
  → AudioWorklet(pcm-worklet.js) → Float32 PCM
  → PcmChunker(100ms, includeSilence=true) → 完整 PCM WAV chunk
  → StreamingQueue(3000ms 上限) → IPC → Main
  → LocalStreamingProvider.enqueue
  → PythonWhisperWorker.transcribe（JSONL，临时 WAV 文件）
  → Python worker.py --streaming
  → sherpa_onnx.OnlineRecognizer（双语 Zipformer）
  → {text, final}（cumulative partial / endpoint final）
  → LocalStreamingProvider → TranscriptEvent {text, final, timestamp}
  → SpeechService → SessionController
  → ReadingTracker.ingest（committed cursor + preview active range）
  → SessionState → IPC → Renderer
  → PrompterApp：read/skipped/active token + scrollIntoView
```

关键位置：

- 采集：`[V]/src/renderer/audio/microphone-capture.ts:30-76`。
- 队列/恢复：`[V]/src/core/audio/streaming-queue.ts:5-24`、`[V]/src/renderer/audio/microphone-capture.ts:49-58`。
- provider：`[V]/src/main/speech/local-streaming-provider.ts:28-47`。
- worker 协议：`[V]/src/main/speech/local-whisper-worker.ts:31-106`。
- Python 流式：`[V]/local-asr/worker.py:36-38`、`[V]/local-asr/worker.py:68-72`、`[V]/local-asr/streaming.py:12-40`。
- session/tracker：`[V]/src/main/session/session-controller.ts:53-66`、`[V]/src/core/matching/reading-tracker.ts:59-111`。
- Prompter：`[V]/src/renderer/prompter/PrompterApp.tsx:36-41`、`[V]/src/renderer/prompter/prompter-view-model.ts:7-26`。

**安全边界**

- contextIsolation/sandbox/webSecurity 开启，renderer 无 Node；preload 只暴露 typed API；Main 校验 sender/top-frame；新窗口/导航/非音频权限默认拒绝；CSP 限制（`[V]/README.md:126-134`）。
- Core/Shared 禁止 Electron/React/Node/DOM 依赖，便于纯函数测试（`[V]/README.md:133-134`、`[V]/tsconfig.core.json:1-5`）。

---

### 2. ASR 引擎、模型与流式接入

#### 2.1 多引擎抽象

```ts
// 源无关的 transcript 生产者，不知道匹配/UI
interface SpeechProvider {
  start(): Promise<void>;
  stop(): Promise<void>;
  onTranscript(cb: (event: TranscriptEvent) => void): Unsubscribe;
  onEnd(cb: () => void): Unsubscribe;
  onError(cb: (error: Error) => void): Unsubscribe;
}

// 能消费音频块的 provider
interface AudioChunkSpeechProvider extends SpeechProvider {
  enqueue(chunk: AudioChunk): Promise<void>;
}
```

（`[V]/src/main/speech/speech-provider.ts:7-17`）

- `SpeechService` 只负责生命周期、去重启动、转发 transcript/end/error，不含解析/匹配/UI（`[V]/src/main/speech/speech-service.ts:4-48`）。
- `SessionController` 依赖 `SpeechService`，把每个 `TranscriptEvent` 喂给 `ReadingTracker`，再发布 `SessionState`（`[V]/src/main/session/session-controller.ts:15-66`）。
- `SessionManager` 只持有 `AudioChunkSpeechProvider` 能力，由 `createAudioProvider` 集中选择 Local / Streaming / Cloud（`[V]/src/main/session/session-manager.ts:47-60`、`[V]/src/main/speech/speech-provider-factory.ts:10-16`）。
- 好处：Mock/Whisper/sherpa/Cloud 可互换；测试可注入 `MockSpeechProvider`；Core 不知道具体 ASR。
- 代价：`AudioChunkSpeechProvider` 强制所有引擎都按“音频块”接入；对纯文本/会议 provider 需要适配层。

#### 2.2 中文流式识别链路（sherpa-onnx）

- 引擎：Python `sherpa-onnx==1.13.7`（`[V]/local-asr/requirements.txt:3`）。
- 模型：`csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`，固定 revision `98590b7ed6443e77b714204da2757d75e1a642f4`（`[V]/local-asr/streaming.py:7-10`）。
- 文件：`encoder-epoch-99-avg-1.int8.onnx`、`decoder-epoch-99-avg-1.onnx`、`joiner-epoch-99-avg-1.int8.onnx`、`tokens.txt`（`[V]/local-asr/streaming.py:9-10`）。
- 参数：`num_threads=2`、`provider='cpu'`、`enable_endpoint_detection=True`、`rule3_min_utterance_length=8`（`[V]/local-asr/streaming.py:17-21`）。
- 采样率：16 kHz；`accept_waveform(rate, samples)` 接收 WAV 的实际采样率（`[V]/local-asr/streaming.py:27-35`）。
- 流式回调形态：
  - Python worker 每个 100 ms WAV chunk 调一次 `transcribe`，内部 `accept_waveform` + `decode_stream`，返回 `{text, final}`；`final = is_endpoint`，endpoint 后 `reset(stream)`（`[V]/local-asr/streaming.py:27-40`）。
  - `text` 是当前 utterance 的 cumulative hypothesis；`final=true` 表示该 utterance 结束（`[V]/local-asr/streaming.py:36-40`）。
  - worker 把这个对象再 `json.dumps` 成字符串放进 `text` 字段（`[V]/local-asr/worker.py:68-72`），Node 侧 `JSON.parse`（`[V]/src/main/speech/local-streaming-provider.ts:36-37`）。这是一个可读性较差的内嵌 JSON 协议，但功能上等价于直接返回对象。
  - `LocalStreamingProvider` 把结果转成 `TranscriptEvent {text, final, timestamp}`；timestamp 按 `chunk.durationMs` 累加（100 ms/次）（`[V]/src/main/speech/local-streaming-provider.ts:39-41`）。
  - 相同 partial 不重复发；final 后 `previous=''`，下一个 utterance 重新开始（`[V]/src/main/speech/local-streaming-provider.ts:40-41`）。
  - 断流/积压溢出时，先发一个空 final 取消 speculative 文本，再带 `discontinuity=true` 让 worker `reset()`（`[V]/src/main/speech/local-streaming-provider.ts:31-34`、`[V]/local-asr/worker.py:69-71`）。

#### 2.3 引擎选择与回退

- `createAudioProvider(mode, language, paths)`：
  - `local` → `LocalWhisperSpeechProvider(PythonWhisperWorker(...))`
  - `streaming` → `LocalStreamingProvider(PythonWhisperWorker(..., { streaming: true }))`
  - 其他（cloud）→ `OpenAICompatibleSpeechProvider(readAsrConfig(language))`
  （`[V]/src/main/speech/speech-provider-factory.ts:10-16`）
- `PythonWhisperWorker` 通过 `--streaming` 参数区分模式（`[V]/src/main/speech/local-whisper-worker.ts:38-40`）。
- `runtime.select_backend` 支持 `auto/cpu/cuda`，auto 先 CUDA 后 CPU，失败记录 fallback；流式模式固定 CPU（`[V]/local-asr/runtime.py:21-37`、`[V]/local-asr/worker.py:35-40`）。

---

### 3. 音频采集与重采样

- Renderer 用 `getUserMedia` 获取麦克风，`AudioContext({ sampleRate: 16000 })`；浏览器负责把设备原生采样率重采样到 16 kHz（`[V]/src/renderer/audio/microphone-capture.ts:35-42`）。
- `AudioWorklet` 模块 `pcm-worklet.js` 输出 Float32 PCM；`PcmChunker(context.sampleRate, durationMs, includeSilence)`：
  - 流式模式 `durationMs=100`，`includeSilence=true`（每个 100 ms 都发，包括静音，端点检测需要静音）（`[V]/src/renderer/audio/microphone-capture.ts:41-42`、`[V]/src/core/audio/pcm-chunker.ts:4-25`）。
  - 非流式模式 `durationMs=2000`，`includeSilence=false`，用 `EnergyVad` 过滤纯静音块（`[V]/src/renderer/audio/microphone-capture.ts:5-6`、`[V]/src/renderer/audio/microphone-capture.ts:41-42`、`[V]/src/core/audio/vad.ts:4-16`）。
- `encodePcmWav` 生成 44 字节头 + PCM16 mono，采样率写入实际值（`[V]/src/core/audio/pcm-chunker.ts:27-37`）。
- `StreamingQueue` 上限 3000 ms；超出时丢弃全部 pending，把新 chunk 标记 `discontinuity=true`，并返回被丢弃的毫秒数（`[V]/src/core/audio/streaming-queue.ts:5-24`）。
- `MicrophoneCapture` 流式模式下串行 drain：`queue.take()` → `submit(chunk)`；最多一个 in-flight batch；溢出通过 `onRecovery(discardedMs)` 通知 UI（`[V]/src/renderer/audio/microphone-capture.ts:49-58`、`[V]/src/renderer/audio/microphone-capture.ts:80-86`）。
- VAD 参数：threshold 0.018、minSpeechFrames 3、hangoverFrames 8（`[V]/src/core/audio/vad.ts:2`）。

**重要限制**：流式模式下每个 100 ms chunk 都要等 Python worker 返回后才发下一个；如果推理慢于实时，队列会堆积到 3 s，然后触发丢弃/重置。这不是无损转写，而是提词器恢复策略（`[V]/README.md:27`、`[V]/docs/streaming-speech.md:14-16`）。

---

### 4. 文稿匹配算法与实时位置更新（伪代码级）

核心文件：`[V]/src/core/matching/reading-tracker.ts`、`fuzzy-matcher.ts`、`position-recovery.ts`。

#### 4.1 归一化与 token 化

```ts
normalize(text):
    NFKC → lowercase
    → 去掉词内英文撇号（don't/don’t/dont 一致）
    → 去掉英文千分位逗号（1,299 → 1299），保留小数点
    → regex:
         \p{Script=Han}                  // 每个汉字一个 token
       | \d+(\.\d+)?                     // 数字（含小数）
       | (?!Han)\p{L}((?!Han)[\p{L}\p{M}])*  // 非汉字字母串（含组合记号）
```

（`[V]/src/core/matching/token-normalizer.ts:2-13`）

- 中文每个汉字一个 token，不依赖分词词典；ASR 插入空格/标点不会改变 token 边界（`[V]/docs/matching-core.md:37-54`）。
- 中文数词与阿拉伯数字不互相等价（`两千万` ≠ `20000000`）（`[V]/docs/matching-core.md:45-48`）。
- 英文内部撇号删除，所以 `don't`/`don’t`/`dont` 一致（`[V]/src/core/matching/token-normalizer.ts:5-6`）。

#### 4.2 FuzzyMatcher：局部窗口 + 变长编辑距离

```text
match(observed, scriptTokens, cursor, searchBack=40, searchAhead=120):
    lower = max(0, cursor - searchBack)
    upper = min(tokenCount, cursor + searchAhead)
    observed = observed.slice(-48)                  // 最近 48 个 token
    minLen = max(1, ceil(observed.length * 0.5))
    maxLen = min(upper - lower, ceil(observed.length * 1.5))
    for start in [lower, upper):
        row = [0..observed.length]                   // 空候选前缀
        for end in start+1 .. min(upper, start+maxLen):
            row = advanceEditDistanceRow(row, observed, scriptTokens[end-1])
            similarity = 1 - row[observed.length] / max(observed.length, end-start)
            overlap = multisetIntersection / max(observed.length, end-start)
            distance = max(start - cursor, cursor - end, 0)
            continuity = 1 / (1 + distance / 12)
            score = 0.7*similarity + 0.2*overlap + 0.1*continuity
            记录 best（按 score，再按长度差、端点近 cursor、start 早）
    return best
```

（`[V]/src/core/matching/fuzzy-matcher.ts:13-69`、`[V]/src/core/matching/levenshtein.ts:2-14`、`[V]/src/core/matching/matching-config.ts:3-20`）

- 搜索窗口默认 `[cursor-40, cursor+120]`，不扫全文；实测 10,000 token 文档也不会越窗读取（测试用 Proxy 守卫，`[V]/tests/fuzzy-matcher.test.ts:57-70`）。
- `similarity` 是 token 级编辑距离；`overlap` 是多重集交集，避免重复词被多次计分；`continuity` 是位置先验。
- 权重必须非负且和为 1；默认 70/20/10（`[V]/src/core/matching/matching-config.ts:17-20`、`[V]/src/core/matching/matching-config.ts:38-42`）。
- 平局优先“候选长度接近观察长度”，再“端点近 cursor”，再“start 早”（`[V]/src/core/matching/fuzzy-matcher.ts:56-64`）。

#### 4.3 ReadingTracker：committed 与 preview 双状态

状态：

- `committed`：已确认的 cursor/confidence/activeStart/activeEnd；
- `state`：当前对 UI 的预览状态（partial 可以推进，但不提交）；
- `statuses`：每个 token 的 `unread/read/skipped`；
- `recentTail`：最近已接受 final 的 token，用于连续性上下文；
- `lastAcceptedTokens`：上一次接受的 final，用于去重；
- `recovery`：`PositionRecovery` 实例。

（`[V]/src/core/matching/reading-tracker.ts:13-30`、`[V]/src/core/matching/reading-tracker.ts:36-57`）

`ingest(event)` 伪代码：

```text
if invalid timestamp: throw
if event is older than lastEvent, or exact same timestamp+text+final:
    return current state
lastEvent = event

observed = normalize(event.text).slice(-48)
if observed empty or script empty:
    if final: state = committed          // 空 final 取消预览
    return state

fresh = findMatch(observed)              // 以 committed.cursor 为锚
if fresh is null or not hasEvidence(fresh, 0.7):
    recovered = final ? recovery.observe(observed) : null
    if not recovered: return reject(fresh, final)
    fresh = recovered
else if final:
    recovery.clear()

match = withContext(fresh, observed)     // 用 recentTail + observed 再匹配一次
backward = match.end < committed.cursor
threshold = final
    ? (backward ? 0.82 : 0.7)
    : 0.8

relocation = max(match.start - committed.cursor, committed.cursor - match.end, 0)
if not hasEvidence(match, threshold)
   or (relocation > 2 and observed.length < 3)
   or (not final and match.end < state.cursor):
    return reject(match, final)

slide = slides[match.end - 1]
state = { cursor: match.end, confidence: match.score,
          activeStart: match.start, activeEnd: match.end, currentSlide? }

if final:
    for index in committed.cursor .. match.start:
        if statuses[index] == 'unread': statuses[index] = 'skipped'
    for index in match.start .. match.end:
        statuses[index] = 'read'
    continuous = match.start <= committed.cursor and not backward
    recentTail = (continuous and not sameAsLastAccepted(observed)
        ? recentTail + observed : observed).slice(-48)
    lastAcceptedTokens = observed
    committed = state
return state
```

（`[V]/src/core/matching/reading-tracker.ts:59-111`、`[V]/src/core/matching/reading-tracker.ts:122-154`）

#### 4.4 上下文匹配与“新证据”原则

`withContext(fresh, observed)`：

- 若 `recentTail` 为空或 observed 与上次接受完全相同，直接用 fresh。
- 否则把 `recentTail + observed` 截到 48 再匹配一次；只有同时满足：
  1. `context.end > committed.cursor`（必须前进）；
  2. `context.score >= fresh.score`；
  3. `levenshteinSimilarity(observed, suffix) >= fresh.similarity`，其中 `suffix = tokens[max(context.start, context.end - observed.length) .. context.end]`
  才采用 context。
- 目的：历史只能帮助消歧，不能把“新的噪声”变成高置信更新；新词必须独立支撑上下文匹配的结尾（`[V]/src/core/matching/reading-tracker.ts:138-147`、`[V]/docs/matching-core.md:125-131`）。

#### 4.5 PositionRecovery：从中间开始/远距离恢复

- 构造时建立“4-token 精确指纹 → 出现位置列表”的索引（`[V]/src/core/matching/position-recovery.ts:12-16`）。
- 只有 final 且 fresh 证据不足时才调用 `observe`（`[V]/src/core/matching/reading-tracker.ts:73-79`）。
- 第一次调用：要求 observed ≥6 个 token；对每个 4-gram 偏移查索引：
  - 某个 key 出现 >32 次 → 太重复，放弃；
  - 候选起点 >64 → 放弃。
- 对每个候选起点，在 `[start - observed/2, start + observed*1.5 + 1]` 内用 FuzzyMatcher 匹配；只保留 `reliable`：
  - `score >= max(0.9, 0.7, 0.82) = 0.9`
  - `similarity >= max(0.85, 0.6) = 0.85`
  - `overlap >= max(0.85, 0.5) = 0.85`
- 排序后，若最佳候选与任何“距离 >3 且分数差 <0.05”的候选并存 → 视为歧义，不设 pending；否则 `pending = best`，本次仍返回 null（第一次 final 只“布防”）。
- 第二次调用：若 pending 存在且 observed ≥3，围绕 `previous.end` 再匹配；要求 `reliable`、`next.end > previous.end`、`next.start <= previous.end + 12`，才接受并清空 pending（`[V]/src/core/matching/position-recovery.ts:19-56`）。

#### 4.6 位置更新到 UI

- `SessionController.handleTranscript` 把 `reading.cursor/confidence/activeStart/activeEnd` 写进 `SessionState`，并附带 `tokenStatuses`（`[V]/src/main/session/session-controller.ts:53-66`）。
- `buildPrompterView` 把每个 section 的文本按 token 状态切成 runs：`read/skipped/active/unread`；`active` 优先于 status（`[V]/src/renderer/prompter/prompter-view-model.ts:7-22`）。
- `shouldScroll` 只在 `activeStart:activeEnd:currentSlide` 变化且 active 非空时滚动；`PrompterApp` 用 `scrollIntoView({behavior:'smooth', block:'center'})` 把当前 active token 居中（`[V]/src/renderer/prompter/prompter-view-model.ts:23-26`、`[V]/src/renderer/prompter/PrompterApp.tsx:36-41`）。

---

### 5. 流式结果确认/去重、置信度、容错与恢复

#### 5.1 partial/final 语义

- partial：**utterance-local cumulative revision**，替换当前 utterance 的假设，不追加到之前的 partial；可以前移预览，但不能后退（`[V]/docs/matching-core.md:107-112`、`[V]/tests/reading-tracker.test.ts:105-128`）。
- final：关闭该 utterance；可以提交前进或受控后退；final 可以纠正 partial 的预览（`[V]/docs/matching-core.md:110-114`）。
- 空 final：取消 speculative partial，回到 committed（`[V]/src/core/matching/reading-tracker.ts:66-71`、`[V]/tests/reading-tracker.test.ts:137-142`）。
- 被拒绝的 final：回滚到 committed，并清空 `recentTail`（`[V]/src/core/matching/reading-tracker.ts:149-154`）。

#### 5.2 去重与陈旧事件

- 时间戳非负且单调；比上一条更旧的事件忽略；同一 timestamp + 同 text + 同 final 的完全重复忽略；partial→final 同 timestamp 合法（`[V]/src/core/matching/reading-tracker.ts:59-65`、`[V]/tests/reading-tracker.test.ts:156-164`）。
- `sameAsLastAccepted`：连续重复的 final 文本不会追加到 `recentTail`，避免“重复 final 把搜索窗口一步步推走”（`[V]/src/core/matching/reading-tracker.ts:133-136`、`[V]/tests/reading-tracker.test.ts:151-154`）。
- 搜索锚定在 `committed.cursor`，不是 `state.cursor`；连续 partial 不能把搜索窗口带出文档（`[V]/src/core/matching/reading-tracker.ts:122-127`、`[V]/tests/reading-tracker.test.ts:144-149`）。
- `LocalStreamingProvider` 对相同 partial 不重复发；final 后清空 `previous`（`[V]/src/main/speech/local-streaming-provider.ts:40-41`）。
- 音频断流时先发空 final 取消预览，再让 worker `reset()`；这是“音频层去重/恢复”的关键细节（`[V]/src/main/speech/local-streaming-provider.ts:31-34`、`[V]/local-asr/worker.py:69-71`）。

#### 5.3 置信度

- 没有 ASR 概率；`confidence` 是 `MatchResult.score`（0–1 的对齐质量分），不是校准概率（`[V]/docs/matching-core.md:77-91`）。
- 门槛分三层：
  - final 向前：0.7；
  - final 向后：0.82；
  - partial 预览：0.8；
  - 另要求 `similarity >= 0.6`、`overlap >= 0.5`（`[V]/src/core/matching/matching-config.ts:3-16`、`[V]/src/core/matching/reading-tracker.ts:129-131`）。
- 向后更严：回读必须是强 final，避免 partial 把位置拉回（`[V]/tests/reading-tracker.test.ts:212-217`）。

#### 5.4 容错与脱稿恢复

- 漏词：编辑距离允许删除/插入；`similarity/overlap` 仍可能过线（`[V]/tests/fuzzy-matcher.test.ts:19-29`、`[V]/tests/reading-tracker.test.ts:33-37`）。
- 语义改写：词汇重叠不足时保持原位，不猜（`[V]/tests/reading-tracker.test.ts:39-46`）。
- 跳读：final 匹配到更远位置时，`committed.cursor..match.start` 标 `skipped`，匹配段标 `read`（`[V]/src/core/matching/reading-tracker.ts:97-101`、`[V]/tests/reading-tracker.test.ts:48-54`）。
- 回读：强 final 可以后退；已读状态保留；重读 skipped 区间会把它标回 read（`[V]/tests/reading-tracker.test.ts:56-69`）。
- 短句远跳保护：`relocation > 2` 时至少需要 3 个 observed token；否则拒绝（`[V]/src/core/matching/reading-tracker.ts:85-90`、`[V]/tests/reading-tracker.test.ts:194-198`）。
- 重复行：优先当前/邻近出现；相同相邻句无法可靠区分，文档明确这是限制（`[V]/tests/reading-tracker.test.ts:71-86`、`[V]/docs/matching-core.md:155-166`）。
- 从中间开始：第一次 final 只布防，第二次高置信 final 才真正定位；重复句/歧义位置会拒绝（`[V]/tests/position-recovery.test.ts:14-39`）。
- 脱稿：没有显式“lost”状态；新鲜证据不足就保持位置；`PositionRecovery` 只在 final 且本地匹配失败时尝试远距离恢复（`[V]/src/core/matching/reading-tracker.ts:73-90`）。

#### 5.5 会话与状态

- `SessionState`：`status`（idle/listening/paused/error）、`transcript/transcriptFinal`、`cursor/confidence/activeStart/activeEnd`、`tokenStatuses`、`scriptId/currentSlide/error`（`[V]/src/core/session/session-state.ts:1-15`）。
- `SessionController.start` 先 `tracker.reset(document)`，再清空状态，再 `speech.start()`；`stop` 幂等（`[V]/src/main/session/session-controller.ts:23-45`）。
- `SessionManager` 每次 `start` 重新解析 Markdown、重建 controller；`startReal` 由 factory 选择 provider；`submitAudio` 转发音频块（`[V]/src/main/session/session-manager.ts:30-60`）。

---

### 6. 测试用例揭示的规格

#### 6.1 ReadingTracker（`tests/reading-tracker.test.ts`）

- 正常阅读 A→B→C→D，每句 final 后 cursor 到句末，token 状态全 read（`[V]/tests/reading-tracker.test.ts:26-31`）。
- 中文漏词例子：`我们的系统目前每天处理两千万条消息` vs `我们的系统每天处理两千万消息`，cursor 到全文末（`[V]/tests/reading-tracker.test.ts:33-37`）。
- 语义改写（“最大的挑战是系统的并发能力” vs “最困难的地方其实是并发性能”）保持原位，confidence <0.7（`[V]/tests/reading-tracker.test.ts:39-46`）。
- 跳过 C/D，直接在 E/F 恢复，C/D 标 skipped（`[V]/tests/reading-tracker.test.ts:48-54`）。
- 从 C 回读 B：强 final 后退，已读历史保留（`[V]/tests/reading-tracker.test.ts:56-61`）。
- 之后重读之前 skipped 的区间，该区间变 read（`[V]/tests/reading-tracker.test.ts:63-69`）。
- 重复行优先当前出现；连续重复 final 不 ratchet（`[V]/tests/reading-tracker.test.ts:71-79`、`:151-154`）。
- 近期上下文可消解重复短语，但新词必须支持结尾（`[V]/tests/reading-tracker.test.ts:81-86`）。
- 相似句靠不同词区分（green/red/yellow apples）（`[V]/tests/reading-tracker.test.ts:88-93`）。
- 中英混、全角数字、同音错字、拼写错都能到句末（`[V]/tests/reading-tracker.test.ts:95-103`）。
- partial 只预览、不提交；final 才写 statuses（`[V]/tests/reading-tracker.test.ts:105-113`）。
- partial 缩短/变成噪声不能把预览后退；final 可以后退（`[V]/tests/reading-tracker.test.ts:115-128`）。
- 被拒绝的 final 回滚预览；空 final 取消预览（`[V]/tests/reading-tracker.test.ts:130-142`）。
- 搜索锚定 committed：`searchAhead=4` 时连续 partial 不能把窗口带出 4 个 token（`[V]/tests/reading-tracker.test.ts:144-149`）。
- 10 次重复 final 仍停在 cursor=3，不累积（`[V]/tests/reading-tracker.test.ts:151-154`）。
- 旧/重复事件忽略；partial→final 同 timestamp 合法（`[V]/tests/reading-tracker.test.ts:156-164`）。
- 空文档/空观测/标点观测安全；长 recentTail 中的正确词不能把新噪声变成匹配（`[V]/tests/reading-tracker.test.ts:167-192`）。
- 短而远的模糊 utterance 不跳（`[V]/tests/reading-tracker.test.ts:194-198`）。
- 光标附近单 token 顺序可说（a→b→c→d）（`[V]/tests/reading-tracker.test.ts:200-203`）。
- 阈值=1 时精确匹配可过；向后门槛高于向前（`[V]/tests/reading-tracker.test.ts:205-217`）。
- 超出 `searchAhead` 的精确句不恢复；超长 transcript 安全；文末最后一句可重读（`[V]/tests/reading-tracker.test.ts:219-233`）。
- slide 元数据只附带，不解析/不控制（`[V]/tests/reading-tracker.test.ts:235-241`）。
- 状态快照不可变；reset 清空时间戳/历史/位置；非法 timestamp/slide 抛 `RangeError`（`[V]/tests/reading-tracker.test.ts:243-266`）。

#### 6.2 FuzzyMatcher / 配置（`tests/fuzzy-matcher.test.ts`）

- 局部对齐找实际 span，不是整串匹配（`[V]/tests/fuzzy-matcher.test.ts:15-17`）。
- 漏词/填充词/ASR 错字仍高分（中英例子）（`[V]/tests/fuzzy-matcher.test.ts:19-29`）。
- 邻近重复优先于远处重复；相似句靠区分词选对（`[V]/tests/fuzzy-matcher.test.ts:31-42`）。
- 位置本身不能给置信度：`purple elephant dances` similarity/overlap=0，score<0.7（`[V]/tests/fuzzy-matcher.test.ts:44-49`）。
- 重复 token 按多重集；乱序证据不足（`[V]/tests/fuzzy-matcher.test.ts:51-55`）。
- 10k token 文档只用窗口，不越界读取（`[V]/tests/fuzzy-matcher.test.ts:57-70`）。
- 超出 `searchAhead`/跨边界的精确短语不能选（`[V]/tests/fuzzy-matcher.test.ts:72-76`）。
- cursor/窗口越界 clamp；无证据/空窗口返回 null；超长 observed 截到 tail（`[V]/tests/fuzzy-matcher.test.ts:78-95`）。
- 分数确定性、有界、可配置；完美匹配恰好 1（`[V]/tests/fuzzy-matcher.test.ts:97-112`）。
- 非法 cursor/窗口/阈值/权重抛 `RangeError`；配置冻结（`[V]/tests/fuzzy-matcher.test.ts:114-141`）。

#### 6.3 PositionRecovery（`tests/position-recovery.test.ts`）

- 从中间开始：第一个 final 不定位，第二个 reliable final 才定位（`[V]/tests/position-recovery.test.ts:14-18`）。
- partial、无关语音、单句偶然短语都不触发远距离重定位（`[V]/tests/position-recovery.test.ts:19-24`）。
- 重复句在多个位置出现时不随便选（`[V]/tests/position-recovery.test.ts:25-29`）。
- 高置信 + 一个 ASR 替换可以恢复（`[V]/tests/position-recovery.test.ts:30-34`）。
- 英文长前导也能从中途开始（`[V]/tests/position-recovery.test.ts:35-39`）。

#### 6.4 整篇中文演示 fixture（`tests/reading-fixtures.test.ts`）

- 1,500–3,000 个汉字的原创中文演示稿（`[V]/tests/reading-fixtures.test.ts:11-15`）。
- 默认窗口下逐句 final 跟踪整篇，cursor 到每句末，confidence ≥0.7，最终全 read（`[V]/tests/reading-fixtures.test.ts:17-26`）。
- 跳读 1–3 句后下一 final 恢复，跳过的区间标 skipped（`[V]/tests/reading-fixtures.test.ts:28-45`）。
- 回读 1 句默认 `searchBack=40` 可以；回读 2 句需要显式 `searchBack=80`（说明中文 40 字不一定覆盖两句）（`[V]/tests/reading-fixtures.test.ts:47-59`）。
- 漏词/同音错字/partial 逐步修正，12 句仍逐句对齐（`[V]/tests/reading-fixtures.test.ts:61-79`）。

#### 6.5 音频/流式/队列

- 流式模式每个 100 ms 静音帧也必须送达（16 kHz、100 ms、每个 3244 B WAV）（`[V]/tests/streaming-capture.test.ts:4-9`）。
- 非流式模式纯静音 100 ms 被 VAD 过滤（`[V]/tests/streaming-capture.test.ts:11-13`）。
- 队列合并两个 100 ms chunk 后 200 ms、6444 B，样本不丢（`[V]/tests/streaming-queue.test.ts:5-11`）。
- 300 ms 上限：第 4 个 chunk 触发丢弃 300 ms，新 chunk `discontinuity=true`；后续 chunk 不继承 discontinuity（`[V]/tests/streaming-queue.test.ts:12-20`）。
- VAD minSpeech/hangover/reset 行为（`[V]/tests/vad.test.ts:4-14`）。
- 断流时 provider 先发空 final，再发新 partial（`[V]/tests/local-streaming-provider.test.ts:4-15`）。
- 启动中被 stop 的 session 不能复活（`[V]/tests/local-streaming-provider.test.ts:17-26`）。
- 相同 partial 不重复发；final 保留（`[V]/tests/local-streaming-provider.test.ts:28-40`）。
- PCM WAV 头、幅度、clipping、实际采样率、不同采样率拒绝拼接（`[V]/tests/pcm-chunker.test.ts:4-30`）。
- 麦克风权限拒绝、设备选择、stop/restart 释放 track、submit 失败释放采集（`[V]/tests/microphone-capture.test.ts:7-31`）。

#### 6.6 Worker / 会话

- 缺 Python runtime 报 `runtime_missing`（`[V]/tests/local-whisper-worker.test.ts:5-16`）。
- 子进程退出、split UTF-8、stop 后重启、启动取消、in-flight job 拒绝（`[V]/tests/local-whisper-worker.test.ts:18-49`）。
- `SessionController` mock 全链路：partial/final → cursor/confidence/slide；跳读恢复；重启；stop 幂等（`[V]/tests/session-controller.test.ts:42-79`）。
- `SessionManager` 加载已保存 Markdown、拒绝缺失/空稿、只生成 transcript 不伪造 cursor（`[V]/tests/session-manager.test.ts:16-45`）。

**测试规模**：仓库 `tests/` 下 33 个 `*.test.ts`；`docs/portable-asr-verification.md` 记录一次打包验证为 262 个测试、33 个文件全部通过（`[V]/docs/portable-asr-verification.md:16`）。

---

### 7. 许可证与商业使用限制

- **VoiceCue 本身没有 LICENSE/COPYING/NOTICE 文件**；git 历史中也从未添加过许可证文件（本次 `git log --all --diff-filter=A --name-only` 检查无结果）。
- `package.json` 明确：
  - `"license": "UNLICENSED"`（`[V]/package.json:19`）
  - `"private": true`（`[V]/package.json:43`）
- 源文件没有 SPDX/Copyright 头；README 只在第三方依赖/模型处提到 Apache-2.0 等（`[V]/docs/streaming-speech.md:9-10`、`[V]/docs/local-speech.md:5-7`）。
- README 第 147-148 行说的“reference repository has no explicit source license”指的是它审计的参考项目 `maple1999/prompter`，**不是** VoiceCue 自己；VoiceCue 自己的状态由 `package.json` 的 `UNLICENSED` 决定（`[V]/README.md:143-148`、`[V]/docs/architecture-audit-2026-09.md:9-13`）。
- **结论**：VoiceCue **未声明许可，默认版权保留（all rights reserved），代码不可复制**。不能复制其代码、测试、文档、UI 资产或 fixture 到其他项目；不能假设“公开可读=可商用”。可以学习其算法思想/架构取舍，但需独立实现，避免实质性相似。若需要复用，必须先获得作者明确授权。
- 第三方依赖/模型各自有许可证（sherpa-onnx Apache-2.0、双语 Zipformer 模型 Apache-2.0、faster-whisper MIT 等），但不能用依赖许可证推断 VoiceCue 整体许可（`[V]/docs/architecture-audit-2026-09.md:13`、`[V]/docs/streaming-speech.md:9-10`）。

---

### 8. 可借鉴设计清单（按价值排序）

1. **committed / preview 双状态**
   - partial 只改 preview，final 才 commit；partial 不能后退；final 可以受控后退。
   - 这是流式 UI 不抖动、不误提交的核心。
   - 参考：`[V]/src/core/matching/reading-tracker.ts:59-111`、`[V]/docs/matching-core.md:104-123`。

2. **“新证据”门槛 + 上下文独立支撑**
   - fresh match 必须先独立过阈值；历史上下文只能在分数不降、且新词独立支持结尾时采用。
   - 防止“前面读对的长历史”把后面的噪声也判成正确。
   - 参考：`[V]/src/core/matching/reading-tracker.ts:73-90`、`:138-147`。

3. **两次 reliable final 才远距离重定位**
   - 4-gram 精确种子索引缩小候选；第一次布防、第二次确认；歧义/重复句拒绝。
   - 非常适合“用户从稿件中间开始读”或“长时间脱稿后回到稿件”。
   - 参考：`[V]/src/core/matching/position-recovery.ts:19-56`。

4. **有界局部窗口 + 增量编辑距离**
   - 搜索窗口 `[cursor-40, cursor+120]`、observed tail 48、候选长度 0.5–1.5 倍；每扩展一个 token 只推进一行 DP。
   - Web 端性能可控，避免全文扫描。
   - 参考：`[V]/src/core/matching/fuzzy-matcher.ts:13-69`、`[V]/docs/matching-core.md:68-75`。

5. **三因子评分（similarity/overlap/continuity）与确定性平局规则**
   - 位置先验只占 10%，不喧宾夺主；overlap 用多重集，避免重复词刷分；平局按长度/端点/起点固定。
   - 参考：`[V]/src/core/matching/matching-config.ts:3-20`、`[V]/src/core/matching/fuzzy-matcher.ts:45-64`。

6. **音频积压的有界恢复**
   - 3 s pending 上限；溢出丢弃并标记 discontinuity；先发空 final 取消 speculative 文本，再 reset recognizer。
   - 这是流式提词器必须具备的“降级而非崩溃”策略。
   - 参考：`[V]/src/core/audio/streaming-queue.ts:5-24`、`[V]/src/main/speech/local-streaming-provider.ts:31-34`、`[V]/local-asr/worker.py:69-71`。

7. **SpeechProvider 抽象 + 工厂**
   - 引擎无关的 transcript 契约；Local/Streaming/Cloud/Mock 可替换；Core 不依赖 Electron/Node。
   - 参考：`[V]/src/main/speech/speech-provider.ts:7-17`、`[V]/src/main/speech/speech-provider-factory.ts:10-16`、`[V]/docs/local-speech.md:33-48`。

8. **token 状态模型与滚动策略**
   - `unread/read/skipped/active`；active range 变化才滚动；`scrollIntoView` 居中。
   - 参考：`[V]/src/renderer/prompter/prompter-view-model.ts:7-26`、`[V]/src/renderer/prompter/PrompterApp.tsx:36-41`。

---

## 三、两项目与“Web 提词器 + sherpa-onnx wasm + 已知文稿定位”场景的可迁移设计总结

### 3.1 场景约束与两个参考的适配度

目标场景：

- Vue3 + Vite Web 提词器，部署在 Docker/Caddy HTTPS；
- 浏览器端 sherpa-onnx wasm，本地离线中文流式识别；
- 已知完整文稿，需要“读到哪跟到哪”，支持漏读、回读、跳读、脱稿后恢复；
- iPad/手机/大屏浏览器。

适配度：

- **Suflyor 的 ScriptTracker 算法最贴合“已知文稿定位”**：它假设稿件完整、词级/字级权重、全稿局部对齐、三档移动策略，专门为“提词器自由朗读”调过。
- **VoiceCue 的状态机/恢复策略最贴合“Web 流式 ASR 的不确定性”**：committed/preview、partial 不后退、fresh evidence、两次 final 重定位、音频积压恢复。
- VoiceCue 的 ASR 接入是 Electron + Python worker，不是 wasm；只能借设计，不能直接搬实现。

### 3.2 推荐架构（Web）

```text
[AudioWorklet 16 kHz, 100 ms frames]
        │  Float32 PCM（保留静音）
        ▼
[sherpa-onnx wasm OnlineRecognizer]
        │  partial / final（cumulative utterance text + endpoint）
        ▼
[Normalizer: NFKC/lowercase；中文每汉字 1 token；英文词；数字]
        ▼
[ScriptTracker: 预构建 token/weight/anchor/lineIndex/pinyin]
        │  本地对齐 + 三档移动 + 两次确认
        ▼
[ReadingState: committed cursor / preview active range / token statuses]
        ▼
[Vue 提词视图：read/skipped/active 样式 + 居中滚动 + 手动跳转]
```

### 3.3 建议直接采用 / 改造 / 避免

| 机制 | 来源 | Web 可行性 | 建议 |
|---|---|---|---|
| 带频率权重的全稿局部对齐 DP | Suflyor | 高；每次只算 tail×N，N 为稿件 token 数 | **采用**；中文 tail=14，英文 tail=8 |
| 三档移动（follow/near/far） | Suflyor | 高 | **采用**；阈值可按真实 ASR 调 |
| 远跳 pending 确认 | Suflyor | 高 | **采用**；与 VoiceCue 两次 final 结合 |
| informative word 距离 / weight 0 | Suflyor | 高 | **采用**；数字/外文/舞台指示透明 |
| 中文单字 + 拼音同音 | Suflyor | 高；拼音表可打包（Unihan 派生） | **采用**；注意多音字与包体积 |
| final/partial 分离 + history | Suflyor | 高 | **采用**；history 16/28 |
| epoch 防陈旧结果 | Suflyor | 高 | **采用**；手动跳转/换稿/暂停恢复必须 |
| committed/preview 双状态 | VoiceCue | 高 | **采用**；partial 不后退、final 才提交 |
| fresh evidence + 上下文独立支撑 | VoiceCue | 高 | **采用**；防止历史噪声放大 |
| 两次 reliable final 重定位 | VoiceCue | 高 | **采用**；解决从中间开始/长脱稿 |
| 4-gram 种子索引 | VoiceCue | 高 | **可选**；稿件大时加速远跳候选 |
| 有界局部窗口 | VoiceCue | 高 | **采用**；但“已知文稿”可保留全稿 DP 作为第二级 |
| 三因子评分 | VoiceCue | 高 | **可采用**；与 Suflyor 的权重分结合时避免重复计位置 |
| 音频 3 s 积压 + discontinuity | VoiceCue | 高 | **采用**；wasm 解码慢时必须有 |
| Python worker / 临时 WAV 文件 | VoiceCue | 低（Web 无 Python） | **避免**；wasm 直接吃 PCM |
| Android AudioRecord/前台服务 | Suflyor | 低 | **避免**；用 Web Audio + AudioWorklet |
| GPL 代码直接复制 | Suflyor | 法律风险 | **避免**；独立实现 |
| 无许可证代码直接复制 | VoiceCue | 法律风险 | **避免**；独立实现 |

### 3.4 关键参数建议（初始值，需真实中文 ASR 调参）

**文本侧**

- 中文：每个汉字 1 token；`tail=14`；`history=28`；`MATCH_SIM=0.72`；同音相似度 0.85；停用字权重 0.2；普通字 0.5；数字/外文 0；`unitsPerWord≈1.7`。
- 英文：`tail=8`；`history=16`；功能词 0.2；2 字母 0.3；3 字母 0.6；实词 1.0；数字/外文 0。
- 词权重：`base * (0.35 + 0.65/df[stem])`；同一词干出现越多权重越低。
- 锚点：显示行/句/段首；中文标点 `。！？；：` 也作为句界。
- 数字：稿件写阿拉伯数字时，识别出的数词若不在稿件词表则丢弃；或统一转写为数字 token。

**移动策略**

- 正常跟随：前方 0–3 个 informative unit；路径分 ≥0.6。
- 邻近行：≤2 行且 ≤30 字/词；从 anchor 开始；2 个强匹配，或 1 强 + 下一词前缀。
- 远跳：3 个强匹配 + evidence ≥1.4 + lead ≥0.6；默认 pending 一次，下一次落到 ±2 才确认；evidence ≥3.2 可一次确认。
- 回读：比前跳更严；可借鉴 VoiceCue 的 0.82 阈值或 Suflyor 的 `delta<0` 更高代价。

**流式/音频**

- AudioContext 16 kHz；AudioWorklet 100 ms；保留静音帧给端点检测。
- 端点：0.8 s 尾静音（rule2）；2 s 无语音（rule1）；12 s 最长（rule3）；中文可先用 0.6–0.8 s 试。
- 积压：ring buffer 2–3 s；溢出丢弃最旧、取消 preview、reset recognizer。
- partial 频率：每 100–300 ms 一次即可；Web 端可合并渲染帧（requestAnimationFrame）避免 Vue 过度更新。

**显示**

- `displayPos = min(position + lead, position + maxLead)`；说话中 lead 1–2 个词；回读时直接跟随 position。
- 滚动按 active range 变化触发，居中；不要每个 partial 都 smooth scroll，避免抖动。

### 3.5 建议的模块拆分（Vue3 + TS）

```text
src/
├── core/
│   ├── text/normalize.ts          // NFKC、大小写、中文单字、数字
│   ├── text/pinyin.ts             // 汉字→无声调拼音；同音相似度
│   ├── script/tokenize.ts         // token/weight/anchor/lineIndex
│   ├── match/align.ts             // 带权局部对齐 DP
│   ├── match/candidates.ts        // 候选提取、strong/evidence/lead
│   ├── match/decision.ts          // follow/near/far + pending confirmation
│   ├── match/recovery.ts          // 4-gram 种子 + 两次 final
│   └── state/reading-state.ts     // committed/preview/statuses
├── asr/
│   ├── sherpa-worker.ts           // wasm worker 封装、partial/final 回调
│   └── endpoint.ts                // 端点参数/重置
├── audio/
│   ├── worklet/pcm-worklet.js
│   └── capture.ts                 // 16k、100ms、ring buffer
├── ui/
│   ├── PrompterView.vue           // token 状态渲染、滚动
│   └── useReadingSession.ts       // 组合式状态
└── workers/
    └── matcher.worker.ts          // 可选：大稿件 DP 放 Worker
```

### 3.6 主要风险与对策

| 风险 | 说明 | 对策 |
|---|---|---|
| GPL/无许可证 | Suflyor GPL-3.0；VoiceCue UNLICENSED | 只学思想，独立实现；不复制代码/测试/注释；必要时换 Apache/MIT 参考 |
| 中文同音字 | ASR 常把“在/再”“家/架”混淆 | 单字 + 拼音同音 0.85；停用字降权；上下文对齐 |
| 多音字 | 拼音表给单读音，可能误配 | 使用多读音集合或按词表消歧；至少不要因多音字判 0 |
| 重复句/口头禅 | 同句多次出现，容易跳错 | anchor + lead + pending 确认；必要时两次 final |
| 长稿件性能 | 全稿 DP × 高频 partial | 两级：局部窗口快匹配 + 远跳时才全稿/种子索引；matcher 放 Worker |
| wasm 解码慢 | 100 ms chunk 追不上 | ring buffer 限长、丢旧帧、reset；不要无限排队 |
| 端点延迟 | 0.8 s 才 final，跟随显慢 | partial 驱动 preview；final 只做 commit |
| iPad Safari | AudioWorklet/16k context 兼容性 | 真机验证；fallback 到 ScriptProcessor 或 48k + wasm 重采样 |
| 模型体积 | 双语模型 ~47.5 MB；纯中文 ~24 MB | 纯中文场景用 zh 14M；按需缓存/分包 |
| 法律风险 | 直接复制参考实现 | 建立“设计借鉴记录”，保留独立实现证据 |

### 3.7 一句话结论

**Suflyor 提供“怎么在已知文稿里稳健定位”的算法骨架；VoiceCue 提供“怎么在流式 ASR 的不确定输出上安全提交/恢复”的状态机。Web 端应把两者结合：Suflyor 的带权全稿局部对齐 + 三档移动/二次确认，叠加 VoiceCue 的 committed/preview、fresh evidence、两次 final 重定位和有界音频恢复；代码全部独立实现，避免 GPL/UNLICENSED 复制风险。**
