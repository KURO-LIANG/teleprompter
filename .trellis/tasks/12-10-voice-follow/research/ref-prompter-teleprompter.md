# 参考项目调研：prompter（Python/Web）与 Teleprompter（sherpa-onnx zipformer）

> 调研日期：2026-12-13
> 调研方式：浅克隆源码逐行走读；未运行被测项目（本机缺少其 Python 依赖），所有行为结论均来自源码与仓库内测试的断言。本机没有 `gh` CLI，GitHub 核查改用 GitHub REST API + WebFetch。
> 路径缩写：`P=/tmp/voice-follow-research/prompter`，`A=/tmp/voice-follow-research/voice-teleprompter-android`，`V=/tmp/voice-follow-research/VoiceCue`，`T=/Users/liangqing/Documents/project/teleprompter`。
> Android 文件简写：`ScriptTracker.kt` = `A/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt`；`SherpaAsr.kt` = `A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt`；`SessionEngine.kt` = `A/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt`；`PrompterView.kt` = `A/app/src/main/java/com/olerast/suflyor/overlay/PrompterView.kt`；`ScriptModel.kt` = `A/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt`；`TextNorm.kt` = `A/app/src/main/java/com/olerast/suflyor/script/TextNorm.kt`；`SpeechLang.kt` = `A/app/src/main/java/com/olerast/suflyor/script/SpeechLang.kt`。
> 结论标注：源码事实；`[推断]` 表示由代码行为推导、未实测。

## 结论摘要

1. prompter 的核心不是"更准的模糊匹配"，而是**三层位置分离**：ASR 两遍一致性确认出 `confirmed words` → matcher 只根据确认词推进 `cursor`（唯一事实源）→ Web 端用 `wps` 外推和未确认尾词 `soft cursor` 生成 `displayIdx` 预测位置。预测永远不写回 matcher（`P/prompter/asr.py:153-183`、`P/prompter/matcher.py:183-219`、`P/web/index.html:602-645`）。
2. ASR 确认规则是"**同一词在连续两次 6 s 重转写中出现，文本相同且起始时间差 <0.4 s，且词尾距窗口边缘 >0.30 s**"；确认是前缀式的，遇到第一个不一致立即停止。未确认的尾部只用于滚动，不用于命令、锚点或状态（`P/prompter/asr.py:153-163`、`P/prompter/asr.py:185-189`）。
3. matcher 的滑动窗口是 **cursor 后 30 词、前 45 词**，取最近 5 个确认词做"尾对齐"，逐词 `rapidfuzz.fuzz.ratio`，要求平均分 ≥0.72 且至少 3 个词 ≥0.80；距离超过 12 词时阈值加 0.10。它没有词权重、没有全稿重扫，跳远能力有限（`P/prompter/matcher.py:11-19`、`P/prompter/matcher.py:228-259`）。
4. 另有两条专门路径：**回读检测**（只向后、3 词每个 ≥0.85/平均 ≥0.90；停顿后放宽到 2 个长词、每个 ≥0.88/平均 ≥0.92 且要求唯一）和 **probe 预测**（只用未确认尾词，前向最多 20 词，推进量不超过"实际听到的词数+2"）（`P/prompter/matcher.py:261-302`、`P/prompter/matcher.py:183-219`）。
5. 滚动是"**按行目标 + 临界阻尼弹簧**"：目标位置量化到当前词所在行的行首，弹簧 `smoothDamp` 用持久速度平滑过渡；时间常数随距离从 0.35 s 连续降到 0.13 s，远跳快、近落轻。确认位置附近最多外推 2 词，未确认 soft 最多外推 8 词，静音 >0.8 s 时回落到确认位置（`P/web/index.html:566-599`、`P/web/index.html:612-645`）。
6. `lihogloglo/Teleprompter` 已不可访问：GitHub 页面 404、该用户 11 个公开仓库中无此项目、全站搜索无结果、Wayback 无快照。替代调研选了 `olerast67/voice-teleprompter-android`（Suflyor，sherpa-onnx streaming Zipformer + 全稿加权 DP + 明确的脱稿保持/重锚机制）与 `zms618/VoiceCue`（TypeScript 匹配核心，最接近 Web 目标，但代码 UNLICENSED 不可复用）。

---

## 一、prompter

### 1. 技术架构与数据流

**仓库事实**：`P` 是 Guilherme Dalleprane 的本地语音提词器，浅克隆 HEAD 为 `0acc793`（2026-07-24）。`pyproject.toml:4-5` 描述为 "Local voice-following teleprompter — faster-whisper on GPU, web view over LAN"，许可证 `GPL-3.0-or-later`。

组件与职责：

| 文件 | 职责 | 关键入口 |
|---|---|---|
| `P/prompter/audio.py` | WASAPI 共享采集、原生采样率转 16 kHz、30 s 环形缓冲、电平/削顶统计 | `MicCapture`（`audio.py:25-191`） |
| `P/prompter/asr.py` | faster-whisper 滑动窗口重转写、两遍一致性确认、未确认尾部回调 | `StreamingASR`（`asr.py:58-189`） |
| `P/prompter/matcher.py` | 确认词尾对齐、回读检测、预测探针、语速估计 | `ScriptMatcher`（`matcher.py:53-317`） |
| `P/prompter/main.py` | FastAPI/WebSocket 服务、Hub 状态、语音命令分发、录制标记 | `Hub`（`main.py:32-260`） |
| `P/web/index.html` | 单页提词视图：分词渲染、预测外推、弹簧滚动、手势重锚 | `loop()`（`index.html:601-649`） |
| `P/prompter/commands.py` | 唤醒词后的命令语法；命令词在进入 matcher 前被消费 | `CommandDetector`（`commands.py:16-151`） |

数据流（一次确认词到达）：

```text
麦克风 (48k/44.1k 原生, WASAPI shared)
  └─ audio.py 回调: 单声道化 → soxr 重采样到 16k → 环形缓冲 + 绝对样本计数
       └─ asr.py 每 0.12s: 取最近 6.0s → faster-whisper (word_timestamps)
            ├─ 去掉窗口尾部 0.30s（可能被改写）
            ├─ 与上一遍结果做前缀一致性比较
            │    └─ 确认词 → on_words() → main.py:146-149 线程安全投递
            └─ 确认前缀之后的词 → on_soft() → main.py:151-166 只广播 soft cursor
                 └─ matcher.feed(确认词): 更新 cursor / state / wps
                      └─ WebSocket {"type":"pos"} → Web cursor（确认位置）
                 └─ matcher.probe(soft 词): 返回推测位置，不改 cursor
                      └─ WebSocket {"type":"soft"} → Web softIdx（仅滚动）
```

这个链路的三个关键设计决定：

1. **ASR 线程与事件循环解耦**：ASR 在自己的线程里跑，通过 `loop.call_soon_threadsafe` 把确认词投递到 FastAPI 事件循环（`P/prompter/main.py:145-154`）。matcher 只在事件循环线程被调用，避免锁。
2. **命令词先消费**：`CommandDetector.feed` 返回 `(actions, remaining_words)`，被命令消费的词不会进入 matcher（`P/prompter/main.py:174-183`、`P/prompter/commands.py:1-24`）。否则"prompter, volta"会污染匹配。
3. **手动 seek 后的"宽限期"**：`ignore_before` 记录 seek 时刻的音频时钟，之后到达的、语音时间早于该点的识别结果全部丢弃（`P/prompter/main.py:50-54`、`P/prompter/main.py:141-143`、`P/prompter/main.py:160-162`、`P/prompter/main.py:171-172`）。这解决"用户刚拖回上一段，1 秒前说的话才到达并立刻把位置又拉走"的经典问题。

### 2. matcher.py 详解（滑动窗口/评分/确认机制，伪代码级）

#### 2.1 常量与数据模型

`P/prompter/matcher.py:11-19`：

| 常量 | 值 | 含义 |
|---|---:|---|
| `BACK_WINDOW` | 30 | 搜索窗口向后 30 词 |
| `FWD_WINDOW` | 45 | 搜索窗口向前 45 词 |
| `TAIL` | 5 | 用最近 5 个确认词做尾对齐 |
| `MIN_AVG` | 0.72 | 接受匹配的最低平均分 |
| `MIN_GOOD` | 3 | 至少 3 个词单项 ≥0.80 |
| `JUMP_PENALTY` | 12 | 距当前位置超过 12 词视为长跳 |
| `LOST_AFTER_S` | 2.5 | 连续 2.5 s 无匹配 → `lost` |
| `RESTART_GAP_S` | 0.7 | 词间停顿 ≥0.7 s 视为"可能重来" |
| `RESTART_WINDOW_S` | 2.5 | 停顿后 2.5 s 内放宽回读判定 |

`ScriptMatcher.__init__`（`matcher.py:53-67`）持有：

- `tokens`：原文按空白切词，**与 Web 端完全相同的分词**（`matcher.py:28-30`、`web/index.html:531-552`）。
- `norm`：每个 token 归一化（NFD、小写、去重音、只留 `[a-z0-9]`）（`matcher.py:22-25`）。
- `sent_starts` / `para_starts`：句首/段首 token 下标，供"上一句/上一段"命令使用（`matcher.py:36-50`）。
- `cursor`：**下一个待说词的 index**，这是唯一确认位置。
- `heard`：`deque(maxlen=8)`，元素 `(归一化词, 音频结束时间)`。只保留最近 8 个确认词，防止旧历史污染。
- `state`：`tracking | lost | silence`。
- `_restart_until`：停顿触发的"激进回读"窗口截止音频时间。

#### 2.2 `feed()`：确认词入口

`P/prompter/matcher.py:69-91`：

```text
feed(words):                       # words 是本轮新确认的 HeardWord 列表
  if words 非空:
      if 之前听过 and words[0].start - 上一个词.end >= 0.7s:
          _restart_until = words[0].start + 2.5s
      更新 _last_heard_end = words[-1].end
      _now_audio = words[-1].end
  for w in words:
      n = normalize(w.text)
      if n: heard.append((n, w.end))       # 最多 8 个
  matched = _try_match()
  if matched:
      last_match_at = monotonic(); state = "tracking"
  elif monotonic() - last_match_at > 2.5s:
      state = "lost"
  return {type:"pos", cursor, wps, state}
```

注意 `state` 只有"有匹配/超时"两态；`silence` 是初始值，代码里没有专门的静音计时器。`lost` 只影响 UI 提示，**不影响 cursor**：即使 `lost`，位置也冻结在原地，等下一批确认词来重新匹配。

#### 2.3 `_match_continuation()`：主滑动窗口

`P/prompter/matcher.py:228-259`。这是最核心的函数，伪代码如下：

```text
_match_continuation():
  tail = heard 中最近 5 个词的文本
  if len(tail) < 3: return False

  lo = max(len(tail)-1, cursor - 30)
  hi = min(len(norm)-1, cursor + 45)
  best_j = -1; best_score = 0

  for j in lo..hi:                       # j = 假设"最后一个 heard 词"对齐到的稿件词
      scores = []
      for k, heard_word in enumerate(reversed(tail)):   # k=0 是最新词
          sj = j - k
          if sj < 0 or norm[sj] 为空:
              scores.append(0.0)
          else:
              scores.append(fuzz.ratio(heard_word, norm[sj]) / 100.0)
      avg = mean(scores)
      good = count(s >= 0.80 for s in scores)
      if good < 3: continue              # 至少 3 个词强匹配
      dist = abs(j - (cursor - 1))       # cursor-1 是"最后已说词"
      need = 0.72 + (0.10 if dist > 12 else 0.0)
      if avg >= need and avg > best_score:
          best_j = j; best_score = avg

  if best_j < 0: return False
  _accept(best_j)
  return True
```

要点：

- **尾对齐而非子序列对齐**：heard 的 5 个词必须按顺序结束在稿件词 `j` 上；它不容忍 heard 中间多词/少词。容忍度来自"只取最近 5 个词"和阈值，而不是 DP 的 gap。
- **窗口是相对 cursor 的固定 ±**：不是全文搜索，也不是按语速动态伸缩。向前最多 45 词，向后最多 30 词。超过这个范围的跳段无法被 `_match_continuation` 找回。
- **评分是平均相似度，不是加权**：所有词等权；`good` 计数只是硬门槛，不进入最终排序。`best_score` 只用于在多个候选 `j` 中取最高平均分。
- **长跳惩罚是加在阈值上的**：`dist > 12` 时要求平均分 ≥0.82，而不是从分数里减分。效果类似，但不会改变候选之间的相对排序。
- **`lo` 的下界 `len(tail)-1`** 保证 `j-k >= 0`，同时避免在稿件开头做无意义的负下标对齐。

#### 2.4 `_match_repetition()` / `_try_back_tail()`：回读检测

`P/prompter/matcher.py:261-302`：

