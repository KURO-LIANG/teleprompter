// 语音跟随 - 麦克风采集 AudioWorklet Processor
// 职责：任意采样率 float32 输入（取第 0 声道）→ 降采样到 16kHz 单声道
// → 累积约 100ms（1600 标本）后以 transferable Float32Array 回传主线程。
//
// 自适应增益与静音门控（针对"麦克风电平过低导致识别幻觉"）：
//   - env：峰值保持包络（慢衰减），反映近期语音电平
//   - gain：目标把包络抬到 0.12，最多 8 倍，只增不衰减，平滑跟随
//   - 门控：env < GATE（无语音、纯底噪）时输出数字零——不把放大后的底噪
//     喂给 ASR（低电平底噪是幻觉文本的直接来源）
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
    // 自适应增益状态
    this.env = 0.02      // 语音包络（峰值保持、慢衰减）
    this.gain = 1        // 平滑增益（1~8）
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
    const raw = input[0]
    const n = raw.length

    // ── 包络与增益（每输入块更新一次）──
    let sq = 0
    for (let i = 0; i < n; i++) sq += raw[i] * raw[i]
    const rms = Math.sqrt(sq / n)
    this.env = Math.max(rms, this.env * 0.999)
    const gainTarget = Math.min(8, Math.max(1, 0.12 / Math.max(this.env, 0.002)))
    this.gain += (gainTarget - this.gain) * 0.03
    const gain = this.gain
    // 门限：包络低于 0.005 视为无语音（数字零输出），不放大底噪喂 ASR
    const gated = this.env < 0.005

    // 增益/门控后的输入（降采样与直通共用）
    let data = raw
    if (gated || gain > 1.001) {
      data = new Float32Array(n)
      for (let i = 0; i < n; i++) {
        let v = gated ? 0 : raw[i] * gain
        if (v > 1) v = 1
        else if (v < -1) v = -1
        data[i] = v
      }
    }

    // ── 直通快路径：context 已是 16k，整块搬运 ──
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
