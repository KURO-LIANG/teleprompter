import { ref, onUnmounted } from 'vue'

const WORKER_URL = '/asr-worker.js'

// 模型档位持久化（4b 阶段）：small 47MB（默认）/ large 189MB（离线可选下载，
// scripts/fetch-model-large.sh 落位 public/wasm/models-large/）
const MODEL_TIER_KEY = 'teleprompter.asrModel'

// 返回用户显式选择的档位；未选择（或 localStorage 不可用）返回 null = 自动档。
// 自动档在 init 时探测大模型是否已下载（见 resolveTier）。
function readModelTier() {
  try {
    const v = localStorage.getItem(MODEL_TIER_KEY)
    return v === 'large' || v === 'small' ? v : null
  } catch (e) {
    return null
  }
}

const LARGE_PROBE_URL = '/wasm/models-large/decoder.int8.onnx'

// 自动档：190MB 大模型已下载（scripts/fetch-model-large.sh）就用它，否则回 small。
// 实测低电平/有底噪的麦克风下 small 档几乎出不了可用文本，large 档能整句识别。
async function resolveTier() {
  try {
    const res = await fetch(LARGE_PROBE_URL, { method: 'HEAD', cache: 'force-cache' })
    return res.ok ? 'large' : 'small'
  } catch (e) {
    return 'small'
  }
}

// loading 期间的模拟进度：渐近逼近 92%，收到真实进度或 ready 后被取代
const SIMULATE_INTERVAL_MS = 250
const SIMULATE_CEIL = 92

// WASM SIMD 探测（R2：sherpa-onnx 为 SIMD 构建）。探针模块（wasm-feature-detect
// 标准探针）：函数类型 () -> v128，函数体 = i32.const 0; i8x16.splat; i8x16.add; end，
// 值类型与指令均依赖 SIMD 扩展——不支持 SIMD 的引擎（Safari/iPadOS < 16.4）validate
// 必为 false。已在 Node 核实：本探针在支持 SIMD 的引擎返回 true，同型无 v128 模块
// 返回 true（validate 本身可用），含 v128 的探针在非 SIMD 引擎语义为 false。
const SIMD_PROBE_BYTES = [
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
  10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11
]

// 导出供 Node 直跑自测（真/假两种结果路径）
export function detectSimdSupport() {
  try {
    return WebAssembly.validate(new Uint8Array(SIMD_PROBE_BYTES)) === true
  } catch (e) {
    return false
  }
}

// SIMD 不支持时的提示（经现有 error UI 展示并回退时间滚动，AC5 链路）
const SIMD_UNSUPPORTED_MESSAGE =
  '当前浏览器不支持本地语音识别（需 iPadOS/Safari 16.4+ 或最新 Chrome/Edge），语音跟随不可用，已回退普通滚动'

