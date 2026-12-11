// 语音跟随 - 麦克风采集 AudioWorklet Processor
// 职责：任意采样率 float32 输入（取第 0 声道）→ 降采样到 16kHz 单声道
// → 累积约 100ms（1600 标本）后以 transferable Float32Array 回传主线程。
//
// 采样率说明：useAudioCapture 优先创建 sampleRate:16000 的 AudioContext，
// 此时本 processor 的全局 sampleRate 即 16000，ratio=1 走直通快路径
// （浏览器已用自带的高质量重采样把麦克风原始率转到 16k，避免朴素线性
// 插值无抗混叠滤波导致的快语速识别劣化）。context 请求 16k 失败时才
// 走线性插值降采样路径。
//
// 消息协议：
//   processor → 主线程: { type: 'pcm', data: Float32Array }（buffer 已 transfer，零拷贝）
//   主线程 → processor: { type: 'stop' }  停止后续转发（processor 保持存活）
class PcmDownsamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.targetRate = 16000
    // sampleRate 是 AudioWorkletGlobalScope 的全局只读量（实际渲染采样率）
    this.ratio = sampleRate / this.targetRate
    this.frac = 0        // 下一输出标本相对当前输入块起点的小数位置
    this.prevSample = 0  // 上一输入块的最后一个标本（跨块插值用）
    this.chunkSize = 1600
    this.pending = new Float32Array(this.chunkSize)
    this.pendingLen = 0
    this.stopped = false
    this.port.onmessage = (e) => {
      const msg = e.data
      if (msg && msg.type === 'stop') {
        this.stopped = true
      }
    }
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || input.length === 0 || !input[0] || this.stopped) return true
    const data = input[0]
    const n = data.length

    // 直通快路径：context 已是 16k，整块原样搬运
    if (this.ratio === 1) {
      let pendingLen = this.pendingLen
      const pending = this.pending
      for (let i = 0; i < n; i++) {
        pending[pendingLen++] = data[i]
        if (pendingLen === pending.length) {
          const out = pending.slice()
          this.port.postMessage({ type: 'pcm', data: out }, [out.buffer])
          pendingLen = 0
        }
      }
      this.pendingLen = pendingLen
      return true
    }

    const ratio = this.ratio
    const pending = this.pending
    let t = this.frac
    let prev = this.prevSample
    let pendingLen = this.pendingLen

    // 增量线性插值：t 为下一输出标本在当前块内的小数读位置，
    // floor(t) 为插值右端样本，左端样本跨界时取上一块末尾标本
    for (;;) {
      const iRight = Math.floor(t)
      if (iRight >= n) break
      const left = iRight === 0 ? prev : data[iRight - 1]
      const right = data[iRight]
      const value = left + (right - left) * (t - iRight)
      pending[pendingLen++] = value
      if (pendingLen === pending.length) {
        const out = pending.slice()
        this.port.postMessage({ type: 'pcm', data: out }, [out.buffer])
        pendingLen = 0
      }
      t += ratio
    }

    this.frac = Math.max(t - n, 0)
    this.prevSample = data[n - 1]
    this.pendingLen = pendingLen
    return true
  }
}

registerProcessor('pcm-downsampler', PcmDownsamplerProcessor)
