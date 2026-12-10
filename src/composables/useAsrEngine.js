import { ref, onUnmounted } from 'vue'

const WORKER_URL = '/asr-worker.js'
const MODEL_DIR = '/wasm/'

// loading 期间的模拟进度：渐近逼近 92%，收到真实进度或 ready 后被取代
const SIMULATE_INTERVAL_MS = 250
const SIMULATE_CEIL = 92

export function useAsrEngine() {
  const state = ref('idle') // idle | loading | ready | listening | error
  const progress = ref(0)
  const errorMessage = ref('')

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
      }
    }
    worker.onerror = (e) => {
      stopSimulatedProgress()
      errorMessage.value = `语音引擎运行出错: ${(e && e.message) || '脚本加载失败或运行时崩溃'}`
      state.value = 'error'
    }
  }

  function init() {
    if (state.value === 'loading' || state.value === 'ready' || state.value === 'listening') {
      return
    }
    errorMessage.value = ''
    progress.value = 0
    if (!worker) createWorker()
    state.value = 'loading'
    startSimulatedProgress()
    worker.postMessage({ type: 'init', modelDir: MODEL_DIR })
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
    partialCallback = null
    state.value = 'idle'
    progress.value = 0
    errorMessage.value = ''
  }

  onUnmounted(destroy)

  return {
    state,
    progress,
    errorMessage,
    init,
    start,
    stop,
    destroy,
    feedPcm,
    onPartial
  }
}