export function useAsrEngine() {
  const state = ref('idle') // idle | loading | ready | listening | error
  const progress = ref(0)
  const errorMessage = ref('')
  const modelTier = ref(readModelTier() || 'small') // 'small' | 'large'
  let tierChosen = readModelTier() !== null // 用户是否显式选过档位

  let worker = null
  let partialCallback = null
  let simulateTimer = null
  let hasRealProgress = false

  function onPartial(cb) {
    partialCallback = cb
  }

  function startSimulatedProgress() {
    stopSimulatedProgress()
    hasRealProgress = false
    progress.value = Math.max(progress.value, 1)
    simulateTimer = setInterval(() => {
      if (hasRealProgress) return
      progress.value += (SIMULATE_CEIL - progress.value) * 0.08
      if (progress.value < 1) progress.value = 1
    }, SIMULATE_INTERVAL_MS)
  }

  function stopSimulatedProgress() {
    if (simulateTimer) {
      clearInterval(simulateTimer)
      simulateTimer = null
    }
  }

  function createWorker() {
    // 经典 Worker（public/asr-worker.js，glue 不适合进 Vite 打包流程）
    worker = new Worker(WORKER_URL)
    worker.onmessage = (e) => {
      const msg = e.data
      if (!msg || !msg.type) return
      switch (msg.type) {
        case 'ready':
          stopSimulatedProgress()
          progress.value = 100
          if (state.value !== 'listening') state.value = 'ready'
          break
        case 'initError':
          stopSimulatedProgress()
          errorMessage.value = msg.message || '语音引擎初始化失败'
          state.value = 'error'
          break
        case 'partial':
          if (partialCallback && state.value === 'listening') {
            partialCallback(msg.text || '')
          }
          break
        case 'progress':
          if (state.value === 'loading') {
            hasRealProgress = true
            progress.value = Math.max(progress.value, Math.min(100, Math.round(msg.percent || 0)))
          }
          break
        case 'status':
          if (msg.state === 'listening' && state.value !== 'error') {
            state.value = 'listening'
          } else if (msg.state === 'ready' && state.value === 'listening') {
            state.value = 'ready'
          }
          break
        case 'diag':
          // Worker 侧自愈/心跳诊断（decode 异常与卡死都不会冒泡出 Worker）
          console.log('[asr-worker 诊断]', msg.info)
          break
      }
    }
    worker.onerror = (e) => {
      stopSimulatedProgress()
      errorMessage.value = `语音引擎运行出错: ${(e && e.message) || '脚本加载失败或运行时崩溃'}`
      state.value = 'error'
    }
  }

  // init 支持可选参数 { hotwords }（热词全文，任务 4c；档位 tier 走 localStorage，
  // 不经参数——两条路径不重叠）。modelDir 形态保留在 worker 侧兼容，主线程统一用 tier。
  async function init(opts) {
    if (state.value === 'loading' || state.value === 'ready' || state.value === 'listening') {
      return
    }
    // SIMD 能力门槛：不支持直接进入 error（App 据 phase=error 回退时间滚动并展示原因），
    // 不创建 Worker、不发起 60MB 模型加载
    if (!detectSimdSupport()) {
      state.value = 'error'
      errorMessage.value = SIMD_UNSUPPORTED_MESSAGE
      return
    }
    errorMessage.value = ''
    progress.value = 0
    if (!worker) createWorker()
    state.value = 'loading'
    startSimulatedProgress()
    const o = opts || {}
    const tier = tierChosen ? modelTier.value : await resolveTier()
    // 等待探测期间可能已被 destroy / 取消（state 离开 loading）
    if (state.value !== 'loading' || !worker) return
    modelTier.value = tier
    worker.postMessage({
      type: 'init',
      tier,
      hotwords: typeof o.hotwords === 'string' ? o.hotwords : ''
    })
  }

  // 切换模型档位：持久化 localStorage 并同步 ref。ready/listening 时引擎必须
  // 重建（模型不同），terminate worker 释放已加载模型，状态回 idle；
  // 返回是否发生档位变化，调用方（useVoiceFollow.setModelTier）据其决定是否
  // 走 startUp 重新 init 并恢复监听。loading 期间不允许切（UI 已禁用），
  // 防御性忽略：档位只写 ref/localStorage，不打断进行中的加载。
  function setModelTier(tier) {
    const t = tier === 'large' ? 'large' : 'small'
    tierChosen = true
    const changed = modelTier.value !== t
    modelTier.value = t
    try {
      localStorage.setItem(MODEL_TIER_KEY, t)
    } catch (e) { /* 忽略持久化失败 */ }
    if (changed && (state.value === 'ready' || state.value === 'listening')) {
      destroy()
    }
    return changed
  }

  function start() {
    if (state.value !== 'ready' || !worker) return
    state.value = 'listening'
    worker.postMessage({ type: 'start' })
  }

  function stop() {
    if (state.value !== 'listening' || !worker) return
    state.value = 'ready'
    worker.postMessage({ type: 'stop' })
  }

  function feedPcm(float32Array) {
    if (!worker || state.value !== 'listening') return false
    if (!(float32Array instanceof Float32Array) || float32Array.length === 0) return false
    try {
      // 链路上都是一次性 buffer（worklet transferable 产出 → 原样转交），继续零拷贝
      worker.postMessage({ type: 'pcm', data: float32Array }, [float32Array.buffer])
    } catch (e) {
      console.warn('[AsrEngine] pcm buffer 转移失败，改用结构化克隆:', e)
      worker.postMessage({ type: 'pcm', data: float32Array })
    }
    return true
  }

  function destroy() {
    stopSimulatedProgress()
    if (worker) {
      worker.onmessage = null
      worker.onerror = null
      worker.terminate()
      worker = null
    }
    // 注意：不清 partialCallback。onPartial 由调用方在创建时注册一次，
    // destroy 会在关闭重开/出错重试/换稿重建热词/切模型档位时反复触发，
    // 清掉后新 worker 的识别结果将无人接收（表现为"之后再无识别"）。
    state.value = 'idle'
    progress.value = 0
    errorMessage.value = ''
  }

  onUnmounted(destroy)

  return {
    state,
    progress,
    errorMessage,
    modelTier,
    init,
    setModelTier,
    start,
    stop,
    destroy,
    feedPcm,
    onPartial
  }
}