```text
_match_repetition():
  # 常规：最近 3 个词，每个 >=0.85，平均 >=0.90
  if _try_back_tail(3, min_each=0.85, min_avg=0.90): return True

  # 停顿后的快速通道：最近 2 个词，每个 >=0.88，平均 >=0.92
  # 要求唯一（避免稿件中重复短语误锚）、每个词长度 >=4
  if _now_audio <= _restart_until:
      return _try_back_tail(2, min_each=0.88, min_avg=0.92,
                            require_unique=True, min_len=4)
  return False

_try_back_tail(k, min_each, min_avg, require_unique=False, min_len=0):
  tail = heard 最近 k 个词
  if len(tail) < k: return False
  if min_len and 任一词长度 < min_len: return False

  lo = max(k-1, cursor - 30)
  hi = cursor - 2                    # 只向后，且至少退 2 词
  hits = []
  for j in lo..hi:
      scores = 对齐 tail 到 j 的逐词相似度
      avg = mean(scores)
      if min(scores) >= min_each and avg >= min_avg:
          hits.append((avg, j))

  if not hits: return False
  hits.sort(desc)
  if require_unique and len(hits) > 1 and top1 - top2 < 0.05:
      return False                   # 稿件里同一段出现两次：等下一个词
  _accept(hits[0].j)
  return True
```

为什么需要独立于 `_match_continuation`：主路径要求 3 个词平均 ≥0.72，回读时如果只说出了 2 个词，主路径不会动；而人"说错了重来"往往只重复半句。这个检测器用**更高的单词门槛**换取**更少的词数**，并且只允许向后，避免把正常前进误判成回读。

`RESTART_GAP_S=0.7` 的停顿触发逻辑在 `feed()` 里（`matcher.py:72-76`）：如果两批确认词之间有明显停顿，就把 `_restart_until` 设为"停顿后第一个词的时间 + 2.5 s"，在这段时间内允许 2 词快速回读。这是对"人卡壳时会先停顿再重说"的经验建模。

#### 2.5 `_accept()`：接受匹配的副作用

`P/prompter/matcher.py:304-317`：

```text
_accept(j):
  moved_back = (cursor - 1) - j
  cursor = j + 1
  if moved_back > 5:                 # 后退超过 5 词 = 真正的 retake
      if on_jump: on_jump(max(0, 第 3 近词.end - 0.4), j)
      heard = heard[-3:]             # 丢掉旧历史，只留最近 3 词
```

两个细节：

- `moved_back > 5` 才触发录制标记 `on_jump`。小幅回退（≤5 词）不算 retake，避免把正常重读一个词记成剪辑点。
- 回退后只保留最近 3 个 heard 词（`matcher.py:315-317`）。原因写在注释里：跨过"卡壳点"的混合历史会让下一批词对着旧段落产生虚假跳转。

#### 2.6 `probe()`：未确认尾部的预测探针

`P/prompter/matcher.py:183-219`。这是 prompter 区别于普通提词器的关键函数：

```text
probe(texts):                        # texts = ASR 尚未确认的尾部词
  tail = normalize 每个词，去掉空串，取最后 5 个
  if len(tail) < 2: return None

  lo = cursor                        # 只向前，绝不向后
  hi = min(len(norm)-1, cursor + 20)
  max_adv = len(tail) + 2            # 最多推进"听到的词数+2"

  best_j = -1; best = 0
  for j in lo..hi:
      if j - (cursor - 1) > max_adv: break
      scores = 对齐 tail 到 j 的逐词相似度
      # 最新词是锚点：它必须强匹配，否则就是外推
      if scores[0] < 0.80: continue
      avg = mean(scores)
      good = count(s >= 0.80)
      if good >= min(2, len(tail)) and avg >= 0.70 and avg > best:
          best_j = j; best = avg

  return best_j + 1 if best_j >= 0 else None
```

四个约束共同防止"未说出的词自己往上爬"：

1. **只向前**：`lo = cursor`，不会因为 soft 尾词把位置拉回。
2. **推进上限 = 实际听到的词数 + 2**：即使 `hi` 允许 20 词，也不能超过这个量。
3. **最新词锚点 ≥0.80**：最后一个 heard 词必须落在候选 `j` 上；否则视为外推，拒绝。
4. **至少 2 个词 good、平均 ≥0.70**：比正式匹配（3 个 good、平均 ≥0.72）略松，因为它只驱动视觉，不驱动状态。

`probe` 是只读的：它把 `cursor` 作为窗口下界读取，但不写 `cursor`、`heard`、`last_match_at`。这保证"预测失败"不会污染"确认状态"。

#### 2.7 `_speed()`：语速估计

`P/prompter/matcher.py:173-181`：

```text
_speed():
  if len(heard) < 3: return 0
  ts = heard 中每个词的 end 时间
  span = ts[-1] - ts[0]
  if span <= 0.2: return 0
  return min(6.0, (len(ts)-1) / span)     # 词/秒，上限 6
```

它用最近 8 个确认词的**音频时间戳**，不是墙钟；所以暂停、UI 卡顿不会影响语速估计。上限 6 词/秒是防御性截断，防止异常值把外推拉飞。

#### 2.8 状态机与命令接口

- `status()` 返回 `{type:"pos", cursor, wps, state}`（`matcher.py:165-171`）。
- `seek(index)` 重置 cursor、清空 heard、状态设为 tracking、清掉 restart 窗口（`matcher.py:93-98`）。
- `back_sentence()` / `back_paragraph()`：回到当前句/段开头；如果已经在开头 2 词内，再往前一个边界（`matcher.py:100-122`）。
- `prev_sentence()` / `prev_paragraph()`：严格回到上一个块的开头（`matcher.py:124-144`）。
- `fwd_sentence()` / `fwd_paragraph()` / `to_end()`：向后跳（`matcher.py:146-163`）。

这些命令只被 `main.py:_exec_command` 调用（`P/prompter/main.py:216-243`），与语音命令解耦。

#### 2.9 能力边界（必须知道的限制）

1. **无词权重**：`fuzz.ratio` 对所有词一视同仁。稿件里反复出现的"我们/然后/这个"和罕见专有名词权重相同，重复段落容易误锚。Android 的 `ScriptTracker` 用 IDF 式权重解决了这一点（见第二节）。
2. **无全稿重扫**：窗口固定 ±30/45，跳过一个段落超过 45 词就找不回来；`probe` 只向前 20 词，也救不了。
3. **尾对齐不容忍中间缺词**：`_match_continuation` 要求 5 个 heard 词严格连续对齐；ASR 吞词多时会掉到 `_match_repetition` 的 3 词路径，再失败就冻结。
4. **回读窗口只有 30 词**：退到 30 词以前的重读无法被 `_try_back_tail` 找到。
5. **没有中文/拼音支持**：`normalize` 只保留 `[a-z0-9]`，中文会被清空；这个项目是葡语/英语场景（`asr.py:64` 默认 `pt`）。

这些限制不影响它作为"架构参考"的价值：它的确认/预测分离、probe 上限、回读快速通道、停顿触发都是可直接迁移的机制；匹配相似度函数需要按中文重写。

仓库自带模拟测试 `P/tests/test_matcher_sim.py:50-77` 的断言可作为行为佐证（本次未运行，仅读断言）：脱稿闲聊 3 批后 cursor 与之前相差 ≤2 且状态为 `lost`；恢复朗读后 cursor 回到 36-40 且状态回到 `tracking`；`probe` 3 词只返回 `cur+2..cur+4` 且不改变 `m.cursor`；`probe` 超出"听到词数+2"或最新词不匹配时返回 `None`。

### 3. 预测位置与确认位置分离、语速预测、平滑滚动

#### 3.1 三个位置，三条链路

| 位置 | 产生者 | 是否改变 matcher | 用途 | 代码 |
|---|---|---|---|---|
| `cursor` 确认位置 | `ScriptMatcher._accept` | 是（唯一事实源） | 语音命令、录制标记、状态、最终滚动基准 | `P/prompter/matcher.py:304-317` |
| `softIdx` 推测位置 | `ScriptMatcher.probe` | 否（只读，不改状态） | 仅 Web 滚动，允许被下一帧修正 | `P/prompter/matcher.py:183-219` |
| `displayIdx` 显示位置 | Web `loop()` | 否（客户端状态） | 实际驱动 `translateY`，含 wps 外推 | `P/web/index.html:602-645` |

服务端每次确认词都广播 `pos`，每次 soft 变化才广播 `soft`（`P/prompter/main.py:156-166`、`P/prompter/main.py:185-188`）。`soft` 消息不携带 state，也不触发命令。

#### 3.2 Web 端状态

`P/web/index.html:501-518`：

```js
let cursor = 0;          // 服务端最后确认的 cursor
let scrollVel = 0;       // 弹簧速度（跨帧持久）
let wps = 0;             // 服务端估计的语速
let lastPosAt = 0;       // 最后一次 pos 的 performance.now()
let displayIdx = 0;      // 小数显示位置（预测）
let posY = 0;            // 当前 translateY
let softIdx = 0;         // 推测 cursor
let softAt = -1e9;       // 最后一次 soft 的时间
let manual = false;      // 拖拽/滚轮中
```

#### 3.3 收到 `pos` / `soft` 时

`P/web/index.html:751-780`：

```text
on soft:
  if not auto: softIdx = msg.cursor; softAt = now
  return

on pos:
  if auto: return
  jumped = abs(msg.cursor - cursor) > 8
  cursor = msg.cursor
  wps = msg.wps or 0
  if state == tracking and wps > 0.5:
      wpsAvg = wpsAvg ? wpsAvg*0.85 + wps*0.15 : wps   # EMA
  lastPosAt = now
  paused = (state == "paused")
  if state == tracking and jumped:
      displayIdx = cursor        # 逻辑位置立即跳
      softAt = -1e9              # 丢弃过期 soft
      marker.flash()
```

`jumped > 8` 的处理很重要：**逻辑位置立即跳，视觉平滑交给弹簧**。注释明确说，之前在这里再做一次 lerp 是"双重平滑"，静音切断预测时会停在目标的 96%（`P/web/index.html:770-775`）。

#### 3.4 每帧预测（`loop`）

`P/web/index.html:602-635`：

```text
loop(now):
  dt = min(0.1, (now - lastFrame)/1000)

  if not manual and spans 非空:
    if auto:
        displayIdx += (autoWpm/60) * dt          # 固定 wpm
    elif state == tracking and not paused:
        sincePos = now - lastPosAt
        softFresh = now - softAt < 800ms

        if sincePos < 800ms or softFresh:
            # 1) 按确认语速外推，最多领先 2 词
            predicted = cursor + wps * sincePos/1000
            target = min(predicted, cursor + 2)

            # 2) soft 尾部可以更激进：最多领先 8 词
            if softFresh:
                target = max(target, min(softIdx, cursor + 8))

            # 3) 不对突发抖动回退，只有真正的大修正才回退
            if target > displayIdx or displayIdx - target > 2.5:
                displayIdx += (target - displayIdx) * min(1, dt*4)

        elif displayIdx > cursor + 0.1:
            # 静音超过 0.8s：预测必须收回确认位置
            displayIdx += (cursor - displayIdx) * min(1, dt*2)
```

数值含义：

- **外推上限 +2 词**：注释给出依据"实测延迟约 0.5 s ≈ 1.5 词"（`P/web/index.html:620-621`）。即使 `wps` 很大，也不会无限前冲。
- **soft 上限 +8 词**：soft 是 ASR 已经听到但未确认的词，比纯惯性可靠；但仍限制在 8 词，避免模型尾部幻觉把文本拉飞。
- **`sincePos < 800ms`**：确认词间隔正常时（快语速 3-4 词/秒，间隔 250-330ms）持续外推；一旦超过 800ms 没有新确认，判定为停顿。
- **`displayIdx - target > 2.5` 才回退**：正常 ASR 突发抖动（target 暂时落后）不引起视觉回退；只有真正的位置修正（>2.5 词）才回退。
- **静音回落速率 `dt*2`**：时间常数约 0.5 s，比前进速率 `dt*4`（0.25 s）慢，视觉上像"轻轻停住"而不是"弹回"。

#### 3.5 按行目标

`P/web/index.html:560-572`：

```js
function targetY() {
  const i = clamp(round(displayIdx), 0, spans.length-1);
  return readLineY() - tops[i];
}
```

- `tops[i]` 是第 i 个词的 `offsetTop`；`readLineY()` 是阅读线在视口中的 y（默认 50%）。
- **同一行的所有词共享同一个 `targetY`**：词在行内移动时目标不动，只有跨行时目标才跳一个行高。这样文本不会逐词"爬"，而是整行停在阅读线上。
- 行高 `lineH = fontSize * 1.45`（`P/web/index.html:562`），与 CSS `line-height:1.45` 一致（`P/web/index.html:88`）。

`paint()`（`P/web/index.html:574-586`）只在 `round(displayIdx)` 对应行变化时更新 class（`past/cur/future`），用 `lastPaintTop` 去重，避免每帧遍历所有 span。

#### 3.6 临界阻尼弹簧 `smoothDamp`

`P/web/index.html:588-599`：

