import { ref, computed, watch } from 'vue'
import { useAsrEngine } from './useAsrEngine.js'
import { useAudioCapture } from './useAudioCapture.js'
import { useSpeechRecognition } from './useSpeechRecognition.js'
import { tokenizeRecText, matchForward } from '../utils/scriptMatcher.js'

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
  const matchedIndex = ref(-1)
  const lastRecognized = ref('')
  // 最近一块 PCM 的 RMS（调试面板"音量"用：0 = 麦克风没声，>0 = 声音已进链路；
  // webspeech 引擎拿不到 PCM，恒为 null → 调试面板不显示音量）
  const micLevel = ref(null)
  // 是否处于提词模式（beginPrompting/endPrompting 维护，驱动 ready 自动开始监听）
  const prompting = ref(false)

  const progress = computed(() => (engineMode.value === 'local' ? localEngine.progress.value : 100))

  // matcher 游标：baseline = 稿件 token 下标（只前进）
  // 注：不用"已消费前缀"游标——zipformer 的 partial 会回改前缀（如 今天三→今天天），
  // 前缀一改消费游标就永久错位。改用识别尾部锚定（见 handlePartial）。
  let tokens = []
  let baseline = -1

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

  function resetCursors() {
    baseline = -1
    matchedIndex.value = -1
    clearPending()
  }

  // ── partial → 尾部锚定 LCS 匹配 ──
  // partial 是累积文本且会回改前缀（今天三→今天天），所以每次只用**最新鲜的
  // 尾部 K 个 token** 在 baseline 之后的窗口内做 LCS 对齐。两档接受：
  //   score ≥ 0.55 立即推进
  //   0.45~0.55    候选：同一位置（±6 内）连续 2 条 partial 提案才推进
  // （时间一致性平滑：真实朗读持续提案同一处，随机垃圾提案分散不会累积）
  const MATCH_TAIL_TOKENS = 10
  let pending = null // { index, count }

  function clearPending() {
    pending = null
  }

  function acceptIndex(index, score) {
    baseline = index
    matchedIndex.value = index
    console.log('[语音跟随] 匹配 → 第', index, '字 · score', score.toFixed(2))
  }

  function handleRecognized(text) {
    if (!text) return
    console.log('[语音跟随] 识别到:', JSON.stringify(text))
    if (!tokens.length || phase.value !== 'listening') return
    lastRecognized.value = text
    const toks = tokenizeRecText(text)
    if (!toks.length) return
    const r = matchForward(toks.slice(-MATCH_TAIL_TOKENS), tokens, baseline)
    if (!r) return
    if (r.score >= 0.6) {
      clearPending()
      acceptIndex(r.newIndex, r.score)
      return
    }
    if (pending && Math.abs(r.newIndex - pending.index) <= 6) {
      pending.index = r.newIndex
      pending.count++
      if (pending.count >= 2) {
        clearPending()
        acceptIndex(r.newIndex, r.score)
      }
    } else {
      pending = { index: r.newIndex, count: 1 }
    }
  }

  function enterError(message) {
    phase.value = 'error'
    errorMessage.value = message || '语音跟随出错'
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
      // 模型上次已加载完成（engine 复用），无需再 init，直接就绪
      phase.value = 'ready'
      if (prompting.value) localEngine.start()
      return
    }
    localEngine.init()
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
    resetCursors()
    lastRecognized.value = ''
    if (phase.value === 'ready') {
      if (engineMode.value === 'webspeech') webspeech.start()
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

  // 手动拖拽/滚轮结束：baseline 绝对对齐当前行（idx < 0 忽略；仅语音激活时由 App 转发）
  function onManualPosition(idx) {
    if (typeof idx !== 'number' || idx < 0) return
    if (!prompting.value) return
    if (phase.value !== 'listening' && phase.value !== 'ready') return
    baseline = idx
    // 手动定位允许绝对设置（可回退），语音匹配仍只前进
    matchedIndex.value = idx
  }

  // App 传入 tokens.value；文稿变化 → 游标全部重置（与 Display resetScroll 语义一致）
  function setTokens(arr) {
    tokens = Array.isArray(arr) ? arr : []
    resetCursors()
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

  return {
    enabled,
    engineMode,
    setEngineMode,
    phase,
    progress,
    errorMessage,
    matchedIndex,
    lastRecognized,
    micLevel,
    toggle,
    beginPrompting,
    endPrompting,
    onManualPosition,
    setTokens
  }
}
