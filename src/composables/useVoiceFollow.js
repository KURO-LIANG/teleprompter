import { ref, computed, watch } from 'vue'
import { useAsrEngine } from './useAsrEngine.js'
import { useAudioCapture } from './useAudioCapture.js'
import { useSpeechRecognition } from './useSpeechRecognition.js'
import { tokenizeRecText, matchForward, charPairWeight } from '../utils/scriptMatcher.js'
import { generateHotwords } from '../utils/hotwords.js'

const STORAGE_KEY = 'teleprompter.voiceFollow'
const ENGINE_KEY = 'teleprompter.voiceFollowEngine'

// 编排层状态机（design.md §2）：
//   off ──toggle(用户手势)──▶ loading ──就绪──▶ ready ──进入提词──▶ listening
//   loading/ready/listening ──引擎或采集出错──▶ error（App 据 voiceActive=false 回退时间滚动，AC5）
//   endPrompting：listening ──▶ ready；toggle：off ▶ 启动 / error ▶ 复位重试 / 其余 ▶ off
// 开关与引擎选择持久化 localStorage（R3：不进 WS sync 消息）
//
// 双引擎：
//   local     sherpa-onnx WASM 本地离线识别（WebAudio 采集链路 + Worker）
//   webspeech 浏览器原生 Web Speech API（Chrome/Edge 自带，麦克风由浏览器内部
//             调优，无自定义 WebAudio 链路；Chrome 需可达 Google，Edge 走
//             微软服务国内可用）。两引擎共用同一套尾部锚定匹配与滚动管线。
//
// ═══ 位置状态机（阶段 2+3：三层位置分离，替代原 matchedIndex 单值 + pending 双档）═══
//
//   partial ──matchForward──▶ 提案 { index, score }
//                                │
//         ┌──────────────────────┼────────────────────────┐
//         ▼                      ▼                        ▼
//   previewIndex（预览层）  pending 确认累积          followConfidence（0-1）
//   每条 partial 的最优     ├ score≥0.8 且密度≥0.4    = 0.5·LCS + 0.2·命中密度
//   对齐终点；只读探针、    │  （密度门防乱码豁免虚高）+ 0.2·提案一致性 + 0.1·音频有效
//   单调不回退、不写回      ├ ±6 连续2帧且 best≥0.55   <0.35 → frozen；≥0.5 → 解冻
//   confirmed ≤ preview    └ ±6 连续3帧（纯<0.55弱档）
//                                │ confirmedIndex（确认层，唯一推进源）
//                                │  = matchedIndex（App 兼容导出名不变）
//                                ▼
//                 ┌─ follow ──5s 有语音且无确认──▶ offscript ──┐
//                 │    ▲                                      │ 全稿 LCS 扫描（2s 节流）
//                 │    └──── 重锚成功（锚点≥0.5 且两帧一致）───┤
//                 └─ frozen（低置信冻结：confirmed 不推进，    │
//                            提案只进 preview）◀─置信度≥0.5──┘（重锚成功回 follow）
//
//   动态窗口：follow/frozen 匹配窗口 40（小窗防远跳）；offscript 全稿扫描（window=全稿）
//   停顿：micLevel < 门控阈值持续 3s → preview 收回到 confirmed（confirmed 不动；
//         webspeech 拿不到 PCM 电平，无停顿检测，preview 天然只随 partial 前进）
//   手动拖拽 onManualPosition：三层绝对对齐并回 follow（用户优先）
//
// 确认/置信度/脱稿/重锚等纯逻辑抽为**可导出纯函数**（useVoiceFollow 之前的顶层导出），
// node 可直接 import 注入模拟 partial 序列自测；useVoiceFollow 本体依赖 vue/Worker，
// 仅在浏览器运行。