```js
function smoothDamp(cur, target, dt, tau) {
  const omega = 2 / tau;
  const x = omega * dt;
  const decay = 1 / (1 + x + 0.48*x*x + 0.235*x*x*x);
  const change = cur - target;
  const temp = (scrollVel + omega * change) * dt;
  scrollVel = (scrollVel - omega * temp) * decay;
  return target + (change + temp) * decay;
}
```

这是 Unity `SmoothDamp` 的经典实现：临界阻尼弹簧，**不会过冲**，且 `scrollVel` 跨帧保留，所以连续目标变化时速度是连续的。相比 `pos += (target-pos)*0.15` 的一阶 lerp：

- 一阶 lerp 的速度在起步时最大、接近目标时指数衰减，长距离会显得"先快后拖"；
- 临界阻尼弹簧有加速-减速的连续速度曲线，长跳和短移都自然；
- 弹簧的 `tau` 可以随距离自适应，而 lerp 的系数固定。

#### 3.7 自适应时间常数

`P/web/index.html:640-645`：

```js
const dist = Math.abs(ty - posY);
const w = dist / (dist + lineH * 2);
posY = smoothDamp(posY, ty, dt, 0.35*(1-w) + 0.13*w);
```

- `dist=0` → `w=0` → `tau=0.35s`：接近目标时软，落点轻。
- `dist→∞` → `w→1` → `tau=0.13s`：远跳时硬，快速到位。
- `lineH*2` 是过渡尺度：距离约两行时 `w=0.5`，`tau≈0.24s`。
- 这是**连续插值**，没有"速度档位"的突变；注释明确说这是为了避免可见的 speed cap 台阶（`P/web/index.html:640-641`）。

#### 3.8 手动重锚

拖拽/滚轮（`P/web/index.html:1129-1169`）：

```text
pointerdown: 记录起点；若未拖拽且 <350ms 抬起 → 切换控制面板
pointermove: 纵向移动 >10px → manual=true, 直接改 posY（不经过弹簧）
pointerup:   if dragged: reanchor()
wheel:       manual=true, 直接改 posY；450ms 无滚轮后 reanchor()
reanchor():
  want = readLineY() - posY
  best = 距离 want 最近的 token 行
  displayIdx = cursor = best; scrollVel = 0; softAt = -1e9
  send({type:"seek", index:best})
  manual = false
```

服务端 `handle_command` 收到 `seek` 后调用 `matcher.seek`，并 `_seek_grace()` 设置 `ignore_before`（`P/prompter/main.py:337-344`）。所以手动拖拽是"**用户优先**"：立即改逻辑位置，清空预测，丢弃在途识别结果，下一批确认词再从新位置继续匹配。

### 4. asr.py / audio.py（引擎、采集、采样率处理）

#### 4.1 音频采集 `audio.py`

常量与缓冲（`P/prompter/audio.py:11-13`、`audio.py:25-44`）：

- `SAMPLE_RATE = 16000`：Whisper 输入采样率。
- `MAX_BUFFER_S = 30.0`：环形缓冲最多 30 s。
- `CLIP_LEVEL = 0.985`：块峰值超过此值判定 ADC 削顶。
- `block_ms = 50`：PortAudio 回调块 50ms。
- `total_samples`：**重采样后 16k 时钟的绝对样本数**，全链路的时间基准。
- `stats`：`deque(maxlen=600)`，每块 `(t, rms, peak)`，约 30 s，供电平校准。

回调 `_callback`（`P/prompter/audio.py:46-68`）：

```text
raw = 多声道取平均（单声道则 copy）
if tap: tap(raw.copy())              # 录音拿到重采样前的高质量原始块
rms = sqrt(mean(raw^2)); peak = max(abs(raw))
level = max(rms, level*0.75)         # 衰减保持，给 UI 电平表
peak  = max(peak, peak*0.6)
if resampler: mono = soxr.resample_chunk(raw)
加锁: buffer 追加 mono; total_samples += len(mono); 超过 30s 截断
if peak >= 0.985: clip_at = now
stats.append((now, rms, peak))
```

设备选择（`P/prompter/audio.py:81-104`）：

- 默认：先系统默认输入，再枚举所有输入，**WASAPI 优先**。
- 支持按名字匹配（如 `--device hyperx`），因为 Windows 的索引会随重启变化；名字不匹配则报错。
- 显式 `--device N` 直接用索引。

打开设备的重试策略（`P/prompter/audio.py:106-143`）：

```text
attempts = [
  (native_rate, 1),          # 原生采样率、单声道：录音质量最好
  (native_rate, native_ch),  # WDM-KS 有时强制原生声道数
  (16000, 1),                # 最后手段：ASR 能用，录音被固定在 16k
]
```

- 每次尝试都用 `sd.InputStream`，`dtype=float32`，`blocksize=rate*50ms`。
- 成功后若 `rate != 16000`，创建 `soxr.ResampleStream(rate, 16000, 1)`（`audio.py:135-139`）。soxr 是带抗混叠的高质量重采样，不是线性插值。
- Windows 且 WASAPI 时使用 `sd.WasapiSettings(auto_convert=True)`，与 DAW 的 ASIO 共存（`audio.py:112`）。
- `switch(device)` 支持运行中切换输入，`total_samples` 连续计数，ASR/标记/视图感觉不到切换（`audio.py:163-177`）。

`read_window(seconds)`（`audio.py:185-191`）：加锁复制整个缓冲（最多 30 s），返回最后 `seconds*16000` 个样本和绝对结束样本号。复制整个缓冲而不是切片，是为了避免在锁外看到半写入的数据；30 s 的 float32 约 1.9 MB，每 120ms 复制一次可接受。

#### 4.2 ASR 配置 `asr.py`

`StreamingASR` 默认参数（`P/prompter/asr.py:58-70`）：

| 参数 | 默认 | 说明 |
|---|---:|---|
| `model_size` | `large-v3-turbo`（main 传 `dropbox-dash/faster-whisper-large-v3-turbo`） | CTranslate2 模型 |
| `language` | `pt` | 巴西葡语 |
| `tick_s` | 0.12 | 每 120ms 一次 |
| `window_s` | 6.0 | 每次重转写最近 6 s |
| `tail_guard_s` | 0.30 | 窗口尾部 0.30 s 不确认 |
| `compute_type` | `float16` | CUDA；CPU 回退 `int8` |

模型加载（`asr.py:93-102`）：先试 CUDA/float16；任何异常都回退 CPU/int8。注释说明"模型加载不需要 CUDA，第一次真正转写才需要"，所以不能只在加载时判断。

预热（`asr.py:104-112`）：用 1 s 的 0.05 幅度高斯噪声跑一次 `transcribe`，强制编译 kernel；注释说新 GPU 冷启动可能 >20 s，不能让用户第一句话承担。

`_pass_once`（`asr.py:131-183`）完整流程：

```text
audio, end_sample = mic.read_window(6.0)
if len(audio) < 8000: return                 # 不足 0.5s

window_end_abs   = end_sample / 16000
window_start_abs = (end_sample - len(audio)) / 16000

segments = model.transcribe(
    audio,
    language=lang,
    beam_size=1,
    word_timestamps=True,
    condition_on_previous_text=False,
    vad_filter=True,
)
words = [HeardWord(w.word, window_start_abs+w.start, window_start_abs+w.end)
         for seg in segments for w in seg.words if w.word.strip()]

new_confirmed = []
for w in words:
    if w.end > window_end_abs - 0.30:
        break                                # 尾部可能被改写，等下一遍
    if w.start < _confirmed_until - 0.05:
        continue                             # 上一遍已经发过
    if _appeared_in_prev(w):
        new_confirmed.append(w)
    else:
        break                                # 一致性是前缀：第一个不一致就停

_prev_pass = words
if new_confirmed:
    _confirmed_until = new_confirmed[-1].end
    now_abs = mic.total_samples / 16000
    for w in new_confirmed:
        _lags.append(now_abs - w.end)        # 确认延迟统计
    if 每 25 个词:
        打印 median / p95 / min
    on_words(new_confirmed)

if on_soft:
    soft = [w for w in words if w.end > _confirmed_until]
    if soft: on_soft(soft)
```

`_appeared_in_prev`（`asr.py:185-189`）：

```text
for p in _prev_pass:
    if abs(p.start - w.start) < 0.4 and p.text.lower() == w.text.lower():
        return True
return False
```

**确认机制的本质**：

- 两次独立转写（同一段音频、窗口滑动 0.12 s）对同一个词给出相同文本和相近起始时间，才认为它不是模型的随机抖动。
- `tail_guard_s=0.30` 是"模型还可能改主意"的区域；注释说 `0.30 + 0.12 tick` 经测量中位延迟 0.63 s 仍有 headroom（`asr.py:53-55`）。
- 一致性检查是**前缀式**：`break` 而不是 `continue`。如果第 3 个词不一致，第 4 个词即使一致也不会被确认，因为前缀已经断了；下一遍从头再来。这保证确认序列不会跳过中间词。
- `_confirmed_until` 是单调推进的音频时间；`start < _confirmed_until - 0.05` 用于去重，容忍 50ms 抖动。
- `condition_on_previous_text=False` 很重要：每次窗口独立转写，避免模型把上一窗口的文本当上下文"顺"下去，也让两遍一致性更有意义。
- `vad_filter=True` 减少静音上的幻觉，但不能完全依赖；确认机制是第二道防线。

**软尾部**：`soft = words[w.end > _confirmed_until]`，包含"还没到 tail guard"和"一致性没通过"的词。它们只走 `on_soft`，不进入 matcher 的 `heard`，所以不会改变 cursor、命令或录制标记。

**延迟统计**（`asr.py:86-88`、`asr.py:167-176`）：`_lags` 记录"当前音频时钟 - 词结束时间"，每 25 个确认词打印 median/p95/min。这是调 `tail_guard`/`tick` 的客观依据，比拍脑袋调参可靠。

**容错**（`asr.py:114-129`）：单次 `_pass_once` 异常只计数，连续 5 次才重新加载模型。一个坏窗口不能把整个提词器带崩。

#### 4.3 采样率处理总结

```text
原生设备（常见 48k/44.1k）
  └─ sounddevice InputStream (float32, 50ms block)
       └─ soxr.ResampleStream(native → 16000)   # 抗混叠
            └─ 16k ring buffer (30s) + absolute sample counter
                 └─ read_window(6s) → Whisper
```

关键点：**重采样在采集回调里完成，ASR 永远只看到 16k**；绝对样本计数在重采样之后，所以 ASR 时间戳、切片、延迟统计都在同一时钟上。设备原生采样率优先，只有在设备打不开时才退到 16k 直采。

#### 4.4 已知限制

- 6 s 窗口 + 0.30 s tail guard 决定最低延迟约 0.4-0.6 s `[推断]`；注释给出 0.63 s 中位确认延迟，再低会增加尾部改写风险（`P/prompter/asr.py:53-55`）。
- 每 120ms 重转写 6 s 音频，GPU 占用不低；CPU/int8 回退可用但延迟更高。
- 没有词级置信度：只靠两遍一致性，模型系统性错误（同一错误重复出现）会被误确认。
- 没有中文：归一化只保留拉丁字母数字（`matcher.py:22-25`），中文会被清空。

### 5. Web 滚动逻辑

#### 5.1 渲染与分词

`renderScript`（`P/web/index.html:531-558`）必须与服务端 `tokenize` 完全一致：

- 按空行分段（`text.split(/\n\s*\n/)`），段内按空白切词。
- 每个词一个 `<span class="w future">`，文本为 `token + ' '`。
- `paraStarts` 记录每段第一个 token；`sentStarts` 记录段首和句末 token 的下一个 token（`SENT_END` 正则）。
- 记录每个 span 的 `offsetTop` 到 `tops`，供 `targetY` 使用。

**一致性风险**：如果服务端和 Web 端分词规则有一点点不同，`cursor` 下标就会错位。prompter 用"同一套空白切分"保证；当前目标项目也必须把 tokenization 放在共享模块，不能两端各写一套。

#### 5.2 主循环

`loop()`（`P/web/index.html:601-649`）每帧：

1. `dt = min(0.1, elapsed)`，防止切后台回来时巨大跳变。
2. 若 `manual` 为真，不自动滚动，只保留手势设置的 `posY`。
3. `auto` 模式：`displayIdx += (autoWpm/60)*dt`，固定速度。
4. 语音模式：按 3.4 的预测逻辑更新 `displayIdx`。
5. `paint()` 更新行级 class。
6. `targetY()` 取当前行目标，`smoothDamp` 更新 `posY`，写 `transform: translateY(posY)`。
7. 每 300ms 更新剩余时间和进度条。

#### 5.3 为什么用 `translateY` 而不是 `scrollTop`

- `transform` 不触发布局/重绘，只走合成层；`will-change: transform` 进一步提示浏览器（`P/web/index.html:85`）。
- `scrollTop` 会触发滚动事件、可能与浏览器原生滚动/回弹冲突；`translateY` 完全可控。
- 弹簧需要每帧写一个连续值，`transform` 是最便宜的。

