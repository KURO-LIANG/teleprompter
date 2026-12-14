# 技术调研总报告与分阶段优化方案：语音跟读定位

> 汇总三份源码级调研（ref-suflyor-voicecue.md / ref-prompter-teleprompter.md / ref-openprompter-efir.md，合计 2700+ 行、500+ 处 `文件:行号` 引用）+ 现有项目诊断（current-diagnosis.md）。
> 所有外部结论均基于实际源码走读；许可证结论已核实 LICENSE 文件与仓库声明。

## 一、参考项目一览

| 项目 | 技术栈 | 定位 | 许可证 | 商业使用 |
|---|---|---|---|---|
| Suflyor (voice-teleprompter-android) | Kotlin/Android + sherpa-onnx | 最成熟的跟读定位器 | **GPL-3.0** | ⚠️ 只学原理独立实现，不可复制代码 |
| VoiceCue | Web/TS | 流式识别 + 文稿定位 | **未声明（UNLICENSED/private）** | ⚠️ 代码不可复制，仅参考设计思想 |
| prompter | Python + Web | 三层位置分离 + 弹簧滚动 | **GPL-3.0** | ⚠️ 同上 |
| open-prompter | Web | 词汇增强 + 惯性滚动 | MIT | ✅ 可复用（保留版权声明） |
| efir | 跨平台（Web/移动） | 轻量跟随核心 | MIT | ✅ 可复用 |
| lihogloglo/Teleprompter | — | **已 404**（研究代理核实，并以 Suflyor/VoiceCue 替代深读） | — | — |

## 二、各项目核心机制（要点，详见 ref-*.md）

### Suflyor（跟读定位的最成熟参考）
- **全稿加权 DP 对齐**：词频 IDF 权重 + 移动成本 + 两帧确认；数字/外文/舞台指示权重 0（DP 中透明）
- **中文按单字匹配**（tail=14、history=28），**同音字按无声调拼音给 0.85 相似度** ← 拼音容错的直接实证
- **移动三分类**：跟随（前 0–3 词）/ 邻近行（2 行/30 词内）/ 远跳（3 个强匹配 + 证据 + 领先 + 二次确认）
- epoch 重锚（识别流重置后整段重新对齐）

### prompter（三层位置分离——架构层面最重要参考）
- **committed / preview / visual 三层分离**：ASR 两遍一致（文本+时间一致、尾部 0.3s 不确认）才确认；matcher cursor **只由确认词推进**；未确认软尾只走只读 probe（只向前、末词锚定），仅供视觉
- Web 端按 wps（words per second）外推（+2 词 / soft+8 词），静音 0.8s 收回外推
- 行级目标 + **临界阻尼弹簧**（tau 0.35→0.13）滚动：逻辑跳变立即生效，视觉只由弹簧平滑

### VoiceCue（流式确认与重定位）
- partial 只预览不可后退，final 才提交；fresh evidence + 上下文后缀独立校验防历史噪声
- 远距离重定位需**两次可靠 final** + 4-gram 种子索引 + 歧义拒绝
- 音频积压上限 3 秒，溢出取消预览并重置识别器

### open-prompter（MIT，词汇增强与滚动）
- 从全稿提取 100 条区分度词/短语喂 `contextualStrings`（识别偏置）——**已知文稿→识别精度的最直接机制**（打分英文导向，中文需重写）
- 可见范围 ∩ cursor 窗口 + 最小 12 token 约束防通用词远跳；音码折叠 + 回读罚分 0.35
- 惯性滚动与追赶

### efir（MIT，轻量跟随核心）
- `voice.js:_hear`：**末词锚定 + 反向局部对齐**，跳词 0.75 / 多词 −0.25 / 前进 1.3 / 回读 2.2，O(120×6) 极轻，适合 Web 每帧
- 逐词 `offsetTop` + 二分定位阅读线（天然处理换行/字号/镜像）
- 滚动：P + 低通 + 动量 + 追赶地板（0.6×maxVel），停顿 1s 先落位再释放；maxVel = 字号×6

## 三、与现有项目的差异诊断（对照九项，详见 current-diagnosis.md）

| 项 | 现状 | 参考项目做法 | 差距定级 |
|---|---|---|---|
| 模型/参数 | small int8 47.5MB、greedy、无热词 | Suflyor 用更大 zipformer；open-prompter 做词汇偏置 | ⚠️ 精度第一根因 |
| 采集/重采样 | 线性插值无抗混叠 + 自研增益/门控/限制器 | 各家原生采集+成熟重采样 | ⚠️ 可接受但欠精 |
| 重复消费 | 无（全量重算） | prompter 两遍一致确认 | ✅ |
| 汉字精确匹配依赖 | **是（玖≠九全损）** | Suflyor 拼音 0.85 / open-prompter 音码折叠 | ❌ 最大算法缺口 |
| 拼音/加权对齐 | 无 / 全窗等权 LCS | Suflyor 同音 0.85 + IDF 权重 DP | ❌ |
| 动态窗口 | 固定 120 | Suflyor tail=14/history=28；open-prompter 可见范围约束 | ❌ |
| 置信度/冻结 | 双档接受雏形 | prompter 两遍确认 + 只读 probe；VoiceCue 两 final | ⚠️ |
| 脱稿/重定位 | 无（仅手动拖拽） | Suflyor epoch 重锚；VoiceCue 两次 final 重定位 | ❌ |
| 滚动耦合 | 单 target + lerp | prompter 三层分离+弹簧；efir P+低通+动量 | ⚠️ |