// ── 位置状态机参数 ──
export const FOLLOW_WINDOW = 40           // follow/frozen 态匹配窗口（小窗防远跳）
export const MATCH_TAIL_TOKENS = 10       // 跟随态参与匹配的识别尾部 token 数
export const REANCHOR_TAIL_TOKENS = 12    // offscript 全稿扫描的识别尾部 token 数
export const PROPOSAL_NEAR_TOLERANCE = 6  // "同一提案"判定容差（±6 内视为同一处）
export const CONFIRM_STRONG_SCORE = 0.8   // 单条 partial 强匹配立即确认门
export const CONFIRM_SCORE = 0.55         // 两帧确认的分数门（沿用旧"立即档"阈值）
export const WEAK_CONFIRM_FRAMES = 3      // 纯弱提案（<0.55）需要的连续帧数（旧候选档）
export const REANCHOR_MIN_SCORE = 0.5     // 全稿重锚锚点分数门
export const MIN_STRONG_DENSITY = 0.4     // 强匹配（单帧确认/强重锚）的命中密度门
export const REANCHOR_SCAN_INTERVAL_MS = 2000 // 全稿扫描节流（每 2s 最多一次）
export const OFFSCRIPT_AFTER_MS = 5000    // 有语音输入且无确认持续该时长 → offscript
export const SPEECH_FRESH_MS = 2000       // 距上次语音证据 2s 内视为"正在说话"
export const PAUSE_MS = 3000              // micLevel 低于门控持续该时长 → 停顿
export const MIC_GATE_LEVEL = 0.01        // micLevel（RMS）门控阈值
export const CONF_FREEZE_BELOW = 0.35     // 低置信冻结门
export const CONF_UNFREEZE_ABOVE = 0.5    // 解冻门
export const CONF_INIT = 0.7              // 复位/重锚/手动定位后的初始置信度
export const CONF_EMA_ALPHA = 0.3         // 置信度指数平滑的新证据权重
export const CONF_WEIGHTS = { lcs: 0.5, density: 0.2, consistency: 0.2, audio: 0.1 }
export const REC_TAIL_BUFFER_CHARS = 120  // 累积识别缓冲上限（重锚取尾部，字符数）

// ═══ 纯逻辑（node 直测入口，零 vue/DOM 依赖）═══

export function clamp01(v) {
  if (!(v > 0)) return 0 // NaN / 负数归 0
  return v > 1 ? 1 : v
}

// ① 提案确认（confirmedIndex 的唯一推进判定）
// proposal: { index, score, density? } | null（null = 本条 partial 无候选提案；
//   density = 命中密度，用于强匹配门的防虚高——乱码豁免分母会把"少数常见字
//   命中 + 大量窗外乱码"的识别串分数抬到 0.8+（如跳读时小窗内 2-3 个"需要/进"
//   级联爬行），单帧确认必须要求足够比例的 spoken token 落进对齐段）
// pending:  { index, count, best } | null（在途确认累积）
// 规则（VoiceCue"两 final"适配到 sherpa 无 final 的现实）：
//   score ≥ 0.8 且密度 ≥ 0.4           → 单条强匹配立即确认
//   ±6 内连续 2 条且累计 best ≥ 0.55   → 确认（0.55 档两帧）
//   ±6 内连续 3 条（全程 <0.55 弱档）   → 确认（0.45 候选档三帧，比旧两帧更稳）
//   密度 < 0.4（多数 spoken token 落在窗外）→ 一律不确认（只累积）
//   ±6 外                             → 新提案重新计数
// 返回 { confirm, pending }：pending 为调用方应保存的新累积状态
export function resolveProposalConfirm(proposal, pending, opts = {}) {
  const near = opts.nearTolerance != null ? opts.nearTolerance : PROPOSAL_NEAR_TOLERANCE
  const strong = opts.strongScore != null ? opts.strongScore : CONFIRM_STRONG_SCORE
  const gate = opts.confirmScore != null ? opts.confirmScore : CONFIRM_SCORE
  const weakFrames = opts.weakFrames != null ? opts.weakFrames : WEAK_CONFIRM_FRAMES
  const minDensity = opts.minStrongDensity != null ? opts.minStrongDensity : MIN_STRONG_DENSITY
  if (!proposal) return { confirm: false, pending: null }
  // 密度门（所有确认路径共用）：spoken token 大部分落在对齐段外时，无论分数
  // 多高都不确认——乱码豁免分母会放大"少数常见字命中"的分数，两帧/三帧的
  // 时间一致性挡不住 stationary 虚高提案
  const densityOk = clamp01(proposal.density == null ? 1 : proposal.density) >= minDensity
  if (proposal.score >= strong && densityOk) return { confirm: true, pending: null }
  if (pending && Math.abs(proposal.index - pending.index) <= near) {
    const best = Math.max(pending.best, proposal.score)
    const count = pending.count + 1
    if (densityOk && count >= (best >= gate ? 2 : weakFrames)) return { confirm: true, pending: null }
    return { confirm: false, pending: { index: proposal.index, count, best } }
  }
  return { confirm: false, pending: { index: proposal.index, count: 1, best: proposal.score } }
}

