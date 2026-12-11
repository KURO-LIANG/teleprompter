import { ref, computed, watch } from 'vue'
import { useAsrEngine } from './useAsrEngine.js'
import { useAudioCapture } from './useAudioCapture.js'
import { tokenizeRecText, matchForward } from '../utils/scriptMatcher.js'

const STORAGE_KEY = 'teleprompter.voiceFollow'

// 编排层状态机（design.md §2）：
//   off ──toggle(用户手势)──▶ loading ──模型+wasm就绪──▶ ready ──进入提词──▶ listening
//   loading/ready/listening ──引擎或采集出错──▶ error（App 据 voiceActive=false 回退时间滚动，AC5）
//   endPrompting：listening ──▶ ready；toggle：off ▶ 启动 / error ▶ 复位重试 / 其余 ▶ off
// 开关持久化 localStorage（R3：不进 WS sync 消息）
export function useVoiceFollow() {
  const engine = useAsrEngine()
  const capture = useAudioCapture()

  const enabled = ref(false)
  try {
    enabled.value = localStorage.getItem(STORAGE_KEY) === '1'
  } catch (e) { /* 隐私模式等 localStorage 不可用，保持默认关闭 */ }

  const phase = ref('off') // off | loading | ready | listening | error
  const errorMessage = ref('')
  const matchedIndex = ref(-1)
  const lastRecognized = ref('')
  // 最近一块 PCM 的 RMS（调试面板"音量"用：0 = 麦克风没声，>0 = 声音已进链路）
  const micLevel = ref(0)
  // 是否处于提词模式（beginPrompting/endPrompting 维护，驱动 ready 自动开始监听）
  const prompting = ref(false)

  const progress = computed(() => engine.progress.value)

  // matcher 增量游标：baseline = 稿件 token 下标，consumed = 识别 token 已消费数
  let tokens = []
  let baseline = -1
  let consumed = 0

  function persistEnabled() {
    try {
      localStorage.setItem(STORAGE_KEY, enabled.value ? '1' : '0')
    } catch (e) { /* 忽略持久化失败 */ }
  }

  function resetCursors() {
    baseline = -1
    consumed = 0
    matchedIndex.value = -1
  }

  // ── partial → 增量匹配（契约指定用法）──
  // partial 为累积文本：toks = tokenizeRecText(partial)，只对 slice(consumed) 做前向匹配；
  // 成功则 baseline = r.newIndex、consumed += r.consumedRecTokens，null 则两者均不动（只前进，AC9）
  function handlePartial(text) {
    console.log('[语音跟随] 识别到:', JSON.stringify(text))
    if (!tokens.length || phase.value !== 'listening') return
    lastRecognized.value = text
    const toks = tokenizeRecText(text)
    // 端点重置后新文本比已消费前缀还短 → 识别流已被 reset，重新开始消费
    if (toks.length < consumed) consumed = 0
    const r = matchForward(toks.slice(consumed), tokens, baseline)
    if (!r) return
    baseline = r.newIndex
    consumed += r.consumedRecTokens
    matchedIndex.value = baseline
    console.log('[语音跟随] 匹配 → 第', baseline, '字 · score', r.score.toFixed(2))
  }

  function enterError(message) {
    phase.value = 'error'
    errorMessage.value = message || '语音跟随出错'
  }

  // ── 启动链：capture.start（须在用户手势调用栈内发起）→ engine.init → ready ──
  async function startUp() {
    enabled.value = true
    persistEnabled()
    errorMessage.value = ''
    lastRecognized.value = ''
    resetCursors()
    phase.value = 'loading'
    try {
      await capture.start()
    } catch (e) {
      enterError(capture.errorMessage.value || '麦克风不可用')
      return
    }
    if (engine.state.value === 'ready') {
      // 模型上次已加载完成（engine 复用），无需再 init，直接就绪
      phase.value = 'ready'
      if (prompting.value) engine.start()
      return
    }
    engine.init()
  }

  function shutdown() {
    enabled.value = false
    persistEnabled()
    phase.value = 'off'
    engine.stop()
    capture.stop()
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
      engine.destroy() // 错误态 worker 可能已崩溃，销毁后重建再重试
      startUp()
    } else {
      shutdown()
    }
  }

  // 进入提词联动：ready → 开始监听；error → 重试入口；off+enabled → 完整启动；
  // loading 时不动作，加载完成后由 engine.state watcher 自动 start
  function beginPrompting() {
    prompting.value = true
    if (!enabled.value) return
    if (phase.value === 'ready') {
      engine.start()
    } else if (phase.value === 'error') {
      shutdown()
      engine.destroy()
      startUp()
    } else if (phase.value === 'off') {
      startUp()
    }
  }

  // 退出提词联动：listening → 回 ready（引擎保持热态，再次进提词立即恢复监听）
  function endPrompting() {
    prompting.value = false
    if (phase.value === 'listening') {
      engine.stop()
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

  engine.onPartial(handlePartial)
  // 音频数据链路：采集 100ms PCM 块 → 引擎（feedPcm 内部校验 listening 态，未监听时安全丢弃）
  capture.onPcm((data) => {
    // 先算电平再喂引擎：feedPcm 会 transfer buffer，之后 data 即 detached（length=0）
    let sum = 0
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i]
    micLevel.value = data.length ? Math.sqrt(sum / data.length) : 0
    engine.feedPcm(data)
  })

  // 引擎状态 → phase 映射；就绪且处于提词模式时自动开始监听
  watch(engine.state, (s) => {
    if (phase.value === 'off') return
    if (s === 'error') {
      enterError(engine.errorMessage.value || '语音识别引擎出错')
      return
    }
    if (s === 'ready') {
      phase.value = 'ready'
      if (prompting.value) engine.start()
    } else if (s === 'listening') {
      phase.value = 'listening'
    } else if (s === 'loading') {
      phase.value = 'loading'
    }
  })

  // 采集错误（权限拒绝/设备占用等）→ error 态
  watch(capture.status, (st) => {
    if (phase.value === 'off') return
    if (st === 'error') {
      enterError(capture.errorMessage.value || '麦克风不可用')
    }
  })

  return {
    enabled,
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