#### 5.4 行级高亮而非词级

`paint()` 用 `tops[k]` 与当前行 `curTop` 比较：

```text
t < curTop - 2      → past（已读，变暗）
|t - curTop| <= 2   → cur（当前行，高亮）
else                → future
```

同一行的所有词共享同一个 `curTop`，所以整行一起变色。这是有意的：Suflyor 的同类注释明确说词级高亮在 ~0.5 s 识别延迟下会显得"落后于声音"（`A/app/src/main/java/com/olerast/suflyor/overlay/PrompterView.kt:28-33`）。行级高亮对观众更稳，对提词者足够指示位置。

#### 5.5 自动滚动模式

`auto` 模式（`P/web/index.html:607-611`、`P/web/index.html:856-883`）是排练/无麦克风时的固定 wpm 滚动：

- `autoWpm` 默认 140，滑块 60-220（`P/web/index.html:292`）。
- 关闭 auto 时，`cursor = round(displayIdx)`，把当前位置交还给语音跟随（`P/web/index.html:866-868`）。
- auto 模式下忽略 `pos`/`soft`（`P/web/index.html:756`），避免语音和定时器打架。

#### 5.6 其他工程细节

- **Wake Lock**：`navigator.wakeLock.request('screen')`，可见性恢复时重新申请（`P/web/index.html:1061-1071`）。
- **全屏**：进入全屏可能被浏览器要求用户手势；prompter 用"待处理全屏"标志，下一次点击时进入（`P/web/index.html:1038-1054`）。
- **镜像**：`mirrorX/mirrorY` 用 CSS `scale(-1,-1)`；手势坐标在镜像时反向映射（`P/web/index.html:1025-1036`、`P/web/index.html:1149`、`P/web/index.html:1165`）。
- **偏好持久化**：字体、阅读线、宽度、wpm 存 `localStorage`（`P/web/index.html:1102-1107`）。
- **脚本热更新**：`watch_scripts` 每 2 s 扫描文件 mtime，变化时广播 `scripts_changed`；Web 重新加载脚本并尽量保持阅读位置（`P/prompter/main.py:402-416`、`P/web/index.html:805-818`）。

### 6. 许可证与商业使用限制

**prompter 本体**：

- `P/pyproject.toml:5`：`license = "GPL-3.0-or-later"`。
- `P/README.md:181-185`：明确 "GNU GPL v3.0 or later"，允许使用、研究、修改、再分发，但衍生作品必须保持同一许可证。
- `P/LICENSE` 是完整的 GNU GPL v3 文本（674 行）。

**商业使用的边界（概括，不构成法律意见）**：

1. GPLv3 **允许商业使用和售卖**，不禁止收费；但如果你分发修改后的版本，必须按 GPLv3 提供对应源码（`LICENSE:197-285` 的 convey 条款），并保留版权/许可证声明，不能附加额外限制。
2. GPLv3 没有 AGPL 的"网络交互即触发"条款；`LICENSE:96-101` 明确"仅通过计算机网络与用户交互、不传输副本"不算 conveying。但**把 Web 前端的 JS/HTML 发给浏览器本身就是传输副本**，很可能构成 conveying；如果只是内部局域网自用，通常不涉及对外分发。把 prompter 改成商业 SaaS 并向客户提供网页时，应默认需要履行源码义务，除非法律意见另有结论。
3. 把 prompter 代码并入闭源商业产品并分发，与 GPLv3 不兼容。
4. 依赖与模型的许可证：README 与 `P/prompter/main.py:435-438` 说明 large-v3-turbo 权重是 OpenAI turbo 转 CTranslate2（MIT）；其余依赖（faster-whisper、rapidfuzz、soxr、sounddevice、FastAPI 等）有各自许可证，商用前应逐一核对，本调研未做完整 SBOM。**但 prompter 整体作为衍生作品仍是 GPLv3**，不能因为依赖宽松就忽略本体 copyleft。

**结论**：prompter 适合作为"架构与算法参考"或 GPL 兼容的开源项目底座；不适合直接复制进闭源商业产品。若只借鉴思路（确认/预测分离、probe 上限、弹簧滚动），不受 GPL 源码复制约束，但具体代码不能照搬。

### 7. 可借鉴设计清单（按价值排序）

| 优先级 | 机制 | 价值 | 迁移难度 | 代码依据 |
|---|---|---|---|---|
| P0 | **确认/预测三层分离**：confirmed cursor、soft probe、display 外推互不写回 | 消除"预测把确认位置带偏"的根本问题；延迟感显著下降 | 中 | `P/prompter/asr.py:153-183`、`P/prompter/matcher.py:183-219`、`P/web/index.html:602-645` |
| P0 | **ASR 两遍一致性 + 尾部 guard + 前缀确认** | 把"模型改主意"挡在状态机之外；比单遍 partial 稳得多 | 中 | `P/prompter/asr.py:153-163`、`P/prompter/asr.py:185-189` |
| P0 | **probe 的四重上限**：只向前、+20 窗口、推进≤听到词数+2、最新词≥0.80 | 未说出的词不会自己往上爬；soft 再错也只影响视觉 | 低 | `P/prompter/matcher.py:183-219` |
| P1 | **回读专用快速通道 + 停顿触发** | 2 个词就能回退，比等 3 个词快约 0.5 s；停顿后更敏感 | 低 | `P/prompter/matcher.py:261-302`、`P/prompter/matcher.py:69-76` |
| P1 | **长跳阈值惩罚**：距离>12 词时平均分要求 +0.10 | 低成本抑制远距离误跳 | 低 | `P/prompter/matcher.py:250-254` |
| P1 | **按行目标 + 临界阻尼弹簧 + 自适应 tau** | 滚动是功能不是装饰；远跳快、近落轻、无过冲 | 中 | `P/web/index.html:588-599`、`P/web/index.html:640-645` |
| P1 | **静音 0.8 s 收回预测** | 卡壳时文本不会继续前冲，减少回退距离 | 低 | `P/web/index.html:612-634` |
| P2 | **手动 seek 的 ignore_before 宽限期** | 拖拽后不被在途 ASR 结果拉走 | 低 | `P/prompter/main.py:50-54`、`P/prompter/main.py:141-143` |
| P2 | **命令词先消费** | 语音命令不污染 matcher | 低 | `P/prompter/main.py:174-183` |
| P2 | **确认延迟 median/p95 日志** | 用数据调 tail guard/tick，而不是拍脑袋 | 低 | `P/prompter/asr.py:167-176` |

**不建议照搬的部分**：

- `fuzz.ratio` 的逐词等权评分：中文同音字/近音字会被判为完全不同，必须换成拼音/字级相似度。
- 固定 ±30/45 窗口：中文播报稿跳段更常见，且全文 DP 在 Web 上成本可控（见第三节）。
- `normalize` 只保留 `[a-z0-9]`：中文会被清空。
- 6 s/120ms 的 faster-whisper 重转写：Web 端用 sherpa streaming，不需要也不应该每次重转 6 s。

---

## 二、Teleprompter（404）与等价实现

### 1. 404 核查结论

对 `lihogloglo/Teleprompter` 做了以下核查（2026-12-13）：

| 检查 | 结果 |
|---|---|
| `https://github.com/lihogloglo/Teleprompter` | HTTP 404 |
| `https://api.github.com/users/lihogloglo/repos?per_page=100` | 11 个公开仓库，无 Teleprompter（仓库名：cellular-automata-granular-audio-engine、delirium-physics-no-game、godotwind、Just-rest、lihogloglo.github.io、Obsidian-colors、Obsidian-headings、ObsidianMinimap、Open-Piano-Training、openmw-dev、Timecode-obsidian） |
| `https://api.github.com/search/repositories?q=user:lihogloglo+teleprompter` | `total_count: 0` |
| `https://api.github.com/search/repositories?q=teleprompter+sherpa-onnx` | 15 个结果，无 lihogloglo |
| `https://api.github.com/search/repositories?q=teleprompter+zipformer` | 0 个结果 |
| `https://api.github.com/search/issues?q=%22lihogloglo%2FTeleprompter%22` | 0 个结果 |
| Wayback `archive.org/wayback/available?url=github.com/lihogloglo/Teleprompter` | 无快照 |

**结论**：该仓库当前不可访问，且没有公开镜像/快照可查。GitHub 仓库 URL 大小写不敏感，`Teleprompter`/`teleprompter` 变体均落到同一 404；用户仓库列表和全站搜索也无结果。因此无法核对其 Sherpa-ONNX 配置、模糊匹配算法、脱稿冻结机制和许可证；下文不再对原仓库做任何事实断言。

| 原调研要点 | 核查结果 |
|---|---|
| Sherpa-ONNX Zipformer 模型/配置 | 无法核实（仓库 404，无快照） |
| 文稿模糊匹配算法 | 无法核实 |
| 脱稿冻结与恢复跟读机制 | 无法核实 |
| 许可证 | 无法核实 |

替代项目选择标准：必须实际使用 sherpa-onnx streaming Zipformer、做"已知文稿跟随"、最好有明确的脱稿/重锚机制、许可证可查。最终选择：

1. **`olerast67/voice-teleprompter-android`（Suflyor，v0.23）**：Kotlin/Android，内置 sherpa-onnx 1.13.8，14 种语言，带完整的全稿加权 DP 跟踪器和量化指标；结构与原目标最接近（sherpa + 提词跟随 + 冻结/重锚），作为主要替代。
2. **`zms618/VoiceCue`**：Electron/React/TypeScript，sherpa-onnx Python worker + 纯 TS 匹配核心；最接近"Web 提词器"目标架构，但代码 UNLICENSED，只能参考设计，不能复用。作为次要对照。

### 2. 替代 A：Suflyor（olerast67/voice-teleprompter-android）

**快照**：`A` 浅克隆 HEAD `c67cd93`（2026-12-12），`versionName = "0.23"`（`A/app/build.gradle.kts:32-33`）。GPL-3.0。

#### 2.1 技术架构与数据流

```text
AudioRecord (48 kHz 默认, mono, 100 ms chunk)
  └─ SherpaAsr.accept()
       ├─ OnlineStream.acceptWaveform(samples, 48000)   # sherpa 内部重采样到 16k
       ├─ while isReady: decode
       ├─ getResult().text（累积文本）
       ├─ isEndpoint → reset + AsrUpdate(text, final=true)
       └─ 文本变化 → AsrUpdate(text, final=false)
            └─ SessionEngine.onAsr()
                 ├─ SpeechLang.words() 归一化/去填充词
                 ├─ finalWords 历史（最多 lang.history=16）+ partialWords
                 ├─ ScriptTracker.onHypothesis(finalWords + partialWords)
                 └─ displayPos = max(displayPos, pos + lead)  # 视觉 lead
                      └─ PrompterView.setProgress(nextToken) → 行级高亮 + 指数平滑滚动
```

关键文件：

| 文件 | 职责 |
|---|---|
| `A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt` | sherpa-onnx 配置、流式解码、热词 |
| `A/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt` | 全稿加权 DP、候选评分、跳跃决策 |
| `A/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt` | 音频/ASR/tracker 编排、lead、epoch、静音回退 |
| `A/app/src/main/java/com/olerast/suflyor/overlay/PrompterView.kt` | 行级目标、指数平滑、手势 |
| `A/app/src/main/java/com/olerast/suflyor/script/ScriptModel.kt` | token 化、权重、锚点、热词候选 |

#### 2.2 Sherpa-ONNX Zipformer 使用方式

配置在 `A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:122-147`：

```kotlin
OnlineRecognizerConfig(
  featConfig = FeatureConfig(sampleRate = 16000, featureDim = 80),
  modelConfig = OnlineModelConfig(
    transducer = OnlineTransducerModelConfig(
      encoder = "$dir/encoder.int8.onnx",
      decoder = "$dir/decoder.onnx",
      joiner  = "$dir/joiner.int8.onnx",
    ),
    tokens = "$dir/tokens.txt",
    numThreads = 2,
    provider = "cpu",
    modelType = "zipformer2",
    modelingUnit = if (bpe) "bpe" else "",
    bpeVocab = if (bpe) "$dir/bpe.vocab" else "",
  ),
  endpointConfig = EndpointConfig(
    rule1 = EndpointRule(false, 2.0f, 0.0f),
    rule2 = EndpointRule(true, 0.8f, 0.0f),
    rule3 = EndpointRule(false, 0.0f, 12.0f),
  ),
  enableEndpoint = true,
  decodingMethod = if (bpe) "modified_beam_search" else "greedy_search",
  maxActivePaths = 4,
  hotwordsScore = 1.5f,
)
```

要点：