// ② 命中密度：识别尾部 token 在**尾部锚定段** [toIdx-tail+1, toIdx] 内的命中占比
//（同字或拼音权重 > 0 计命中；衡量"最后 K 个 spoken token 是否紧贴对齐终点"）。
// 段取尾部锚定而非 [baseline+1, toIdx]：跨大步的对齐（假前进）会把远离终点的
// 稀疏命中也算进来抬高密度；尾部锚定段内命中散布越稀疏，密度越低——正是
// "识别串大半是窗外乱码、靠两三个常见字撑起虚高分数"的照妖镜。
export function computeHitDensity(recCleans, tokens, toIdx) {
  if (!Array.isArray(recCleans) || !Array.isArray(tokens) || !tokens.length) return 0
  const recs = recCleans.filter((c) => c)
  if (!recs.length) return 0
  const hi = Math.min(tokens.length - 1, Math.floor(toIdx))
  const lo = Math.max(0, hi - recs.length + 1)
  if (hi < 0) return 0
  let hits = 0
  for (let i = 0; i < recs.length; i++) {
    const rc = recs[i]
    for (let j = lo; j <= hi; j++) {
      const sc = tokens[j] && tokens[j].clean
      if (!sc) continue
      if (rc === sc || charPairWeight(rc, sc) > 0) { hits++; break }
    }
  }
  return hits / recs.length
}

// ③ 跟读置信度：四分量加权综合 + 指数平滑（每条 partial 调用一次）
// components: { lcsScore, hitDensity, proposalConsistency, audioValid }
//   proposalConsistency：连续提案相邻=1 / 跳变=0 / 无前帧提案=0.5（中性）
export function computeFollowConfidence(components, prev, alpha = CONF_EMA_ALPHA) {
  const w = CONF_WEIGHTS
  const raw = w.lcs * clamp01(components.lcsScore)
    + w.density * clamp01(components.hitDensity)
    + w.consistency * clamp01(components.proposalConsistency)
    + w.audio * (components.audioValid ? 1 : 0)
  const base = typeof prev === 'number' && prev >= 0 && prev <= 1 ? prev : CONF_INIT
  return clamp01(base + (raw - base) * alpha)
}

// ④ 脱稿判定：距上次确认 ≥5s 且最近 2s 内有语音输入（partial 即语音证据）
export function shouldEnterOffscript(now, lastConfirmAt, lastSpeechAt, opts = {}) {
  const after = opts.offscriptAfterMs != null ? opts.offscriptAfterMs : OFFSCRIPT_AFTER_MS
  const fresh = opts.speechFreshMs != null ? opts.speechFreshMs : SPEECH_FRESH_MS
  return now - lastConfirmAt >= after && now - lastSpeechAt <= fresh
}

// ⑤ 全稿重锚接受（Suflyor/VoiceCue 歧义拒绝的可用近似）：
//   score ≥ 0.8 且密度 ≥0.4 → 单次扫描强锚点直接接受（密度门防"少数常见字
//   在全文某处虚高命中"的误跳——全文扫描窗口大，该风险比跟随态更高）
//   连续两次扫描提案落在 ±6 内且两次分数都 ≥0.5 → 接受（两帧一致 = 消歧）
//   其余（弱锚点/位置漂移）→ 更新 pending 等下一次扫描
export function resolveReanchor(proposal, pending, opts = {}) {
  const near = opts.nearTolerance != null ? opts.nearTolerance : PROPOSAL_NEAR_TOLERANCE
  const minScore = opts.minAnchorScore != null ? opts.minAnchorScore : REANCHOR_MIN_SCORE
  const strong = opts.strongScore != null ? opts.strongScore : CONFIRM_STRONG_SCORE
  const minDensity = opts.minStrongDensity != null ? opts.minStrongDensity : MIN_STRONG_DENSITY
  if (!proposal) return { accept: false, pending: null }
  // 密度门：全文扫描窗口大，"少数常见字虚高命中"风险比跟随态更高，接受帧必须
  // 达到密度门（两帧一致路径同样适用）
  const densityOk = clamp01(proposal.density == null ? 1 : proposal.density) >= minDensity
  if (proposal.score >= strong && densityOk) return { accept: true, pending: null }
  if (pending && Math.abs(proposal.index - pending.index) <= near) {
    if (densityOk && pending.best >= minScore && proposal.score >= minScore) {
      return { accept: true, pending: null }
    }
    return { accept: false, pending: { index: proposal.index, best: Math.max(pending.best, proposal.score) } }
  }
  return { accept: false, pending: { index: proposal.index, best: proposal.score } }
}

