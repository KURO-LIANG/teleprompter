import { ref, onUnmounted } from 'vue'

const WORKLET_URL = '/audio-worklet.js'
const TARGET_RATE = 16000
const CHUNK_SIZE = 1600 // 100ms @ 16kHz
const MIC_DEVICE_KEY = 'teleprompter.micDevice' // 用户选择的输入设备 id（空 = 系统默认）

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
  const micDevices = ref([]) // { deviceId, label }（首次授权后才有真实 label）
  const micDeviceId = ref('')

  try {
    micDeviceId.value = localStorage.getItem(MIC_DEVICE_KEY) || ''
  } catch (e) { /* 忽略 */ }

  async function enumerateMics() {
    try {
      const list = await navigator.mediaDevices.enumerateDevices()
      micDevices.value = list
        .filter((d) => d.kind === 'audioinput')
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || '麦克风 ' + (i + 1) }))
    } catch (e) { /* 忽略 */ }
    return micDevices.value
  }

  function setMicDevice(id) {
    micDeviceId.value = id || ''
    try {
      localStorage.setItem(MIC_DEVICE_KEY, micDeviceId.value)
    } catch (e) { /* 忽略 */ }
  }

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
      } else if (msg && msg.type === 'stats') {
        // worklet 自适应增益/门控现场状态（每 ~4s 一条）
        console.log(`[AudioCapture] 包络 ${msg.env} · 增益 x${msg.gain} · 噪底 ${msg.floor} · ${msg.gated ? '门控中(静音)' : '有语音'}`)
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
      // 原始收音：关掉 WebRTC 的回声消除/降噪/AGC。实测 macOS Chrome 的
      // WebRTC 处理链会把麦克风电平压到 0.01-0.04（原生应用如微信输入法
      // 同机收音正常），是识别幻觉与漏识的根因。电平补偿由本链路的
      // 自适应增益 + 静音门控负责（见 public/audio-worklet.js）。
      const audioConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
      if (micDeviceId.value && micDeviceId.value !== 'default') {
        audioConstraints.deviceId = { exact: micDeviceId.value }
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints })
      console.log('[AudioCapture] 收音模式: 原始（浏览器降噪/回声消除已关闭）',
        stream.getAudioTracks()[0] && stream.getAudioTracks()[0].getSettings())
    } catch (e) {
      errorMessage.value = describeGetUserMediaError(e)
      status.value = 'error'
      throw new Error(errorMessage.value)
    }

    try {
      // 保持浏览器默认（硬件原生）采样率。曾试过 AudioContext({sampleRate:16000})
      // 让浏览器高质量重采样，但 macOS Chrome 上非原生率的 MediaStreamSource
      // 会显著压低/劣化麦克风信号（实测电平 0.04→0.01），已回退；降采样由
      // worklet 线性插值完成，配合 AGC + 自适应增益（见 audio-worklet.js）。
      const ctx = new AudioContext()
      try {
        await ctx.resume()
      } catch (e) { /* 部分浏览器不允许 resume，忽略 */ }

      // 上下文挂起看门狗：浏览器在标签页不可见/系统省电时会挂起 AudioContext，
      // 表现为"念着念着识别突然没声音"。恢复可见即 resume；运行中若 context
      // 挂起也主动 resume 并打日志（识别器仍在监听，声音回来了就能接上）。
      const resumeCtx = () => {
        if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
          console.log('[AudioCapture] AudioContext 挂起(' + ctx.state + ')，尝试 resume')
          ctx.resume().catch(() => {})
        }
      }
      document.addEventListener('visibilitychange', resumeCtx)
      ctx.addEventListener('statechange', () => {
        if (ctx.state !== 'running') console.log('[AudioCapture] AudioContext state →', ctx.state)
      })
      resumeCtx()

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

      handle = { stream, context: ctx, source, node, outputGain, processor, resumeCtx }
      enumerateMics()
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
      if (handle.resumeCtx) document.removeEventListener('visibilitychange', handle.resumeCtx)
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
    onPcm,
    micDevices,
    micDeviceId,
    setMicDevice,
    enumerateMics
  }
}