## 四、推荐的最终优化架构（全部独立实现，不复制 GPL/无许可代码）

核心思想（从各项目提炼的共识）：**把"识别出什么字"与"读到哪个位置"解耦——识别层允许出错，定位层用容错对齐 + 置信度 + 三层位置状态保证稳健跟随。**

```
┌─ ASR 层（保持 sherpa-onnx wasm + webspeech 双引擎）
│   + 热词增强：从当前稿件自动生成区分度词表 → sherpa hotwordsFile
│     （open-prompter 思路，中文重写打分；直接降低错字率）
├─ 匹配层（纯函数 scriptMatcher，重写为拼音加权 LCS）
│   - 稿件 token 预处理：附无声调拼音
│   - 匹配代价：同字 1.0 > 同拼音(无声调) 0.85 > 其他 0
│   - 加权 LCS/局部对齐 + 乱码豁免分母（已实现，保留）
│   - 词频/区分度权重（IDF 式：罕用字权重高）
│   - 动态窗口：跟随态 24 token；失锚态扩至 120 重扫
│   - 命中数 ≥2 下限、只前进、乱码豁免（已实现，保留）
├─ 位置状态层（新增 useFollowPosition，三层分离）
│   - confirmed：连续 2 帧一致提案才确认（VoiceCue 两 final 思想）
│   - preview：软尾只读探针（只向前、末词锚定），驱动视觉
│   - confidence：LCS 得分 × 命中密度 × 提案一致性 × 音量门控状态
│   - confidence 低 → 冻结（不推进不回退，显示"跟读中/已脱稿"状态）
│   - 脱稿检测：低置信持续 5s → 全文重锚定扫描（最强一致锚点 + 二次确认）
│   - 语速外推：confirmed 位置 + wps × 0.4s（preview 层用），静音 0.8s 收回
├─ 滚动层（TeleprompterDisplay，升级）
│   - 目标 = preview 位置的行级 offsetTop（二分，已实现）
│   - 临界阻尼弹簧（tau 0.35 收敛 → 0.13 到位）替换固定 lerp
│   - 追赶地板 0.6×maxVel（maxVel = 字号×6，efir 公式），杜绝"爬行感"
└─ 模型可选项
    - 引擎下拉增加"本地大模型（190MB）"档（精度升级路径）
    - 热词增强开关
```

## 五、分阶段实施计划

### 阶段 1：拼音加权匹配核心（预计收益最大，直击 40-50% 错字）
1. 稿件/识别 token 附无声调拼音（内置常用字拼音映射表，MIT 来源或自生成；生僻字回退原字精确匹配）
2. matchForward 升级加权 LCS：同字 1.0 / 同拼音 0.85 / 其他 0；乱码豁免分母保留
3. 自测扩充：同音错字（玖/九、在/再、帐/账）、拼音命中、混合场景
- 验收：真实朗读错字率 40% 场景下 matched 推进覆盖率 ≥ 90%（当前 ~70%）

### 阶段 2：三层位置状态 + 置信度 + 冻结
1. 新增 useFollowPosition：confirmed/preview/confidence 状态机
2. confirmed = 连续 2 帧一致提案；preview = 只读探针驱动视觉
3. confidence 综合评分与低置信冻结；状态显示在调试面板（跟读中/冻结/已脱稿）
- 验收：抖动场景（快读+错字）下 matched 单调且无假前进；脱稿提示出现

### 阶段 3：脱稿重定位 + 动态窗口 + 停顿处理
1. 低置信持续 5s → 全文重锚定（最强锚点 + 二帧确认；VoiceCue 歧义拒绝）
2. 动态窗口：跟随 24 / 失锚 120；停顿 0.8s 收回 preview 外推
3. 漏读/跳读：LCS 天然支持（已验证）；重复朗读：只前进（已实现）
- 验收：跳读 2 句后 5s 内重锚；漏读一句不影响后续跟随

### 阶段 4：滚动升级 + 识别精度增强
1. 弹簧滚动（临界阻尼）+ 追赶地板 + wps 外推
2. 稿件热词自动生成 → sherpa hotwordsFile（open-prompter 中文重写打分）
3. 引擎下拉增加 190MB 大模型档（可选下载）
- 验收：主观滚动无突跳；热词开启后同稿错字率下降

## 六、许可证合规结论

- **GPL-3.0（Suflyor、prompter）**：仅学习算法原理与参数策略，全部代码独立实现 ✅（本方案如此执行）
- **MIT（open-prompter、efir）**：可复用，需保留版权声明（拼音映射表若取自 MIT 项目同此）
- **VoiceCue（UNLICENSED）**：仅参考设计思想，零代码复制 ✅
- 本项目 MIT 许可与上述合规策略不冲突

## 七、风险与回归保护

- 现有可运行版本保留在 feature 分支（14+ 提交可回滚）；阶段 1-4 全部落在 scriptMatcher/useVoiceFollow/TeleprompterDisplay 三个文件内，逐阶段独立提交
- 匹配层改动用 node 自测（scriptMatcher.js 内置 11 用例）+ 真人朗读实测双重回归
- 阶段 1 完成即可独立验收（不依赖后续阶段）