// ⑥ partial 增量提取（最长公共前缀法）：累积识别缓冲只追加新出现的尾部。
// sherpa/webspeech 的 partial 在 utterance 内累积、端点后重置——LCP 法对两种
// 情形都退化为"追加新增后缀"或"空增量"，不会重复堆积。
export function extractRecIncrement(prevText, text) {
  const p = String(prevText == null ? '' : prevText)
  const t = String(text == null ? '' : text)
  if (!t) return ''
  if (!p) return t
  const n = Math.min(p.length, t.length)
  let lcp = 0
  while (lcp < n && p[lcp] === t[lcp]) lcp++
  return t.slice(lcp)
}

// ⑦ 停顿判定：距上次麦克风有效电平 ≥ pauseMs
export function isMicPaused(now, lastLoudAt, pauseMs = PAUSE_MS) {
  return now - lastLoudAt >= pauseMs
}

export function useVoiceFollow() {
  const localEngine = useAsrEngine()
  const capture = useAudioCapture()
  const webspeech = useSpeechRecognition('zh-CN')

  const enabled = ref(false)
  try {
    enabled.value = localStorage.getItem(STORAGE_KEY) === '1'
  } catch (e) { /* 隐私模式等 localStorage 不可用，保持默认关闭 */ }

  const engineMode = ref('local') // 'local' | 'webspeech'
  try {
    const saved = localStorage.getItem(ENGINE_KEY)
    if (saved === 'webspeech' || saved === 'local') engineMode.value = saved
  } catch (e) { /* 忽略 */ }

  const phase = ref('off') // off | loading | ready | listening | error
  const errorMessage = ref('')
  // ── 三层位置状态（阶段 2）──
  // confirmedIndex：确认层，唯一推进源；导出名保持 matchedIndex（App/Display 不改）
  const confirmedIndex = ref(-1)
  // previewIndex：预览层，每条 partial 的最优对齐终点（只读探针，单调不回退）
  const previewIndex = ref(-1)
  // 跟读置信度（0-1，每条 partial 指数平滑更新）
  const followConfidence = ref(CONF_INIT)
  // 跟随状态：follow（跟随中）/ frozen（低置信冻结）/ offscript（脱稿，待重锚）
  const followState = ref('follow')
  const lastRecognized = ref('')
  // 最近一块 PCM 的 RMS（调试面板"音量"用：0 = 麦克风没声，>0 = 声音已进链路；
  // webspeech 引擎拿不到 PCM，恒为 null → 调试面板不显示音量，也无停顿检测）
  const micLevel = ref(null)
  // 是否处于提词模式（beginPrompting/endPrompting 维护，驱动 ready 自动开始监听）
  const prompting = ref(false)

  const progress = computed(() => (engineMode.value === 'local' ? localEngine.progress.value : 100))

  // matcher 游标：baseline = 稿件 token 下标（只前进），恒等于 confirmedIndex
  // 注：不用"已消费前缀"游标——zipformer 的 partial 会回改前缀（如 今天三→今天天），
  // 前缀一改消费游标就永久错位。改用识别尾部锚定（见 handleRecognized）。
  // preview 只读、不写回 baseline（三层分离的核心：预测失败不污染确认状态）。
  let tokens = []
  let baseline = -1

  // ── 热词接线（阶段 4c）──
  // sherpa-onnx 热词只在 recognizer 创建时可配（glue 无运行时 setHotwords 导出），
  // 稿件变化后需"销毁 → 按新热词重建"。从简实现：dirty 标记 + 下次 init 前重建
  // （重建期间无法识别：小档数秒、大档 190MB 数十秒——权衡见 initLocalEngine 注释）
  let hotwordsDirty = false

  // 确认/重锚在途状态与时间戳（resetFollowPosition 统一复位）
  let pending = null          // { index, count, best } 跟随态确认累积
  let reanchorPending = null  // { index, best } offscript 全稿重锚累积
  let prevProposalIndex = null // 上一条有效提案位置（置信度一致性分量）
  let recTailBuffer = ''      // 累积识别文本尾部（LCP 增量维护，重锚取尾 12 token）
  let lastRawPartial = ''     // 上一条原始 partial（LCP 计算）
  let lastConfirmAt = 0       // 上次确认时刻（offscript 5s 计时基准）
  let lastSpeechAt = 0        // 上次语音证据时刻（有效 partial）
  let lastFullScanAt = 0      // 上次全稿扫描时刻（2s 节流）
  let lastLoudAt = 0          // 上次 micLevel > 门控时刻（停顿 3s 计时基准）
  let pauseFired = false      // 本次停顿已处理（回到有声后复位）

  function persistEnabled() {
    try {
      localStorage.setItem(STORAGE_KEY, enabled.value ? '1' : '0')
    } catch (e) { /* 忽略持久化失败 */ }
  }

  function persistEngine() {
    try {
      localStorage.setItem(ENGINE_KEY, engineMode.value)
    } catch (e) { /* 忽略 */ }
  }

  function setFollowState(next) {
    if (followState.value === next) return
    followState.value = next
    console.log('[语音跟随] 状态:', next)
  }

  // 全部位置状态复位（重开从头；与 Display resetScroll 的"从头开始"同步）
  function resetFollowPosition() {
    const now = performance.now()
    baseline = -1
    confirmedIndex.value = -1
    previewIndex.value = -1
    followConfidence.value = CONF_INIT
    pending = null
    reanchorPending = null
    prevProposalIndex = null
    recTailBuffer = ''
    lastRawPartial = ''
    lastConfirmAt = now
    lastSpeechAt = now
    lastFullScanAt = 0
    lastLoudAt = now
    pauseFired = false
    setFollowState('follow')
  }

  function resetCursors() {
    resetFollowPosition()
  }

  function collectCleans(toks) {
    const out = []
    for (let i = 0; i < toks.length; i++) if (toks[i].clean) out.push(toks[i].clean)
    return out
  }

  function acceptIndex(index, score) {
    baseline = index
    confirmedIndex.value = index
    // 不变式：confirmed ≤ preview
    if (previewIndex.value < index) previewIndex.value = index
    console.log('[语音跟随] 匹配 → 第', index, '字 · score', score.toFixed(2))
  }

  // ── partial → 尾部锚定 LCS 匹配 + 三层位置状态推进 ──
  // partial 是累积文本且会回改前缀（今天三→今天天），所以每次只用**最新鲜的
  // 尾部 K 个 token** 在 baseline 之后的窗口内做 LCS 对齐：
  //   follow/frozen：窗口 40（小窗防远跳），尾 10 token
  //   offscript    ：全稿扫描（window=全稿），取累积识别缓冲尾 12 token，2s 节流
  function handleRecognized(text) {
    if (!text) return
    console.log('[语音跟随] 识别到:', JSON.stringify(text))
    // 累积识别缓冲始终跟踪（LCP 增量），供脱稿重锚取"累积识别尾部"
    recTailBuffer = (recTailBuffer + extractRecIncrement(lastRawPartial, text)).slice(-REC_TAIL_BUFFER_CHARS)
    lastRawPartial = text
    if (!tokens.length || phase.value !== 'listening') return
    const toks = tokenizeRecText(text)
    if (!toks.length) return
    const recCleans = collectCleans(toks)
    if (!recCleans.length) return
    lastRecognized.value = text

    const now = performance.now()
    lastSpeechAt = now // 有效 partial 即语音输入证据（两引擎通用）

    const offscript = followState.value === 'offscript'

    // ── 匹配：动态窗口 ──
    let r = null
    let tailCleans = []
    if (!offscript) {
      tailCleans = recCleans.slice(-MATCH_TAIL_TOKENS)
      r = matchForward(tailCleans, tokens, baseline, { window: FOLLOW_WINDOW })
    } else if (now - lastFullScanAt >= REANCHOR_SCAN_INTERVAL_MS) {
      // 全稿扫描每 2s 最多一次；两次扫描间不做小窗匹配（脱稿时小窗内无候选）
      lastFullScanAt = now
      const bufCleans = collectCleans(tokenizeRecText(recTailBuffer))
      if (bufCleans.length >= 2) {
        tailCleans = bufCleans.slice(-REANCHOR_TAIL_TOKENS)
        r = matchForward(tailCleans, tokens, baseline, { window: tokens.length })
      }
    }

    // ── 命中密度（置信度分量 + 确认门的防虚高依据，尾部锚定段验证）──
    const density = r ? computeHitDensity(tailCleans, tokens, r.newIndex) : 0

    // ── 跟读置信度（每条 partial 更新，指数平滑）──
    const audioValid = micLevel.value == null
      ? true // webspeech 无 PCM 电平：能出 partial 即音频有效
      : (micLevel.value > MIC_GATE_LEVEL || now - lastLoudAt < SPEECH_FRESH_MS)
    let consistency = 0 // 无提案 = 0（负证据）
    if (r) {
      consistency = prevProposalIndex == null ? 0.5
        : (Math.abs(r.newIndex - prevProposalIndex) <= PROPOSAL_NEAR_TOLERANCE ? 1 : 0)
    }
    followConfidence.value = computeFollowConfidence({
      lcsScore: r ? r.score : 0,
      hitDensity: density,
      proposalConsistency: consistency,
      audioValid
    }, followConfidence.value)

    // ── 冻结/解冻（只在 follow/frozen 间；offscript 仅由重锚退出）──
    if (followState.value === 'follow' && followConfidence.value < CONF_FREEZE_BELOW) {
      pending = null // 确认信用只在 follow 态累积，冻结即作废在途提案
      setFollowState('frozen')
    } else if (followState.value === 'frozen' && followConfidence.value >= CONF_UNFREEZE_ABOVE) {
      setFollowState('follow')
    }

    // ── preview：只读探针，单调不回退（冻结/脱稿态同样更新，驱动视觉预览）──
    if (r) {
      if (r.newIndex > previewIndex.value) previewIndex.value = r.newIndex
      prevProposalIndex = r.newIndex
    }

    if (!offscript) {
      // ── confirmed 推进：仅在 follow 态（frozen 提案只进 preview，§4）──
      if (r && followState.value === 'follow') {
        const res = resolveProposalConfirm({ index: r.newIndex, score: r.score, density }, pending)
        pending = res.pending
        if (res.confirm) {
          acceptIndex(r.newIndex, r.score)
          lastConfirmAt = now
        }
      }
      // ── 脱稿检测：listening 且连续 5s（有语音输入 且 无提案达确认条件）──
      if (followState.value !== 'offscript'
          && shouldEnterOffscript(now, lastConfirmAt, lastSpeechAt)) {
        pending = null
        reanchorPending = null
        setFollowState('offscript')
      }
    } else if (r) {
      // ── 全稿重锚：锚点分数 ≥0.5 且连续 2 次扫描提案一致（歧义拒绝）才跳 ──
      const res = resolveReanchor({ index: r.newIndex, score: r.score, density }, reanchorPending)
      reanchorPending = res.pending
      if (res.accept) {
        acceptIndex(r.newIndex, r.score)
        followConfidence.value = CONF_INIT // 新锚点重新起算，避免立刻被旧低分冻结
        lastConfirmAt = now
        console.log('[语音跟随] 重锚 → 第', r.newIndex, '字 · score', r.score.toFixed(2),
          '（全稿重锚 · lastRecognized:', JSON.stringify(lastRecognized.value), '）')
        setFollowState('follow')
      }
    }
  }

  function enterError(message) {
    phase.value = 'error'
    errorMessage.value = message || '语音跟随出错'
  }

  // ── local 引擎 init（热词接线点，4c）──
  // 热词由当前稿件生成，随 init 透传给 worker（写虚拟 FS /hotwords.txt +
  // 创建识别器时启用，并切换 modified_beam_search 解码）。
  // 发起 init 即视为热词已对齐当前稿件（dirty 清除）；生成异常/无可用热词时
  // 传空串，引擎保持 greedy_search 无热词行为。识别效果留待真人测试回归。
  function initLocalEngine() {
    let hotwords = ''
    try {
      hotwords = generateHotwords(tokens)
    } catch (e) {
      console.warn('[语音跟随] 热词生成失败，本次不带热词:', e)
    }
    hotwordsDirty = false
    localEngine.init({ hotwords })
  }

  // ── 启动链：local = capture.start（须在用户手势调用栈内）→ engine.init → ready ──
  //            webspeech = recognition.start()（浏览器内部管理麦克风）→ listening
  async function startUp() {
    enabled.value = true
    persistEnabled()
    errorMessage.value = ''
    lastRecognized.value = ''
    resetCursors()

    if (engineMode.value === 'webspeech') {
      if (!webspeech.isSupported.value) {
        enterError('当前浏览器不支持 Web Speech 识别（请用 Chrome/Edge）')
        return
      }
      phase.value = 'ready'
      webspeech.start()
      return
    }

    phase.value = 'loading'
    try {
      await capture.start()
    } catch (e) {
      enterError(capture.errorMessage.value || '麦克风不可用')
      return
    }
    if (localEngine.state.value === 'ready') {
      if (hotwordsDirty) {
        // 引擎热态但稿件已变：热词只建时可配，销毁 worker 按新热词重建
        localEngine.destroy()
      } else {
        // 模型上次已加载完成（engine 复用），无需再 init，直接就绪
        phase.value = 'ready'
        if (prompting.value) localEngine.start()
        return
      }
    }
    initLocalEngine()
  }

  function shutdown() {
    enabled.value = false
    persistEnabled()
    phase.value = 'off'
    if (engineMode.value === 'webspeech') {
      webspeech.stop()
    } else {
      localEngine.stop()
      capture.stop()
    }
    resetCursors()
    lastRecognized.value = ''
    errorMessage.value = ''
  }

  // 用户手势入口：off → 启动；error → 复位重试；其余 → 关闭
  function toggle() {
    if (phase.value === 'off') {
      startUp()
    } else if (phase.value === 'error') {
      shutdown()
      if (engineMode.value === 'local') localEngine.destroy() // 错误态 worker 可能已崩溃，销毁后重建再重试
      startUp()
    } else {
      shutdown()
    }
  }

  // 运行中切换引擎：先停当前，再按新模式重启（若此前是开启状态）
  function setEngineMode(mode) {
    if (mode !== 'local' && mode !== 'webspeech') return
    if (mode === engineMode.value) return
    const wasOn = enabled.value && phase.value !== 'off'
    const wasPrompting = prompting.value
    if (phase.value !== 'off') shutdown()
    engineMode.value = mode
    persistEngine()
    if (wasOn) {
      startUp().then(() => {
        if (wasPrompting && phase.value === 'ready' && engineMode.value === 'local') localEngine.start()
        if (wasPrompting && phase.value === 'ready' && engineMode.value === 'webspeech') webspeech.start()
      })
    }
  }

  // 进入提词联动：ready → 开始监听；error → 重试入口；off+enabled → 完整启动；
  // loading 时不动作，加载完成后由引擎状态 watcher 自动 start
  function beginPrompting() {
    prompting.value = true
    if (!enabled.value) return
    // 每次进入提词都是一次全新朗读：匹配游标与识别缓存归零
    // （与 Display resetScroll 的"从头开始"同步；上一轮的 matched 残留会让
    //  重头念的内容落在窗口之外，匹配永久卡死且画面弹回旧位置）
    // 三层位置状态一并复位（preview/置信度/跟随状态/计时基准）
    resetCursors()
    lastRecognized.value = ''
    if (phase.value === 'ready') {
      if (engineMode.value === 'local' && hotwordsDirty) {
        // 下次 start 前用新热词重建识别器；重建完成后由 localEngine.state
        // watcher（s === 'ready' && prompting）自动开始监听
        localEngine.destroy()
        initLocalEngine()
      } else if (engineMode.value === 'webspeech') webspeech.start()
      else localEngine.start()
    } else if (phase.value === 'error') {
      shutdown()
      if (engineMode.value === 'local') localEngine.destroy()
      startUp()
    } else if (phase.value === 'off') {
      startUp()
    }
  }

  // 退出提词联动：listening → 回 ready（引擎保持热态，再次进提词立即恢复监听）
  function endPrompting() {
    prompting.value = false
    if (phase.value === 'listening') {
      if (engineMode.value === 'webspeech') webspeech.stop()
      else localEngine.stop()
    }
  }

  // 手动拖拽/滚轮结束：三层位置绝对对齐当前行（idx < 0 忽略；仅语音激活时由 App 转发）
  function onManualPosition(idx) {
    if (typeof idx !== 'number' || idx < 0) return
    if (!prompting.value) return
    if (phase.value !== 'listening' && phase.value !== 'ready') return
    baseline = idx
    // 手动定位允许绝对设置（可回退），语音匹配仍只前进；
    // 用户优先：预览对齐、状态回 follow、计时基准重置
    confirmedIndex.value = idx
    previewIndex.value = idx
    pending = null
    reanchorPending = null
    prevProposalIndex = null
    followConfidence.value = CONF_INIT
    lastConfirmAt = performance.now()
    lastFullScanAt = 0
    setFollowState('follow')
  }

  // App 传入 tokens.value；文稿变化 → 游标全部重置（与 Display resetScroll 语义一致）
  function setTokens(arr) {
    tokens = Array.isArray(arr) ? arr : []
    resetCursors()
    if (engineMode.value === 'local' &&
        (localEngine.state.value === 'ready' || localEngine.state.value === 'listening')) {
      // 引擎已按旧稿件热词构建：标记 dirty，下次 start 前重建（init 带新热词）。
      // 监听中文稿变化不打断当前识别（重建成本高，权衡见 hotwordsDirty 注释）
      hotwordsDirty = true
    }
  }

  // ── 模型档位（4b，App/ControlPanel 经此中转；useAsrEngine 实例不外泄）──
  // setModelTier 内部已持久化 localStorage 并在 ready/listening 时销毁 worker
  // （状态回 idle）；这里补齐采集重启与 init 恢复链：startUp 走 loading → ready，
  // 期间重新拉取所选档位模型（小档数秒，大档 190MB 明显更久）
  function setModelTier(tier) {
    const changed = localEngine.setModelTier(tier)
    if (!changed) return
    if (engineMode.value !== 'local' || !enabled.value) return
    if (phase.value !== 'ready' && phase.value !== 'listening') return
    const wasPrompting = prompting.value
    capture.stop()
    startUp().then(() => {
      if (wasPrompting && phase.value === 'ready' && engineMode.value === 'local') localEngine.start()
    })
  }

  // ── local 引擎接线 ──
  localEngine.onPartial(handleRecognized)
  // 音频数据链路：采集 100ms PCM 块 → 引擎（feedPcm 内部校验 listening 态，未监听时安全丢弃）
  capture.onPcm((data) => {
    if (engineMode.value !== 'local') return
    // 先算电平再喂引擎：feedPcm 会 transfer buffer，之后 data 即 detached（length=0）
    let sum = 0
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i]
    micLevel.value = data.length ? Math.sqrt(sum / data.length) : 0
    // 停顿检测（阶段 3）：micLevel 连续 3s 低于门控 → preview 外推收回到 confirmed
    //（本文件内无语速外推，收回避语义 = preview 相关状态清零；confirmed 不受影响）
    const t = performance.now()
    if (micLevel.value > MIC_GATE_LEVEL) {
      lastLoudAt = t
      pauseFired = false
    } else if (!pauseFired && phase.value === 'listening' && isMicPaused(t, lastLoudAt)) {
      pauseFired = true
      if (previewIndex.value > confirmedIndex.value || pending || reanchorPending) {
        previewIndex.value = confirmedIndex.value
        pending = null
        reanchorPending = null
        console.log('[语音跟随] 停顿 3s，preview 收回')
      }
    }
    localEngine.feedPcm(data)
  })

  watch(localEngine.state, (s) => {
    if (engineMode.value !== 'local' || phase.value === 'off') return
    if (s === 'error') {
      enterError(localEngine.errorMessage.value || '语音识别引擎出错')
      return
    }
    if (s === 'ready') {
      phase.value = 'ready'
      if (prompting.value) localEngine.start()
    } else if (s === 'listening') {
      phase.value = 'listening'
    } else if (s === 'loading') {
      phase.value = 'loading'
    }
  })

  watch(capture.status, (st) => {
    if (engineMode.value !== 'local' || phase.value === 'off') return
    if (st === 'error') {
      enterError(capture.errorMessage.value || '麦克风不可用')
    }
  })

  // ── webspeech 引擎接线 ──
  // cumulative(finals) + interim 拼接为完整累积文本，与 local 的 partial 同语义
  watch([webspeech.lastResult, webspeech.interimResult], () => {
    if (engineMode.value !== 'webspeech') return
    const combined = (webspeech.lastResult.value || '') + (webspeech.interimResult.value || '')
    handleRecognized(combined)
  })

  watch(webspeech.isListening, (lis) => {
    if (engineMode.value !== 'webspeech' || phase.value === 'off' || phase.value === 'error') return
    phase.value = lis ? 'listening' : 'ready'
  })

  watch(webspeech.errorMessage, (m) => {
    if (engineMode.value !== 'webspeech' || !m || phase.value === 'off') return
    enterError(m)
  })

  // 收音设备切换（运行中热切换：重启采集，引擎不动）
  async function setMicDevice(deviceId) {
    const wasListening = phase.value === 'listening' || phase.value === 'ready'
    capture.setMicDevice(deviceId)
    if (wasListening && engineMode.value === 'local') {
      await capture.stop()
      try {
        await capture.start()
        if (localEngine.state.value === 'ready' && prompting.value) localEngine.start()
      } catch (e) {
        enterError(capture.errorMessage.value || '麦克风切换失败')
      }
    }
  }

  return {
    enabled,
    engineMode,
    setEngineMode,
    modelTier: localEngine.modelTier,
    setModelTier,
    phase,
    progress,
    errorMessage,
    matchedIndex: confirmedIndex, // 确认层（兼容导出名）；previewIndex 预览层
    previewIndex,
    followConfidence,
    followState,
    lastRecognized,
    micLevel,
    micDevices: capture.micDevices,
    micDeviceId: capture.micDeviceId,
    setMicDevice,
    enumerateMics: capture.enumerateMics,
    toggle,
    beginPrompting,
    endPrompting,
    onManualPosition,
    setTokens
  }
}
