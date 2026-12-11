import { ref, onUnmounted } from 'vue'

const WORKLET_URL = '/audio-worklet.js'
const TARGET_RATE = 16000
const CHUNK_SIZE = 1600 // 100ms @ 16kHz

// getUserMedia 错误名 → 中文文案
function describeGetUserMediaError(e) {
  const name = e && e.name
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return '麦克风权限被拒绝，请在浏览器地址栏或系统设置中允许使用麦克风后重试'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '未检测到可用麦克风设备'
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风被其他应用占用，请关闭占用麦克风的应用后重试'
  }
  return `获取麦克风失败: ${name || '未知错误'}`
}

// 主线程降采样器（AudioWorklet 降级路径用，算法与 public/audio-worklet.js 一致）
function createLinearResampler(fromRate) {
  const ratio = fromRate / TARGET_RATE
  let frac = 0
  let prevSample = 0
  return function resample(data) {
    const out = []
    let t = frac
    const n = data.length
    for (;;) {
      const iRight = Math.floor(t)
      if (iRight >= n) break
      const left = iRight === 0 ? prevSample : data[iRight - 1]
      const right = data[iRight]
      out.push(left + (right - left) * (t - iRight))
      t += ratio
    }
    frac = Math.max(t - n, 0)
    prevSample = data[n - 1]
    return out
  }
}

export function useAudioCapture() {
  const status = ref('idle') // idle | requesting | running | error
  const errorMessage = ref('')

  let pcmCallback = null
  let handle = null // { stream, context, source, node, outputGain, processor }

  function onPcm(cb) {
    pcmCallback = cb
  }

  function emitPcm(data) {
    if (pcmCallback && data instanceof Float32Array && data.length > 0) {
      pcmCallback(data)
    }
  }

  // AudioWorklet 路径：worklet 内降采样，100ms 块 transferable 回传
  function attachWorklet(ctx, source) {
    const node = new AudioWorkletNode(ctx, 'pcm-downsampler')
    node.port.onmessage = (e) => {
      const msg = e.data
      if (msg && msg.type === 'pcm') {
        emitPcm(msg.data)
      }
    }
    source.connect(node)
    return node
  }

  // ScriptProcessor 降级路径（AudioWorklet 不可用时），主线程降采样
  function attachScriptProcessor(ctx, source) {
    const bufferSize = 4096
    const processor = ctx.createScriptProcessor(bufferSize, 1, 1)
    const resample = createLinearResampler(ctx.sampleRate)
    let pending = []
    let pendingLen = 0
    processor.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0)
      const resampled = resample(data)
      for (let i = 0; i < resampled.length; i++) {
        pending.push(resampled[i])
      }
      pendingLen += resampled.length
      while (pendingLen >= CHUNK_SIZE) {
        const chunk = new Float32Array(pending.splice(0, CHUNK_SIZE))
        pendingLen -= CHUNK_SIZE
        emitPcm(chunk)
      }
    }
    source.connect(processor)
    return processor
  }

  async function start() {
    if (status.value === 'running' || status.value === 'requesting') {
      return handle
    }
    status.value = 'requesting'
    errorMessage.value = ''

    let stream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true }
      })
    } catch (e) {
      errorMessage.value = describeGetUserMediaError(e)
      status.value = 'error'
      throw new Error(errorMessage.value)
    }

    try {
      // 优先请求 16kHz context：浏览器用自带的高质量重采样把麦克风原始率
      // 转到 16k（有抗混叠滤波），worklet 直通即可；朴素线性插值无抗混叠
      // 滤波，快语速高频成分会混叠成噪声伤害识别率。浏览器不支持/忽略该
      // 选项时回落默认采样率，由 worklet/主线程线性插值兜底。
      let ctx
      try {
        ctx = new AudioContext({ sampleRate: TARGET_RATE })
      } catch (e) {
        ctx = new AudioContext()
      }
      if (ctx.sampleRate !== TARGET_RATE) {
        console.warn('[AudioCapture] 浏览器未接受 16kHz 采样率，实际', ctx.sampleRate, '，走降采样路径')
      }
      try {
        await ctx.resume()
      } catch (e) { /* 部分浏览器不允许 resume，忽略 */ }

      const source = ctx.createMediaStreamSource(stream)
      const outputGain = ctx.createGain()
      outputGain.gain.value = 0 // 只为维持节点拉取，不外放
      outputGain.connect(ctx.destination)

      let node = null
      let processor = null
      let useWorklet = typeof ctx.audioWorklet === 'object' && ctx.audioWorklet !== null

      if (useWorklet) {
        try {
          await ctx.audioWorklet.addModule(WORKLET_URL)
          node = attachWorklet(ctx, source)
        } catch (e) {
          console.warn('[AudioCapture] AudioWorklet 不可用，降级 ScriptProcessor:', e)
          node = null
        }
      } else {
        console.warn('[AudioCapture] 当前环境不支持 AudioWorklet，降级 ScriptProcessor')
      }

      if (!node) {
        processor = attachScriptProcessor(ctx, source)
        node = processor
      }

      node.connect(outputGain)

      handle = { stream, context: ctx, source, node, outputGain, processor }
      status.value = 'running'
      return handle
    } catch (e) {
      if (stream) {
        stream.getTracks().forEach((t) => t.stop())
      }
      errorMessage.value = `音频采集初始化失败: ${e && e.message ? e.message : e}`
      status.value = 'error'
      throw new Error(errorMessage.value)
    }
  }

  function stop() {
    if (!handle) {
      status.value = 'idle'
      return
    }
    const { stream, context, source, node, outputGain } = handle
    try {
      if (node) {
        if (node.port) node.port.onmessage = null
        if (node.onaudioprocess !== undefined) node.onaudioprocess = null
        node.disconnect()
      }
      source.disconnect()
      outputGain.disconnect()
      stream.getTracks().forEach((t) => t.stop())
      context.close()
    } catch (e) { /* 忽略关闭异常 */ }
    handle = null
    status.value = 'idle'
  }

  onUnmounted(stop)

  return {
    status,
    errorMessage,
    start,
    stop,
    onPcm
  }
}