- **模型结构**：流式 Zipformer2 transducer，encoder/joiner 用 int8，decoder 用 fp32；`tokens.txt` 必选；`modelType="zipformer2"`。
- **采样率**：特征配置固定 16 kHz/80 维；`accept()` 收到的 48 kHz 块由 sherpa 内部重采样（`SherpaAsr.kt:54`）。
- **端点**：rule2 在 0.8 s 尾随静音后切句（注释 `SherpaAsr.kt:137`）；rule3 在 12 s 强制切句；rule1 是 2 s 尾随静音的宽松规则（不要求非静音）。端点后 `recognizer.reset(stream)`，返回 `isFinal=true`（`SherpaAsr.kt:58-62`）。
- **解码**：无 BPE 词表时 `greedy_search`；有 BPE 且开启热词时 `modified_beam_search`，`maxActivePaths=4`，`hotwordsScore=1.5`。
- **热词**：`setBiasWords` 把稿件中 `weight >= 1` 的实词（去停用词、数字、重复）传给识别器；`hotwordList` 再按语言/BPE 词表过滤，最多 1500 个，`/` 分隔（`SherpaAsr.kt:69-82`、`SherpaAsr.kt:222-240`、`ScriptModel.kt:60-85`）。热词变化时下一次 `accept` 重建 stream（`SherpaAsr.kt:46-53`）。
- **模型清单**：内置俄语 `Zipformer ru small int8`（内置模型约 28 MB，语音包约 23 MB）、英语 `LibriSpeech 2023-06-26`（~73 MB）、土耳其语 `seda-v0.2-tiny`（~7 MB）；其余语言是下载的 speech pack（Kroko 等，27-253 MB），配置在 `A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:105-110`、`A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:157-209`，模型来源与体积见 `A/docs/speech-models.md:1-14`。
- **流式行为**：`getResult` 返回**累积文本**，不是增量；`lastText` 去重，只有文本变化才发 partial（`SherpaAsr.kt:56-65`）。这一点对 Web/sherpa wasm 同样成立。

#### 2.3 文稿匹配算法（ScriptTracker，伪代码级）

这是本调研中比 prompter 更成熟的部分：**全稿 DP + 词权重 + 候选终点惩罚 + 移动成本 + 两级跳跃确认**。

**2.3.1 Token 与权重**

`A/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:25-50`、`ScriptModel.kt:114-127`、`TextNorm.kt:51-58`：

- `spokenIdx`：只保留 `spoken=true` 的 token（标题、`[舞台指示]` 不参与匹配）。
- `words[j]`：归一化后的词/字。
- `weights[j]`：先由语言规则给基础权重：
  - 数字 → 0（透明，不参与匹配）
  - 停用词 → 0.2
  - 长度 ≤2 → 0.3
  - 长度 =3 → 0.6
  - 拉丁外来词 → 0.5
  - 其他 → 1.0
- 再做 IDF 式稀有度加权（`ScriptTracker.kt:77-83`）：

```text
stems = words.map(lang.stem)
df = stems 的频次表
weight[j] = base[j] * (0.35 + 0.65 / df[stems[j]])
```

含义：同一个词在稿件里出现 1 次 → 权重 ×1.0；出现 2 次 → ×0.675；出现 10 次 → ×0.415。**罕见词证明位置，常用词几乎不证明**。这直接解决 prompter "所有词等权"的缺陷。

- `anchors[j]`：行首/句末/段首等"读者可能重读或跳转"的位置（`ScriptModel.kt:168-180`）。
- `lineIndex[j]`：到该位置为止经过的锚点数，用于"距离几行"。
- `weightedBefore[j]`：到该位置为止的信息词数，用于"距离几个信息词"；数字不算距离（`ScriptTracker.kt:44-46`、`ScriptTracker.kt:208-211`）。

**2.3.2 对齐 DP**

`align(hyp)`（`ScriptTracker.kt:230-352`）对**整篇稿件**做局部对齐，而不是固定窗口。伪代码：

```text
align(hyp):                       # hyp = 最近 8 个归一化词（去填充词）
  m = len(hyp); w = len(words)
  sim[i][v] = similarity(hyp[i], vocab[v])   # 按不同词缓存，避免重复算
  lastMayBePrefix = lang.canBePrefix(hyp[m-1])

  prev = 全 0 行; cur = 全 0 行
  rowPrevLast = 空

  for i in 1..m:
    word = hyp[i-1]
    cur.clearCell(0)
    for j in 1..w:
      sj = j-1
      weight = weights[sj]
      if weight == 0:
          cur.copyCell(j-1, j)        # 数字透明：继承左边；并清空 ends/prefix
          continue

      sim = sim[i][vocabId[sj]]
      isMatch  = sim >= 0.72
      isStrong = isMatch
      if not isMatch and i == m and lastMayBePrefix and isSpokenPrefix(word, words[sj]):
          isMatch = true; isStrong = false; sim = 0.75; weight *= 0.5

      # 允许"漏一个稿件词 + 多一个识别词"同时发生，但两种 gap 都不能超过 2
      mismatchAllowed = prev.scriptGap[j-1] < 2 and prev.hypGap[j-1] < 2
      diag = if isMatch: prev.h[j-1] + weight*(1+sim)
             elif mismatchAllowed: prev.h[j-1] - 0.7
             else: 0

      up   = if prev.hypGap[j] < 2: prev.h[j] - 0.6 else 0
      left = if cur.scriptGap[j-1] < 2: cur.h[j-1] - 0.35*max(weight,0.1) else 0

      取 diag/up/left 最大者，记录：
        h[j]        路径分数
        strong[j]   强匹配词数
        ev[j]       证据和（weight*sim）
        ends[j]     该路径是否以匹配结尾
        start[j]    路径起点
        scriptGap/hypGap  连续漏词/多词数
        prefix[j]   最后词是否只是前缀

    if i == m-1: rowPrevLast = copy(cur)
    swap(prev, cur)

  # 候选：路径必须结束在"最后一个词"或"倒数第二个词"
  for j in 1..w:
    best = 0; bestRow = null
    if m >= 2 and rowPrevLast.ends[j]:
        s = rowPrevLast.h[j] - 0.4       # 倒数第二词结束，惩罚 0.4
        if s > best: best = s; bestRow = rowPrevLast
    if prev.ends[j] and prev.h[j] > best:
        best = prev.h[j]; bestRow = prev
    if bestRow: out.append(Candidate(end=j-1, score=best, ...))
```

关键设计：

- **全稿扫描**：没有 `cursor ± window` 限制，所以可以从任意位置重新锚定。这是它比 prompter 强的地方，也是"脱稿后恢复"的基础。
- **词权重进入分数**：`weight*(1+sim)` 让罕见词的高相似匹配贡献远大于停用词；`ev` 是加权证据和，不是简单计数。
- **数字透明**：`weight=0` 的 token 直接 `copyCell`，所以 "в 2025 году" 仍然是一段连续路径，不会因为数字无法匹配而断开。
- **gap 上限 2**：`scriptGap`（漏掉的稿件词）和 `hypGap`（多出的识别词）各自最多连续 2 个；超过就截断路径，防止旧正确文本"泄漏"到远处一个常见词的匹配上。
- **末尾前缀匹配**：只对最后一个 heard 词允许"前缀"（如听到"вз"、稿件是"взгляни"），相似度记 0.75、权重减半、不算 strong。这利用了"最后一个词可能还没说完"的事实。
- **候选终点惩罚 0.4**：允许路径结束在倒数第二个 heard 词，因为最后一个词可能是 ASR 尾部噪声；但要比结束在最后一个词多付 0.4 分。

**2.3.3 决策：跟随 / 近跳 / 远跳**

`onHypothesis`（`ScriptTracker.kt:131-176`）：

```text
onHypothesis(hypothesis):
  heard = 去空、去填充词、去软填充词（若不在稿件词表）
  hyp = lang.prepareHypothesis(heard, vocab, scriptHasDigits, chains)
         .takeLast(lang.tail=8)
  if hyp 为空 or hyp == lastHyp or 稿件为空: return noMove("no new words")
  lastHyp = hyp

  candidates = align(hyp)
  if 空: return noMove("no match")
  best = candidates.maxBy(net)
  target = best.end + 1
  delta = wordDelta(target)          # 以信息词计的距离，数字不算

  # A. 正常跟随：向前 0..3 个信息词
  if delta in 0..3:
      if best.score < 0.6: return noMove("weak follow")
      pendingTarget = -1
      return move(target, best, "follow")

  # B. 近跳：2 行 / 30 词以内，从锚点开始
  rival = candidates.filter(end 距 best.end > 3).maxOf(net) or 0
  lead = net(best) - rival

  if isNear(best):                   # |行差| <= 2 且 |词差| <= 30
      anchored = startsAtAnchor(best)
      quick = anchored and best.evidence >= 0.9 and lead >= 0.4
              and (best.strong >= 2 or (best.strong >= 1 and best.endsWithPrefix))
      solid = best.strong >= 3 and best.evidence >= 0.9 and lead >= 0.4
      if quick or solid:
          pendingTarget = -1
          return move(target, best, delta < 0 ? "back (retake)" : "jump ahead")

  # C. 远跳：3 个强词、证据 >=1.4、领先 >=0.6
  strong = best.strong >= 3 and best.evidence >= 1.4 and lead >= 0.6
  if not strong: return noMove("weak jump ...")

  confirmed = pendingTarget >= 0 and target - pendingTarget in 0..2
  pendingTarget = target
  if not confirmed and best.evidence < 3.2:
      return noMove("jump pending confirmation")
  pendingTarget = -1
  return move(target, best, delta < 0 ? "back (retake)" : "jump ahead")
```

`net(c)`（`ScriptTracker.kt:187-198`）是"匹配分 - 移动成本"：

```text
delta = wordDelta(c.end+1)
cost =
  delta in 0..3                 → 0
  isNear(c) and startsAtAnchor(c) → 0.3
  delta in -3..-1               → 0.9
  delta < 0                     → 1.0
  delta <= 12                   → 0.6
  else                          → 1.2
return c.score - cost
```

这套决策的直观解释：

- **正常跟读**：向前 0-3 个信息词，分数 ≥0.6 就接受；门槛低，因为窗口很小、连续性由上一位置保证。
- **近跳**：重读上一行、跳到下一行，允许 2 个强词（如果从行首开始），否则 3 个强词；要求领先第二名 0.4，避免重复行。
- **远跳**：必须 3 个强词、加权证据 ≥1.4、领先 ≥0.6；除非证据 ≥3.2，否则**同一目标必须在下一批结果中再次出现**（`pendingTarget`）才执行。这是"防误锚"的核心：一次强匹配可能是重复段落，两次同一目标才可信。
- **移动成本**：向后 1-3 词成本 0.9，向后更远 1.0；向前 ≤12 词 0.6，更远 1.2。成本从 `net` 中扣除，所以"同样好的匹配，优先留在当前位置/近处"。
- **距离用信息词**：`wordDelta` 用 `weightedBefore` 差值，数字不算；"12 345 678" 不会被当成 3 个词的距离。
- **rival 只算相距 >3 词的候选**：相邻的变长对齐视为同一个位置，不互相竞争。

**2.3.4 量化效果**

`A/docs/tracker-metrics.md:3-13` 的模拟指标（200 段 × 6 段，300 次跳转）：

| 场景 | 脱轨段 | 跳过后追平（词） | 回读后追平（词） | 脱轨后恢复（词） | 错误跳转 | 邻行定位（词） |
|---|---:|---:|---:|---:|---:|---:|
| RU 噪声 | 17/1200 (1.42%) | 4.53 | 3.49 | 2.21 | 0 | 2.52 |
| EN 噪声 | 23/1200 (1.92%) | 4.77 | 3.43 | 2.35 | 0 | 2.63 |
| EN 干净 | 0/1200 | 4.27 | 3.08 | - | 0 | 2.63 |
| EN 强噪声 | 69/1200 (5.75%) | 4.80 | 3.72 | 2.87 | 17 | 2.63 |

这些是模拟数据，不是真人录音，但足以说明"全稿 DP + 两级确认"在噪声下仍能把错误跳转压到 0（强噪声除外），脱轨后 2-3 个词内恢复。

#### 2.4 显示位置、lead、平滑滚动

**2.4.1 确认位置与显示位置**

`SessionEngine.onAsr`（`A/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt:554-600`）：

```text
words = lang.words(upd.text)
if upd.isFinal:
    finalWords += words; 截断到 lang.history=16
    partialWords = []
else:
    partialWords = words

before = tracker.position
if not paused and scroll == VOICE:
    moved = tracker.onHypothesis(finalWords + partialWords)
pos = tracker.position

if pos < before: displayPos = pos          # tracker 回退，显示立即回退
voice = not paused and scroll == VOICE
maxLead = voice ? platform.leadWords : 0   # 默认 1，可调 0..4
lead = (voice and now - lastSpeechAt < 900ms) ? maxLead : 0
displayPos = max(displayPos, min(pos + lead, tracker.size))
             .coerceAtMost(pos + maxLead)
next = tracker.tokenIndexAt(displayPos)
```

