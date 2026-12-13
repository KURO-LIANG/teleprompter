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
    // 自适应增益状态（标准 AGC：双包络取小 + 下调瞬时/上调缓动）
    this.env = 0.02      // RMS 包络（慢）——决定目标增益
    this.peak = 0.03     // 峰值包络（快攻慢衰）——决定限制器增益（防削顶）
    this.floor = 5e-4    // 噪底估计（慢速跟踪，静音判定用相对值而非绝对值——
    this.gain = 1        // 绝对门限会误杀"原始电平本身就很低"的麦克风）
    this.statsBlock = 0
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

    // ── 包络 / 噪底 / 增益（每输入块更新一次）──
    let sq = 0
    let blockPeak = 0
    for (let i = 0; i < n; i++) {
      const v = raw[i]
      sq += v * v
      const a = v < 0 ? -v : v
      if (a > blockPeak) blockPeak = a
    }
    const rms = Math.sqrt(sq / n)
    this.env = Math.max(rms, this.env * 0.999)
    this.peak = Math.max(blockPeak, this.peak * 0.999)
    // 门限：相对噪底（env < 2.5×噪底 → 无语音）。噪底**只在静音帧学习**——
    // 若在语音帧也上浮，会爬到语音电平同高，把持续朗读整段门控吞掉
    // （实测：低电平麦克风第一句能识别、之后全被吞，就是这个原因）。
    // 绝不使用绝对门限——原始电平本身低的麦克风（0.004-0.01）会被整段吞掉。
    const gated = this.env < this.floor * 2.5
    if (gated) {
      this.floor += (this.env - this.floor) * 0.05
    }
    if (this.floor < 1e-4) this.floor = 1e-4
    // 增益：目标把包络抬到 0.12，最高 24 倍（原始电平 0.005 的麦克风也能到 0.12）；
    // 同时受峰值限制器约束（波峰按 RMS 包络的 3-4 倍放大后会顶满 ±1 削顶，
    // 削顶的人声 ASR 完全无法辨认——实测电平正常但识别为空的元凶之一）
    // 双目标取小：RMS 目标 0.12 + 峰值上限 0.5（防削顶），上限 24 倍
    const rmsGain = Math.min(24, Math.max(1, 0.12 / Math.max(this.env, 5e-4)))
    const peakGain = Math.min(24, Math.max(1, 0.5 / Math.max(this.peak, 5e-4)))
    const gainTarget = Math.min(rmsGain, peakGain)
    // 非对称平滑：下调瞬时（立刻防削顶），上调缓动（防底噪爆冲）
    if (gainTarget < this.gain) {
      this.gain = gainTarget
    } else {
      this.gain += (gainTarget - this.gain) * 0.008
    }
    const gain = this.gain

    // 每 ~2s 向主线程回一条统计（env/gain/门控/噪底），控制台可见，便于现场诊断
    if (++this.statsBlock % 375 === 0) {
      console.log('[asr-worker][worklet-dbg] env=' + this.env.toFixed(4) + ' peak=' + this.peak.toFixed(4) + ' gain=x' + this.gain.toFixed(1) + ' gated=' + gated)
    }
    if ((this.statsBlock2 = (this.statsBlock2 || 0) + 1) >= 1500) {
      this.statsBlock = 0
      this.port.postMessage({
        type: 'stats',
        env: +this.env.toFixed(4),
        floor: +this.floor.toFixed(4),
        gain: +this.gain.toFixed(1),
        gated
      })
    }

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