- `position` 是 tracker 的确认位置；`displayPos` 是显示位置。
- `leadWords` 默认 1，设置范围 0-4（`A/app/src/main/java/com/olerast/suflyor/App.kt:124-126`、`A/app/src/main/java/com/olerast/suflyor/ui/SettingsScreen.kt:333-378`）。
- 只有最近 900ms 内有 partial（`SPEAKING_MS=900`，`SessionEngine.kt:678`）才加 lead；停止说话后 `lead=0`，`displayPos` 会被 `coerceAtMost(pos + maxLead)` 拉回到最多领先 `maxLead` 词。
- 与 prompter 不同：Android **不会在静音时完全回落到 pos**，而是保留最多 `maxLead` 词的领先；`maxLead` 默认只有 1，视觉影响小。

**2.4.2 行级目标 + 指数平滑**

`PrompterView`（`A/app/src/main/java/com/olerast/suflyor/overlay/PrompterView.kt`）：

- `currentLine = layout.getLineForOffset(tokens[nextToken].start)`（`PrompterView.kt:128-144`）。
- `targetY = lineTop(currentLine) - linesAbove * lineHeight`（`PrompterView.kt:141`）。
- 每帧（`PrompterView.kt:175-184`）：

```text
dt = clamp(now - lastFrame, 1..100ms)
if now >= manualUntil:
    k = 1 - exp(-dt / 150ms)
    posY += (targetY - posY) * k
    if abs(targetY - posY) < 0.5: posY = targetY
```

- 这是**一阶指数平滑**，时间常数 150ms；不是弹簧，没有速度状态。比 prompter 的临界阻尼弹簧简单，但同样能消除行间跳变。
- 只在 `posY != targetY` 或手动期间继续 `postInvalidateOnAnimation()`，静止时停止重绘（`PrompterView.kt:203`）。
- 手动拖拽设置 `manualUntil = now + 3000ms`，3 s 内不自动跟随；3 s 后恢复（`PrompterView.kt:209-215`、`PrompterView.kt:252`）。点击单词则 `manualUntil=0` 并立即 `onWordTap`（`PrompterView.kt:217-235`），由 SessionEngine `jumpToToken` + epoch 处理。

**2.4.3 行级高亮而非词级**

`PrompterView.kt:28-33` 的类注释明确说：进度按行显示，已读行变暗，当前行高亮并停在阅读线；词级高亮是可选，因为 ~0.5 s 识别延迟会让它看起来"落后于声音"。这与 prompter 的 Web 设计一致，是值得借鉴的 UX 判断。

#### 2.5 脱稿冻结与恢复跟读

这是原 `lihogloglo/Teleprompter` 调研要点中最重要的机制。Suflyor 没有名为 "freeze" 的显式状态，但行为等价，且分层清晰：

**冻结（脱稿/静音时位置不动）**：

1. **匹配层**：`onHypothesis` 在任何无匹配、弱匹配、弱跳转时返回 `noMove`，`position` 不变（`ScriptTracker.kt:135-139`、`ScriptTracker.kt:168-170`）。类注释直接写 "Silence or off-script talk leaves the position where it is"（`ScriptTracker.kt:20`）。
2. **显示层**：tracker 不动 → `pos` 不变 → `displayPos` 只可能在 `maxLead` 范围内领先，不会继续前进（`SessionEngine.kt:577-583`）。
3. **音频层**：连续数字静音 >1 s 时 `feedRecognizer` 直接跳过识别器（`longZero`，`SessionEngine.kt:521`、`SessionEngine.kt:534-536`、`ZERO_FEED_MS=1000` 在 `SessionEngine.kt:687`），避免在静音上产生幻觉；连续数字静音 >2 s 时自动回退到定时滚动（`autoFallback`，`SessionEngine.kt:524-525`）。
4. **暂停**：暂停时 `feedRecognizer` 不喂音频，并在恢复喂入前 `engine.reset()`，防止暂停期间的音频在恢复后补完一个词（`SessionEngine.kt:534-541`）。

**恢复（重新锚定）**：

1. **全稿 DP**：下一次有匹配时，`align` 在整篇稿件上找候选，不局限于当前窗口，所以可以从任意位置回来。
2. **近跳快速恢复**：如果目标在 2 行/30 词内，2 个强词（从行首开始）或 3 个强词即可（`ScriptTracker.kt:155-164`）。
3. **远跳严格恢复**：3 个强词、证据 ≥1.4、领先 ≥0.6；除非证据 ≥3.2，否则同一目标要连续两批结果确认（`ScriptTracker.kt:166-175`）。这防止"脱稿时随口说了一个常见词，恰好匹配到远处段落"。
4. **手动重锚**：点击单词 → `SessionEngine.jumpToToken`（`SessionEngine.kt:289-306`）→ `tracker.jumpToToken` 二分查找最近的 spoken token → `reset(p)`；同时 `epoch++`，丢弃在途 ASR 结果（`SessionEngine.kt:297-301`）。
5. **脚本切换/语言切换**：`setScript` 先 `asr.reset()` 再 `epoch++`，旧结果带旧 epoch 直接被丢弃（`SessionEngine.kt:168-180`）。

**与 prompter 的对比**：

| 维度 | prompter | Suflyor |
|---|---|---|
| 冻结判据 | 2.5 s 无匹配 → `lost`；cursor 不动 | 无匹配/弱匹配 → `noMove`；position 不动 |
| 静音处理 | 无专门音频门控；ASR 仍跑 | 数字静音 >1 s 停止喂 ASR；>2 s 回退定时滚动 |
| 恢复范围 | ±30/45 词，超出找不回 | 全稿 DP，任意位置 |
| 远跳防误 | 阈值 +0.10 | 3 强词 + 证据 1.4 + 领先 0.6 + 两次确认 |
| 手动重锚 | 拖拽 → seek + ignore_before | 点击词 → jumpToToken + epoch |
| 显示冻结 | 静音 >0.8 s 回落到 cursor | 保留最多 leadWords 词领先 |

#### 2.6 许可证与商业使用限制

- **App 本体**：GPL-3.0（`A/README.md:316-318`："Modified versions you distribute must stay open source under the same license"；`A/LICENSE:1-2`）。商业使用允许，但分发修改版必须开源同许可证。
- **sherpa-onnx 1.13.8**：Apache-2.0（`A/THIRD_PARTY_NOTICES.md:9`、`A/app/build.gradle.kts:127-128`）。
- **内置模型**：俄语/英语 Apache-2.0；土耳其语 seda-v0.2-tiny CC BY-SA 4.0（`A/THIRD_PARTY_NOTICES.md:11-14`）。
- **Speech packs**：Kroko 系列 CC BY-SA；韩语/中文/阿拉伯语 Zipformer Apache-2.0；德语 Kroko CC BY-SA（`A/THIRD_PARTY_NOTICES.md:39-46`）。
- **sherpa-onnx 二进制内含 espeak-ng（GPL-3.0-or-later）**：`A/THIRD_PARTY_NOTICES.md:22-26` 说明预编译库还链接了 TTS/说话人分离等未被调用的代码；因为 App 本身已是 GPL-3.0，兼容。
- **商业含义**：App 代码是 GPL，闭源分发不兼容；模型权重中 CC BY-SA 的部分要求署名和相同方式共享（对模型的修改/再分发），Apache-2.0 部分要求保留声明。若只借鉴算法思路、不复制代码，不受 GPL 约束；若复制 `ScriptTracker.kt` 的代码，整个衍生作品需 GPL-3.0。

#### 2.7 可借鉴设计清单

| 优先级 | 机制 | 价值 | 迁移难度 |
|---|---|---|---|
| P0 | **全稿加权 DP**，而不是固定窗口 | 任意跳段/回读都能重锚；中文稿通常几千字，Web 端可承受 | 中 |
| P0 | **IDF 式词权重**（`0.35+0.65/df`）+ 停用词/短词降权 | 罕见词证明位置，常见词不引发误跳；直接解决重复段落问题 | 低 |
| P0 | **候选终点惩罚 0.4**（允许倒数第二词结束） | 容忍 ASR 尾部噪声，不因最后一个词错就丢掉整段匹配 | 低 |
| P0 | **移动成本 + rival 领先** | 同样好的匹配优先留在近处；重复段落需要更高证据 | 低 |
| P0 | **远跳两次确认**（`pendingTarget`，证据 ≥3.2 可豁免） | 把误跳从"一次强匹配"降到"两次一致" | 低 |
| P1 | **距离用信息词/行，而不是原始 token** | 数字、标点、停用词不扭曲"跳了多远" | 低 |
| P1 | **数字透明**（weight=0 直接继承左格） | "2025 年"不会切断匹配路径 | 低 |
| P1 | **末尾前缀匹配**（最后一个词允许前缀，权重减半） | 利用"话还没说完"的信息，降低尾部延迟 | 低 |
| P2 | **数字静音 >1 s 停喂 ASR** | 防幻觉、省算力 | 低 |
| P2 | **900 ms speaking 窗口 + leadWords 0-4** | 用已知延迟换视觉平稳，且可配置 | 低 |

### 3. 替代 B：VoiceCue（zms618/VoiceCue，Web/TS 对照）

**定位**：Electron + React + TypeScript 的本地/云端语音提词器；匹配核心是纯 TS，无 DOM/Node 依赖（`V/docs/matching-core.md:1-5`）。它最接近"Web 提词器 + 已知文稿实时定位"的目标架构，但**代码不可复用**。

**3.1 Sherpa-ONNX 使用**

`V/local-asr/streaming.py:7-31`：

- 模型：`csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`，固定 revision。
- 文件：encoder int8、decoder fp32、joiner int8、tokens.txt。
- `OnlineRecognizer.from_transducer(..., num_threads=2, provider='cpu', enable_endpoint_detection=True, rule3_min_utterance_length=8)`。
- `accept_waveform(rate, samples)`；`is_ready` → `decode_stream`；`get_result` 返回累积文本；`is_endpoint` → `reset`。
- 这是一个 **Python 进程**，不是 wasm；Web 端通过 worker/IPC 调用。对目标项目的价值是模型/端点配置，不是部署方式。

**3.2 匹配算法**

`V/src/core/matching/matching-config.ts:3-20` 默认参数：

```text
confidenceThreshold: 0.70
partialConfidenceThreshold: 0.80
backwardConfidenceThreshold: 0.82
minSimilarity: 0.60
minOverlap: 0.50
searchBack: 40
searchAhead: 120
observedTailLength: 48
minCandidateLengthRatio: 0.5
maxCandidateLengthRatio: 1.5
continuityScale: 12
minRelocationTokens: 3
shortUtteranceDistance: 2
weights: similarity 0.70, overlap 0.20, continuity 0.10
```

`FuzzyMatcher.match`（`V/src/core/matching/fuzzy-matcher.ts:13-69`）：

- 在 `[cursor-searchBack, cursor+searchAhead]` 内枚举候选起点和变长终点（长度 0.5m-1.5m，m 为观测尾长，最多 48）。
- 增量推进 Levenshtein 行，避免每个候选从头算。
- 评分（`fuzzy-matcher.ts:45-54`）：

```text
similarity = 1 - editDistance / max(observedLength, candidateLength)
overlap    = multisetIntersection / max(observedLength, candidateLength)
distance   = max(start - cursor, cursor - end, 0)
continuity = 1 / (1 + distance/12)
score      = 0.70*similarity + 0.20*overlap + 0.10*continuity
```

- 平局优先：候选长度接近观测长度 → 端点靠近 cursor → 起点更早（`fuzzy-matcher.ts:56-64`）。

`ReadingTracker.ingest`（`V/src/core/matching/reading-tracker.ts:59-111`）：

- partial 只更新 preview（`state`），不提交 `committed`；final 才提交。
- 最终接受需要 `score >= threshold`、`similarity >=0.6`、`overlap >=0.5`。
- 回退阈值更高（0.82）；远距离跳转需要至少 3 个观测 token（`minRelocationTokens`）。
- 拒绝的 final 回滚到 `committed`；弱 partial 不能移动 preview（`reading-tracker.ts:149-154`）。
- `recentTail` 提供上下文，但必须"新观测独立支持端点"才使用，防止旧正确文本把噪声观测抬成高置信（`reading-tracker.ts:138-147`）。

**3.3 脱稿重锚：PositionRecovery**

`V/src/core/matching/position-recovery.ts:6-56`：

```text
初始化：对全稿每个 4-gram 建 seed 索引：key=JSON(tokens[i..i+4]) → [start...]

observe(observed):
  if pending 存在 and observed >=3:
      以上次 pending.end 为 cursor，在 -12/+72 内再匹配
      若可靠且 next.end > previous.end 且 next.start <= previous.end+12:
          确认，返回 next
  pending = null
  if observed < 6: return null

  用 observed 的每个 4-gram 查 seed，收集候选起点（偏移校正）
  若某个 4-gram 出现 >32 次 → 放弃（高度重复稿件需要更多证据）
  若候选起点 >64 → 放弃
  对每个候选起点做局部匹配，只保留 reliable：
      score >= max(0.9, 0.7, 0.82) = 0.9
      similarity >= max(0.85, 0.6) = 0.85
      overlap >= max(0.85, 0.5) = 0.85
  若最佳与任何相距 >3 的候选分差 <0.05 → 视为歧义，不返回
  否则 pending = best，等下一次 final 确认
```

这是"脱稿/大跳后重新锚定"的一个非常实用的实现：**4-gram 倒排索引找候选 → 局部匹配验证 → 两次 final 确认**。对 Web 端尤其有价值，因为不需要每次全稿 DP；但全稿 DP 在几千 token 规模也可行，二者可结合。

**3.4 冻结行为**

- 匹配失败 → `reject`：final 回滚到 `committed`，partial 不动 preview（`reading-tracker.ts:149-154`）。
- 因此脱稿说话时位置冻结在最后一次确认处；恢复时 `PositionRecovery` 或正常匹配重新锚定。
- 没有"脱稿状态"提示，也没有定时滚动回退；比 Suflyor 简单。

**3.5 许可证**

- `V/package.json:19`：`"license": "UNLICENSED"`；仓库根目录没有 LICENSE 文件。
- **不能复制、修改、分发其代码**；只能阅读设计思路。若要把 `PositionRecovery` 的算法写进商业产品，必须自己独立实现，不能照抄代码/注释/结构。
- 其使用的 sherpa 模型许可证以模型仓库为准（本仓库未声明）；应用代码本身未授权。

**3.6 可借鉴点**

1. **partial preview / final commit 契约**：明确区分"推测高亮"和"确认进度"，比把所有 partial 都当确认更稳。
2. **70/20/10 评分**：相似度 + 词多重集重叠 + 距离连续性；比单纯 LCS 更能抵抗"删除尾部错词"的作弊。
3. **回退阈值高于前进阈值**（0.82 vs 0.70）：回读是高风险动作，要求更强证据。
4. **4-gram seed 索引 + 两次 final 确认**：大跳重锚的工程化方案。
5. **`minRelocationTokens=3`**：短句不允许远跳，防止 2 个字锚到远处。

---

## 三、可迁移到"Web 提词器 + sherpa-onnx wasm + 已知文稿实时定位"的设计总结

> 目标项目现状（供对照）：`T/src/utils/scriptMatcher.js:5` 固定 120 token 前向窗口；`T/src/composables/useVoiceFollow.js:73-116` 尾部 10 token LCS + 0.6/0.45 两档；`T/src/components/TeleprompterDisplay.vue:141-155` 每帧 `diff*0.15` 追赶；`T/public/asr-worker.js:260-304` 只有 partial、端点即 reset，没有确认/软尾分离。

### 1. 总体架构：四层，三个位置

```text
┌─────────────────────────────────────────────────────────────┐
│ 1. 音频层                                                   │
│    getUserMedia → AudioWorklet → 低通/重采样 → 16k PCM      │
│    静音检测（数字静音 >1s 停喂，>2s 回退定时）              │
└───────────────────────┬─────────────────────────────────────┘
                        ↓ 100ms chunk
┌─────────────────────────────────────────────────────────────┐
│ 2. ASR 层（sherpa-onnx wasm worker）                         │
│    partial（累积文本）→ 稳定前缀确认 → confirmed / soft 两路 │
│    endpoint → final 提交 + reset                            │
└───────────────────────┬─────────────────────────────────────┘
                        ↓ confirmed tokens        ↓ soft tokens
┌─────────────────────────────────────────────────────────────┐
│ 3. 匹配层（纯 TS，与 UI/worker 解耦）                        │
│    confirmed → 全稿加权 DP → committed cursor（唯一事实源）  │
│    soft      → 轻量 probe → speculative cursor（只读）       │
│    脱稿 → freeze；强证据两帧 → re-anchor                    │
└───────────────────────┬─────────────────────────────────────┘
                        ↓ cursor / wps / state / soft
┌─────────────────────────────────────────────────────────────┐
│ 4. 显示层（Vue + rAF）                                       │
│    displayIdx = cursor + min(wps*elapsed, 2) + soft bonus   │
│    行级 targetY → 临界阻尼 smoothDamp → translateY           │
└─────────────────────────────────────────────────────────────┘
```

三个位置必须严格分离：

1. `committedCursor`：只由确认词的匹配结果更新；命令、录制、状态、最终基准都用它。
2. `speculativeCursor`：只由 soft 词生成；只读，不写回 committed；有严格的前进上限。
3. `displayIndex`：客户端预测 + 平滑；可以领先、可以回退，但永远不改变 committed。

### 2. ASR 确认层：把 sherpa wasm 的 partial 变成 confirmed/soft

sherpa 的 `getResult().text` 是**累积文本**，并且会改写尾部甚至中部。直接拿它做匹配，会遇到三个问题：重复消费、尾部回改、延迟不可控。建议实现"稳定前缀"：

```text
状态：
  lastTokens = []          # 上一次 partial 的 token 数组
  confirmedCount = 0       # 已确认的 token 数（单调不减）
  utteranceTokens = []     # 当前端点内的完整 token

onPartial(text):
  tokens = normalizeTokenize(text)          # 与稿件同一套 tokenization
  if tokens.length < confirmedCount:
      # 识别器回退到比已确认更短：保持 confirmedCount，不撤回
      # 记录异常；等 final 或下一次增长
      return
  if tokens[0..confirmedCount] != committedTokens[0..confirmedCount]:
      # 已确认前缀被改写：极罕见；保守策略是保留已确认，进入"待重锚"
      markNeedsReanchor()
      return

  # 最长公共前缀：当前 vs 上一次
  lcp = longestCommonPrefix(tokens, lastTokens)
  # 尾部保留 2 个 token（或 ~300ms）不确认，等下一次结果
  stable = min(lcp, tokens.length - 2)
  stable = max(stable, confirmedCount)       # 不倒退

  newConfirmed = tokens[confirmedCount..stable]
  soft = tokens[stable..]
  if newConfirmed: emitConfirmed(newConfirmed)
  emitSoft(soft)
  confirmedCount = stable
  lastTokens = tokens

onEndpoint(text):
  tokens = normalizeTokenize(text)
  emitConfirmed(tokens[confirmedCount..])    # 端点即最终，全部确认
  reset utterance state
```

要点：

- **用"两次结果的最长公共前缀"代替时间戳**：当前 worker 只取 `getResult().text`，没有词级时间戳（`T/public/asr-worker.js:264`），但 partial 的 token 序列足够做 LCP。`TAIL_HOLD=2` 是经验值；中文可以按 2 个字，英文按 2 个词。
- **确认单调不减**：已确认的 token 不因为后续 partial 变短而撤回；如果前缀被改写，进入"待重锚"而不是静默改 cursor。
- **端点全量确认**：`isEndpoint` 时当前文本就是最终结果，全部提交并 reset；这对应 prompter 的"窗口结束"和 Suflyor 的 `isFinal`。
- **soft 只驱动 probe**：不要把 soft 直接喂给主 matcher，否则尾部幻觉会推进 cursor。
- **去重**：`confirmedCount` 是消费游标；不要用"文本是否相同"去重，因为 partial 会改写。

如果 sherpa wasm 的 partial 粒度太粗（例如 500ms 才更新一次），可以退化为 prompter 的"两遍一致性"：保存上一帧 token 序列，要求同一 token 在连续两帧相同且不在尾部 2 个 token 内。本质相同。

### 3. 匹配层：中文友好的全稿加权 DP

#### 3.1 Token 化与权重

- **中文按字、英文按词**：目标项目已经是 CJK 单字 + 英文词段（`T/src/utils/scriptMatcher.js:20-60`），保持。
- **停用字/词降权**：中文高频功能字（的、了、是、在、我、你、他、这、那、不、有、和、就、都、也、很、还、要、会、能、把、被、给、让、对、从、到、为、以、及、与、或、但、而、却、则、因、所、之、其、等）权重 0.2-0.3；长度 1 的字 0.3-0.5；实词 1.0。
- **IDF 稀有度加权**：`weight *= 0.35 + 0.65 / df(stem)`（Suflyor 公式，`A/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:80-82`）。中文可以用字频或稿件内频次；英文用词干。
- **数字透明**：稿件中的数字 token 权重 0，DP 中直接继承左格（`A/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:248-254`）；识别出的数字词如果稿件是阿拉伯数字，先归一化或忽略。
- **标点不参与**：tokenization 已经去掉；保留句子/行边界作为锚点。

#### 3.2 相似度：拼音等价类

中文 ASR 的错字以同音/近音为主（小九→小玖、早上→上网）。纯字符相等会把它们判 0，直接稀释分数。建议：

```text
charSim(a, b):
  if a == b: return 1.0
  pa, pb = pinyin(a), pinyin(b)          # 不带声调
  if pa == pb: return 0.92               # 同音不同字
  if initial(pa) == initial(pb) and final(pa) == final(pb): return 0.88
  if initial(pa) == initial(pb): return 0.65   # 声母同、韵母近
  if final(pa) == final(pb): return 0.6
  # 形近/编辑距离兜底
  return max(0, 1 - levenshtein(pa, pb)/max(len(pa),len(pb))) * 0.5

wordSim(a, b):
  中文：平均每个字的 charSim，并惩罚长度差
  英文：token 级 Levenshtein 相似度，或词干/前缀规则
```

注意：

- 多音字要用**稿件上下文**选拼音，或者对多音字取所有读音的最大相似度；不要只取默认读音。
- 同音等价类会让"无意义但同音"的文本也匹配；必须靠 IDF 权重 + 候选领先 + 两次确认压住。
- 不要全篇用拼音串做 Levenshtein：中文同音字多，拼音串会过度匹配；字级 charSim + 词权重更可控。

#### 3.3 DP：全稿局部对齐

对典型提词稿（1k-5k token），每次 partial 做 `m<=10` 行、`N` 列的 DP 是可行的：

```text
align(hyp):
  m = len(hyp); N = len(script)
  prev = 长度为 N+1 的 0 数组
  for i in 1..m:
    cur = 长度为 N+1 的 0 数组
    for j in 1..N:
      w = weight[j]
      if w == 0: cur[j] = cur[j-1]; continue   # 数字透明
      sim = similarity(hyp[i-1], script[j-1])
      isMatch = sim >= 0.72
      mismatchAllowed = prev.scriptGap[j-1] < 2 and prev.hypGap[j-1] < 2
      diag = prev[j-1] + (isMatch ? w*(1+sim) : (mismatchAllowed ? -0.7 : 0))
      up   = prev.hypGap[j] < 2 ? prev[j] - 0.6 : 0          # 多一个识别词
      left = cur.scriptGap[j-1] < 2 ? cur[j-1] - 0.35*max(w,0.1) : 0   # 漏一个稿件词
      取最大，记录 strong/evidence/start/gap/ends
    prev = cur
  候选 = 所有 ends[j] 为真的 j，以及倒数第二行 ends[j]（扣 0.4）
```

性能与内存：

- `m<=10`，`N<=5000` → 每次 5 万格；5-10 Hz → 25-50 万格/秒。JS 的 `Float32Array` 完全够用。
- 预分配两行，避免每次 GC；`similarity` 按"不同识别词 × 不同稿件词"缓存（Suflyor 的 `simCache`，`A/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt:234-235`）。
- 如果稿件超过 2 万 token，改用 `cursor ± 300` 局部窗口 + 4-gram seed 索引做远跳重锚（VoiceCue 方案），不要全稿 DP。
- 中文相似度计算是瓶颈：先按"字"建 256/512 个常用字的 sim 矩阵，或按拼音哈希缓存；不要每格调用 `pinyin()`。

#### 3.4 决策状态机

建议直接采用 Suflyor 的三级决策 + 移动成本 + 两次确认：

```text
delta = 信息词距离(target, committedCursor)

A. 正常跟随：delta in 0..3
   accept if score >= 0.6

B. 近跳：|行差| <= 2 且 |词差| <= 30
   quick: 从锚点开始 and strong>=2 and evidence>=0.9 and lead>=0.4
   或 strong>=1 and endsWithPrefix
   solid: strong>=3 and evidence>=0.9 and lead>=0.4
   accept if quick or solid

C. 远跳：
   strong = strong>=3 and evidence>=1.4 and lead>=0.6
   if not strong: reject
   confirmed = pendingTarget 存在 and |target-pendingTarget| <= 2
   if not confirmed and evidence < 3.2: pendingTarget=target; reject
   else: accept
```

与当前项目对照：

- 当前 `score >=0.6` 立即推进、`0.45-0.6` 连续 2 次（`T/src/composables/useVoiceFollow.js:101-115`）。这套两档接受是好的雏形，但**没有回退、没有远跳惩罚、没有 rival 领先**；建议保留"两档"思想，扩展到三级 + 移动成本。
- 当前窗口固定 120（`T/src/utils/scriptMatcher.js:5`），只能向前；中文跳段/回读会丢。全稿 DP 或"局部 + seed 重锚"是必要升级。
- 当前 `denominator` 只算"识别 token 中存在于窗口"的数量（`T/src/utils/scriptMatcher.js:128-132`），这是很好的"乱码豁免"；全稿 DP 中可以用"稿件权重和"做分母，或保留这个思路做归一化。

#### 3.5 冻结与恢复

```text
状态：tracking | lost | paused | manual

onConfirmed(tokens):
  result = tracker.feed(tokens)
  if result.moved:
      lastMatchAt = now
      state = tracking
  else if now - lastMatchAt > 2.5s:
      state = lost                  # UI 提示"脱稿/未跟上"，但 cursor 不动

onSoft(tokens):
  if state == lost: return          # 脱稿时不做预测，避免乱爬
  spec = tracker.probe(tokens)      # 只读，前进上限 = len(tokens)+2
  if spec: broadcast soft

onSilence(now):
  if now - lastPosAt > 800ms:
      displayTarget = committedCursor   # 收回预测
  if digitalSilence > 1s: stopFeedingASR()
  if digitalSilence > 2s: autoFallback = true
```

恢复：

- 正常匹配：全稿 DP 的下一次强候选即可回到 tracking。
- 远跳：`pendingTarget` 两帧确认；证据 ≥3.2 可一帧。
- 手动：拖拽/滚轮结束 → 最近行 → `seek` → `epoch++` / `ignoreBefore=audioNow`；3 s 内不自动跟随，之后恢复。
- 暂停：停止喂 ASR，恢复前 reset stream，避免补词。

**UI 提示**：`lost` 时不要只显示红色状态；建议给出"已暂停跟读，请回到稿件"或"未识别到稿件内容"的轻提示，并保留手动拖拽入口。prompter 的 `lost` 状态只改状态文字，不做额外引导（`P/web/index.html:520-525`），可以作为最小实现。

### 4. 显示层：预测 + 临界阻尼弹簧

#### 4.1 目标计算

```text
confirmed = committedCursor
sincePos = now - lastConfirmedAt

if state == tracking and sincePos < 800ms:
    predicted = confirmed + wps * sincePos/1000
    target = min(predicted, confirmed + 2)
    if softFresh:
        target = max(target, min(speculativeCursor, confirmed + 8))
    displayIdx += (target - displayIdx) * min(1, dt*4)
elif state == tracking and displayIdx > confirmed + 0.1:
    displayIdx += (confirmed - displayIdx) * min(1, dt*2)   # 静音收回
```

- `wps` 由最近 8 个确认词的时间戳估计，上限 6 词/秒（`P/prompter/matcher.py:173-181`）。
- `confirmed + 2` 是硬上限；`soft` 的 `+8` 只影响视觉。
- 当前项目 `voiceTargetOffset` 直接取 `voiceTargetIndex` 的 `offsetTop`（`T/src/components/TeleprompterDisplay.vue:241-244`），没有时间外推；识别延迟 ~1s 时会明显"追不上"。加入 `wps*elapsed` 可以把视觉提前 0.3-0.5s。

#### 4.2 按行目标 vs 按词目标

- **按词目标**（当前项目）：每个 token 的 `offsetTop` 都不同，文本会逐词上移；配合 0.15 lerp 会显得"持续爬行"。
- **按行目标**（prompter/Suflyor）：同一行的词共享行首 `offsetTop`，只有跨行才换目标；弹簧负责行间过渡。视觉更稳，尤其适合大字号提词器。
- 建议改成：`targetY = readLineY - lineTop(round(displayIdx))`，其中 `lineTop` 由 `offsetTop` 按行分组得到（同一 `offsetTop` 视为一行）。当前项目已有 `tokenOffsetTop` 缓存，可在此之上做行分组。

#### 4.3 弹簧参数

```js
function smoothDamp(cur, target, dt, tau) {
  const omega = 2 / tau;
  const x = omega * dt;
  const decay = 1 / (1 + x + 0.48*x*x + 0.235*x*x*x);
  const change = cur - target;
  const temp = (scrollVel + omega * change) * dt;
  scrollVel = (scrollVel - omega * temp) * decay;
  return target + (change + temp) * decay;
}

const dist = Math.abs(target - pos);
const w = dist / (dist + lineH * 2);
pos = smoothDamp(pos, target, dt, 0.35*(1-w) + 0.13*w);
```

- `tau` 0.35s（近）到 0.13s（远），连续过渡。
- `scrollVel` 必须跨帧持久；如果每帧新建，弹簧退化成 lerp。
- `dt` 限制在 0.1s，防止切后台回来跳变。
- 不要同时用 CSS `scroll-behavior: smooth` 或 `transition: transform`；会双重平滑，且无法中途打断。

#### 4.4 跳跃与手动

- `|newCursor - oldCursor| > 8`：`displayIdx = newCursor` 立即跳，清空 `softAt`；弹簧负责视觉动画（prompter 的做法，`P/web/index.html:770-775`）。
- 拖拽/滚轮：`manual=true`，直接改 `posY`；结束后 `reanchor` 到最近行，发送 seek，服务端/worker 设置 `ignoreBefore`。
- 手动期间不自动滚动；3 s 后或下一次强匹配恢复。

### 5. 工程细节清单

#### 5.1 音频

- **必须抗混叠**：当前项目线性插值降采样（`T/public/audio-worklet.js:116-139`）没有低通，快语速/高频辅音会混叠。建议 AudioWorklet 内先做低通（截止约 7 kHz，至少 2 阶）再抽取，或用 `OfflineAudioContext` 重采样，或引入 soxr wasm。
- **单声道 16k**：sherpa 特征配置为 16k（`A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:123`）；为与模型/时间戳一致，统一喂 16k，所有时间戳、缓冲、VAD 用同一时钟。
- **静音门控**：数字静音 >1s 停止喂 ASR，避免幻觉；>2s 可回退定时滚动（Suflyor 的做法）。
- **电平/削顶**：保留 RMS/peak 统计，削顶时提示；prompter 的 `CLIP_LEVEL=0.985` 可参考（`P/prompter/audio.py:13`）。

#### 5.2 热词

- 已知文稿是天然的热词表：把 `weight >= 1` 的实词传给 sherpa 的 `hotwords`，`modified_beam_search`，`hotwordsScore=1.5`（Suflyor 的配置，`A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:122-147`）。
- 中文 char-level 模型的 hotword 支持取决于 BPE/词表；wasm 构建若不支持，跳过，不要强行改解码器。
- 热词上限 1500；按 BPE 词表过滤；脚本切换时重建 stream（Suflyor 的 `setBiasWords`/`recreateStream`，`A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt:69-82`）。

#### 5.3 状态与并发

- **epoch**：每次手动 seek/脚本切换 `epoch++`；ASR 结果携带 epoch，旧结果丢弃（Suflyor 的 `SessionEngine.kt:162-166`、`SessionEngine.kt:170-175`）。当前项目是单线程 worker，但手动 seek 与 worker 消息仍有竞态，建议加 `seekEpoch`。
- **ignoreBefore**：seek 后忽略语音时间早于 seek 时刻的结果（prompter 的 `main.py:50-54`）。Web 端可以用 `audioTime` 或"消息序号"实现。
- **单飞**：匹配是纯函数，不要和 UI 渲染耦合；用 `requestIdleCallback`/worker 或每帧一次，避免 partial 风暴导致 DP 重入。

#### 5.4 可观测性

建议记录以下指标（参考 Suflyor 的 `tracker-metrics.md` 和 prompter 的 `[lat]` 日志）：

- 确认延迟：`now - word.end` 的 median/p95（prompter 的做法）。
- 匹配分数、`strong`、`evidence`、`lead`、`delta`；每次跳转记录原因。
- 脱轨段数、错误跳转数、恢复所需词数（Suflyor 的模拟指标定义，`A/docs/tracker-metrics.md:19-24`）。
- 前端：`displayIdx - cursor` 的分布（预测领先是否过大）、弹簧稳定时间。

#### 5.5 测试

- **纯函数测试**：归一化、拼音相似度、DP、决策状态机；用固定 fixture，不依赖麦克风。
- **回放测试**：录一段真实朗读 + 对应稿件，按 100ms 块喂给 ASR/匹配，断言最终 cursor 和跳转次数。
- **对抗测试**：重复段落、同音错字密集段、跳段、回读、静音、脱稿闲聊、数字/英文混排。
- **性能测试**：5k token 全稿 DP 在目标浏览器上的单次耗时；超过 10ms 就考虑降频/窗口化。

### 6. 落地优先级（建议）

| 阶段 | 改动 | 依据 | 预期 |
|---|---|---|---|
| **P0-1** | 在 asr-worker 增加 `confirmed/soft` 双路 + 稳定前缀；页面只把 confirmed 喂 matcher，soft 只喂 probe | prompter `asr.py:153-183`、`matcher.py:183-219` | 消除尾部回改导致的重复/错位；视觉延迟下降 |
| **P0-2** | 匹配器改为全稿加权 DP（或局部窗口 + 4-gram 重锚），加入向后移动/移动成本/两级确认 | Suflyor `ScriptTracker.kt:131-198`、VoiceCue `position-recovery.ts` | 支持回读/跳段/脱稿恢复；减少重复段落误跳 |
| **P0-3** | 中文相似度改为拼音等价 + 字级编辑距离；停用字/短字降权；IDF 稀有度 | 本项目诊断第 4/5 项；Suflyor 权重 | 直接提升 40-50% 错字率下的定位稳定性 |
| **P1-1** | 显示层改为"确认 cursor + wps 外推 + soft probe + 按行目标 + smoothDamp" | prompter `web/index.html:602-645` | 视觉延迟感降低，滚动不再逐词爬 |
| **P1-2** | 增加 `lost` 状态、静音收回预测、手动 seek 的 epoch/ignoreBefore | prompter `matcher.py:83-91`、`main.py:50-54` | 卡壳时文本不继续前冲；拖拽不被在途结果拉走 |
| **P2-1** | 热词增强（稿件实词 → sherpa hotwords） | Suflyor `SherpaAsr.kt:69-82` | 专有名词/长词识别率提升 |
| **P2-2** | 音频抗混叠重采样 + 数字静音门控 | 本项目诊断第 2 项；prompter `audio.py:135-139` | 快语速/辅音识别更稳；减少静音幻觉 |
| **P2-3** | 指标与回放测试 | 两个参考项目的日志/指标 | 调参有依据，回归可量化 |

### 7. 风险与不要照搬的地方

1. **不要直接复制 prompter 的 `fuzz.ratio` 匹配**：它是葡语/英语的逐词等权方案，中文同音字会被判 0；只能借鉴"尾对齐 + 确认/预测分离 + probe 上限"的架构。
2. **不要直接复制 Suflyor 的代码**：GPL-3.0，闭源分发不兼容（商业使用本身允许，但分发衍生作品需按 GPL 开源）；算法思路可独立实现。
3. **不要复制 VoiceCue 的代码**：UNLICENSED，没有任何使用授权；只能读设计。
4. **全稿 DP 的性能边界**：1k-5k token 可行；超大稿件（小说/长文）要退回局部窗口 + seed 重锚，否则每次 partial 的 DP 会卡 UI。
5. **同音等价类的副作用**：拼音匹配会提高召回，也会提高误匹配；必须配合 IDF 权重、rival 领先、两次确认，否则重复段落/常见同音字会乱跳。
6. **预测外推的上限**：`wps*elapsed` 在语速突变/停顿时会过冲；必须保留 `+2` 硬上限和 0.8s 静音收回，否则文本会跑到声音前面。
7. **确认延迟无法消除**：sherpa wasm 的 partial 稳定性和模型大小决定了下限；UI 只能"掩盖"延迟，不能"消灭"延迟。用 `confirmed/soft` 分离 + 视觉外推是正解，不要试图让 matcher 用未确认词推进 cursor。

---

## 附：关键文件索引

| 主题 | 文件 |
|---|---|
| prompter 匹配 | `P/prompter/matcher.py` |
| prompter ASR 确认 | `P/prompter/asr.py` |
| prompter 音频 | `P/prompter/audio.py` |
| prompter Web 滚动 | `P/web/index.html` |
| prompter 服务编排 | `P/prompter/main.py` |
| Suflyor 跟踪器 | `A/app/src/main/java/com/olerast/suflyor/track/ScriptTracker.kt` |
| Suflyor sherpa 配置 | `A/app/src/main/java/com/olerast/suflyor/speech/SherpaAsr.kt` |
| Suflyor 会话/lead/epoch | `A/app/src/main/java/com/olerast/suflyor/session/SessionEngine.kt` |
| Suflyor 滚动视图 | `A/app/src/main/java/com/olerast/suflyor/overlay/PrompterView.kt` |
| Suflyor 指标 | `A/docs/tracker-metrics.md` |
| VoiceCue 匹配核心 | `V/src/core/matching/` |
| VoiceCue 重锚 | `V/src/core/matching/position-recovery.ts` |
| VoiceCue 设计文档 | `V/docs/matching-core.md` |
| 本项目匹配 | `T/src/utils/scriptMatcher.js` |
| 本项目跟随 | `T/src/composables/useVoiceFollow.js` |
| 本项目滚动 | `T/src/components/TeleprompterDisplay.vue` |
| 本项目 ASR worker | `T/public/asr-worker.js` |
