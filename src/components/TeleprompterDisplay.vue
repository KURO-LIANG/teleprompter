<template>
  <div
    ref="containerRef"
    class="teleprompter-display"
    :class="{ mirrored: isMirrored, 'green-text': greenText }"
    :style="{ fontSize: fontSize + 'px' }"
    @click="onClick"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointerleave="onPointerUp"
    @wheel.stop.prevent="onWheel"
  >
    <div ref="contentRef" class="teleprompter-content" :style="{ transform: 'translateY(-' + scrollOffset + 'px)' }">
      <div ref="textRef" class="teleprompter-text">
        <template v-for="(token, i) in tokens" :key="i">
          <br v-if="token.br" />
          <span v-else :class="tokenClass(i)">{{ token.text }}</span>
        </template>
      </div>
    </div>
    <div v-if="!isPlaying && !countdownActive" class="play-overlay">
      <div class="play-icon">&#9654;</div>
      <div class="play-hint">单击暂停 · 滑动调速 · 三连击调试</div>
    </div>
    <div v-if="isPlaying" class="reading-line"></div>
    <div v-if="countdownActive" class="countdown-overlay">
      <div class="countdown-number" :key="countdown">{{ countdown }}</div>
    </div>
    <div v-if="debugVisible" class="debug-panel" @click.stop>
      <div class="debug-row">
        <span class="debug-label">滚动进度</span>
        <span class="debug-value">{{ scrollPercent }}%</span>
      </div>
      <div class="debug-row">
        <span class="debug-label">已读 / 总字</span>
        <span class="debug-value">{{ scrollReadIndex }} / {{ tokens.length }}</span>
      </div>
      <div v-if="voiceDebugInfo" class="debug-row">
        <span class="debug-label">语音跟随</span>
        <span class="debug-value voice-debug-value">{{ voiceDebugText }}</span>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, watch, onMounted, onUnmounted, computed } from 'vue'

const props = defineProps({
  text: { type: String, default: '' },
  fontSize: { type: Number, default: 64 },
  speed: { type: Number, default: 5 },
  isPlaying: { type: Boolean, default: false },
  isMirrored: { type: Boolean, default: false },
  greenText: { type: Boolean, default: false },
  countdown: { type: Number, default: 0 },
  tokens: { type: Array, default: () => [] },
  readIndex: { type: Number, default: 0 },
  highlightStyle: { type: String, default: 'green' },
  voiceTargetIndex: { type: Number, default: -1 },
  voiceActive: { type: Boolean, default: false },
  voiceDebugInfo: { type: Object, default: null }
})

const emit = defineEmits(['positionSettled'])

// ── 语音跟随滚动动力学：临界阻尼弹簧 + 追赶地板（阶段 4a，调参集中处）──
// 原理来源：prompter 的临界阻尼弹簧（smoothDamp，omega = 2/tau，仅借鉴原理）与
// efir/open-prompter 的追赶地板公式（floor = 0.6×maxVel，maxVel = 字号×6 px/s）。
// 离散形式按 dt 归一（连续时间等效）：velocity += (k·diff − c·velocity)·dt，
// scrollOffset += velocity·dt。临界阻尼（c = 2·omega）对阶跃响应无过冲。
const VOICE_SCROLL_TUNING = {
  // 弹簧时间常数（秒）：越小跟随越"硬"。0.18 取 prompter tau 0.35（收敛段）
  // → 0.13（到位段）的单值简化，换算 omega = 2/tau ≈ 11.1 rad/s。
  // 参考：prompter 近距落点 tau=0.13 → omega=15.4；此处 11.1 略软，落点更轻。
  springTau: 0.18,
  // 追赶地板系数：远距保底速度 = floorFactor × maxVel，消除弹簧慢启动的爬行感
  // （efir 公式 0.6×maxVel）
  floorFactor: 0.6,
  // 最大跟随速度换算：maxVel = fontSize × maxVelocityLines px/s（efir 公式，
  // ≈4 行/秒）。同时作为弹簧速度上限：长距跳转/重锚时封顶，避免"突跳感"。
  maxVelocityLines: 6,
  // 到位判定：距离 < settleDistance px 且速度 < settleVelocity px/s 时贴齐停走
  // （省电，贴齐后速度归零）
  settleDistance: 1,
  settleVelocity: 5,
  // 帧间隔保护：dt 超出 [minFrameMs, maxFrameMs]（首帧/严重掉帧/切后台回来）
  // 按 nominalFrameS 处理，防止弹簧积分跳变
  minFrameMs: 5,
  maxFrameMs: 100,
  nominalFrameS: 1 / 60
}
// 派生弹簧常数（临界阻尼，帧率无关）
const VOICE_OMEGA = 2 / VOICE_SCROLL_TUNING.springTau // rad/s ≈ 11.1
const VOICE_SPRING_K = VOICE_OMEGA * VOICE_OMEGA // 刚度 k ≈ 123.5（px/s² 每 px 偏差）
const VOICE_SPRING_C = 2 * VOICE_OMEGA // 阻尼系数 c = 2·omega ≈ 22.2（1/s）

const containerRef = ref(null)
const contentRef = ref(null)
const textRef = ref(null)
let animationId = null

const countdownActive = computed(() => props.countdown > 0)
const debugVisible = ref(false)
const scrollReadIndex = ref(0)
const scrollPercent = ref(0)
const isUserInteracting = ref(false)
const frameCount = ref(0)
const scrollOffset = ref(0)
const layoutVersion = ref(0)

const effectiveReadIndex = computed(() => {
  return Math.max(scrollReadIndex.value, props.readIndex || 0)
})

// 调试面板语音行文案：引擎 + 音量电平（0 = 麦克风没声；浏览器引擎无 PCM 不显示）
// + 识别文本截尾（累积文本，尾部即最新）+ matched 下标
const voiceDebugText = computed(() => {
  const info = props.voiceDebugInfo
  if (!info) return ''
  const parts = []
  if (info.engine === 'webspeech') {
    parts.push('浏览器识别')
  } else {
    parts.push(info.micLevel != null ? '音量 ' + info.micLevel : '本地离线')
  }
  if (info.followState) {
    const stateText = { follow: '跟读中', frozen: '冻结', offscript: '脱稿重锚' }[info.followState] || info.followState
    parts.push(stateText + (info.followConfidence != null ? ' ' + info.followConfidence : ''))
  }
  const t = info.text || ''
  parts.push(t.length > 32 ? '…' + t.slice(-32) : (t || '（无识别文本）'))
  parts.push('matched ' + info.matchedIndex)
  if (info.previewIndex != null && info.previewIndex > (info.matchedIndex || 0)) parts.push('preview ' + info.previewIndex)
  return parts.join(' · ')
})

const scrollH = computed(() => {
  void layoutVersion.value
  return contentRef.value?.offsetHeight || 0
})
const clientH = computed(() => {
  void layoutVersion.value
  return containerRef.value?.clientHeight || 0
})
const maxOffset = computed(() => Math.max(scrollH.value - clientH.value, 0))
const canScroll = computed(() => maxOffset.value > 0)

let clickCount = 0
let clickTimer = null
let lastReadCheck = 0
let interactionTimer = null
let isDragging = false
let dragStartY = 0
let dragStartScroll = 0
let pointerMoved = false
// 语音跟随弹簧状态（跨帧持久；仅 voiceActive 分支读写）
let voiceScrollVelocity = 0 // 弹簧速度 px/s
let voiceWasStepping = false // 上一帧语音分支是否在走（交互/暂停恢复后速度清零）
let lastFrameTs = null // 上一帧 rAF 时间戳（帧间隔 dt 用）

function onClick() {
  if (countdownActive.value) return
  clickCount++
  if (clickCount >= 3) {
    clickCount = 0
    debugVisible.value = !debugVisible.value
  } else {
    clearTimeout(clickTimer)
    clickTimer = setTimeout(() => { clickCount = 0 }, 500)
  }
}

function animate(timestamp) {
  if (!containerRef.value) {
    animationId = requestAnimationFrame(animate)
    return
  }

  // 帧间隔 dt（秒）：首帧或异常帧间隔（<5ms / >100ms，如切后台回来）按 16.7ms
  // 处理，防弹簧积分跳变。仅语音跟随分支消费 dt；时间滚动仍按帧计数推进，行为不变。
  const frameDtMs = lastFrameTs != null ? timestamp - lastFrameTs : 0
  lastFrameTs = timestamp
  const dt = frameDtMs >= VOICE_SCROLL_TUNING.minFrameMs && frameDtMs <= VOICE_SCROLL_TUNING.maxFrameMs
    ? frameDtMs / 1000
    : VOICE_SCROLL_TUNING.nominalFrameS

  if (props.isPlaying && !isUserInteracting.value) {
    if (props.voiceActive) {
      // 语音跟随：跳过时间推进，临界阻尼弹簧 + 追赶地板向识别目标位置平滑追赶
      const target = voiceTargetOffset()
      if (target != null) {
        stepVoiceScroll(target, dt)
        voiceWasStepping = true
      } else {
        voiceWasStepping = false
      }
    } else {
      voiceWasStepping = false
      scrollOffset.value = Math.min(scrollOffset.value + props.speed * 0.1, maxOffset.value)
    }
  } else {
    voiceWasStepping = false
  }

  frameCount.value++

  if (timestamp - lastReadCheck > 250) {
    updateScrollReadIndex()
    lastReadCheck = timestamp
  }

  animationId = requestAnimationFrame(animate)
}

// 语音跟随单帧积分：临界阻尼弹簧 + 追赶地板 + 速度上限 + 到位贴齐。
// 弹簧提供连续加减速与轻落点（临界阻尼无过冲），地板负责远距保底速度（防爬行），
// 速度上限封顶长距跳转（防突跳）。target 已由 voiceTargetOffset() 夹在 [0, maxOffset]。
function stepVoiceScroll(target, dt) {
  const diff = target - scrollOffset.value
  const adiff = Math.abs(diff)

  // 交互/暂停恢复后的首帧：速度清零重新起步（跨帧速度只在连续跟随中保留）
  if (!voiceWasStepping) voiceScrollVelocity = 0

  // 到位判定：距离足够近且速度足够小 → 贴齐停走（省电），贴齐后速度归零
  if (adiff < VOICE_SCROLL_TUNING.settleDistance && Math.abs(voiceScrollVelocity) < VOICE_SCROLL_TUNING.settleVelocity) {
    scrollOffset.value = target
    voiceScrollVelocity = 0
    return
  }

  const maxVel = props.fontSize * VOICE_SCROLL_TUNING.maxVelocityLines // px/s

  // 临界阻尼弹簧（按 dt 归一）：velocity += (k·diff − c·velocity)·dt
  voiceScrollVelocity += (diff * VOICE_SPRING_K - voiceScrollVelocity * VOICE_SPRING_C) * dt
  if (voiceScrollVelocity > maxVel) voiceScrollVelocity = maxVel
  else if (voiceScrollVelocity < -maxVel) voiceScrollVelocity = -maxVel

  let step = voiceScrollVelocity * dt

  // 追赶地板：距离超过 floorEngage（地板速度对应的弹簧平衡距离 2·floorVel/omega，
  // 即弹簧自然减速曲线与地板速度的交接点）时，单步保底 0.6×maxVel×dt，
  // 消除慢启动爬行；交接点以内交还弹簧自然减速，落点更轻不抖
  const floorVel = VOICE_SCROLL_TUNING.floorFactor * maxVel
  const floorEngage = (2 * floorVel) / VOICE_OMEGA // px（fontSize 64 时约 41px）
  const floorStep = floorVel * dt
  const dir = diff >= 0 ? 1 : -1
  if (adiff > floorEngage && step * dir < floorStep) {
    step = dir * floorStep
  }

  // 单步不跨过目标：跨过即视为到位，贴齐并归零速度（防过冲兜底）
  if (Math.abs(step) >= adiff) {
    scrollOffset.value = target
    voiceScrollVelocity = 0
    return
  }

  const next = scrollOffset.value + step
  if (next <= 0 || next >= maxOffset.value) {
    // 边界 clamp：贴边时速度归零，避免在边界蓄力后突跳
    scrollOffset.value = Math.max(0, Math.min(next, maxOffset.value))
    voiceScrollVelocity = 0
  } else {
    scrollOffset.value = next
  }
}

function updateScrollReadIndex() {
  const max = maxOffset.value
  if (max <= 0) return
  const pct = Math.min(scrollOffset.value / max, 1)
  scrollPercent.value = Math.round(pct * 100)
  scrollReadIndex.value = Math.floor(pct * props.tokens.length)
}

// ── 语音跟随：token 垂直定位测量 ──
// tokenTopCache[i] = token i 相对 .teleprompter-content 顶部（含 40vh 顶部
// padding）的布局距离。v-for 中 <br>/<span> 各渲染一个元素，textRef.children
// 下标与 tokens 下标一一对应。缓存随 text/fontSize/resize 失效，按需重建。
let tokenTopCache = null

function invalidateTokenTops() {
  tokenTopCache = null
}

function ensureTokenTops() {
  if (tokenTopCache) return tokenTopCache
  const contentEl = contentRef.value
  const textEl = textRef.value
  if (!contentEl || !textEl) return null
  const children = textEl.children
  const count = children.length
  if (count === 0) {
    tokenTopCache = []
    return tokenTopCache
  }
  // span.offsetTop 相对其 offsetParent：content 因 will-change:transform 通常
  // 就是 offsetParent（该值不含顶部 padding）；否则由更外层 relative 容器承担
  // （该值含 padding）。统一换算为「相对 content 顶部」：后者减去 content
  // 自身在 offsetParent 坐标系下的偏移，两种情况结果一致。
  const contentShift = contentEl.offsetTop
  const measure = (el) => (el.offsetParent === contentEl ? el.offsetTop : el.offsetTop - contentShift)
  const arr = new Array(count)
  // 缓存必须单调不减（readIndexAtLine 二分、voiceTargetOffset 前提）：
  // <br> 是空元素 offsetTop=0，直接入缓存会在空行处出现 0 回退，导致
  // 语音定位跳顶与二分错位。先只测 span，br 占位取「最近前一个 span」的值；
  // 前方无 span（开头空行）取后一个 span，全 br 兜底 0。br 仅作占位
  // （matcher 跳过 clean=''），不会成为匹配目标。
  for (let i = 0; i < count; i++) {
    const el = children[i]
    arr[i] = el.tagName === 'BR' ? null : measure(el)
  }
  let last = null
  for (let i = 0; i < count; i++) {
    if (arr[i] == null) {
      arr[i] = last
    } else {
      last = arr[i]
    }
  }
  let next = null
  for (let i = count - 1; i >= 0; i--) {
    if (arr[i] == null) {
      arr[i] = next != null ? next : 0
    } else {
      next = arr[i]
    }
  }
  tokenTopCache = arr
  return arr
}

function tokenOffsetTop(i) {
  const cache = ensureTokenTops()
  if (!cache || i < 0) return null
  if (i >= cache.length) return cache.length ? cache[cache.length - 1] : null
  return cache[i]
}

// 语音目标滚动偏移：token 顶对齐 reading-line（top:33%），夹在可滚范围内
function voiceTargetOffset() {
  const top = tokenOffsetTop(props.voiceTargetIndex)
  if (top == null) return null
  return Math.max(0, Math.min(top - clientH.value * 0.33, maxOffset.value))
}

// 反查：当前 reading-line 位置对应的 token 下标（缓存单调不减，二分查找）
function readIndexAtLine() {
  const cache = ensureTokenTops()
  if (!cache || cache.length === 0) return -1
  const linePos = scrollOffset.value + clientH.value * 0.33
  let lo = 0
  let hi = cache.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (cache[mid] <= linePos) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

function onPointerDown(e) {
  isUserInteracting.value = true
  pointerMoved = false
  if (containerRef.value) {
    dragStartY = e.clientY
    dragStartScroll = scrollOffset.value
    isDragging = true
    containerRef.value.setPointerCapture(e.pointerId)
  }
}

function onPointerMove(e) {
  if (!isDragging) return
  const delta = dragStartY - e.clientY
  // 3px 死区：单击/三连击（开调试面板）常带微抖动，不算真实拖动
  if (!pointerMoved && Math.abs(delta) > 3) pointerMoved = true
  if (pointerMoved) {
    scrollOffset.value = Math.max(0, Math.min(dragStartScroll + delta, maxOffset.value))
  }
}

function onPointerUp() {
  isUserInteracting.value = false
  isDragging = false
  // 仅真实拖动才上报并对齐 matcher baseline；纯点击（单/三连击、pointerleave）
  // 未位移，绝对重设 baseline 会把识别游标污染到点击处
  if (pointerMoved) {
    emit('positionSettled', readIndexAtLine())
  }
  pointerMoved = false
}

function onWheel(e) {
  isUserInteracting.value = true
  scrollOffset.value = Math.max(0, Math.min(scrollOffset.value + e.deltaY, maxOffset.value))
  clearTimeout(interactionTimer)
  interactionTimer = setTimeout(() => {
    isUserInteracting.value = false
    emit('positionSettled', readIndexAtLine())
  }, 200)
}

function tokenClass(i) {
  if (props.highlightStyle === 'none') return ''
  const idx = effectiveReadIndex.value
  if (!idx) return 'word-unread'
  if (i < idx) return `word-read style-${props.highlightStyle}`
  if (i === idx) return 'word-current'
  return 'word-unread'
}

function startAnimation() {
  if (animationId) return
  animationId = requestAnimationFrame(animate)
}

function stopAnimation() {
  if (animationId) {
    cancelAnimationFrame(animationId)
    animationId = null
  }
}

function resetScroll() {
  scrollOffset.value = 0
  voiceScrollVelocity = 0
  scrollReadIndex.value = 0
  scrollPercent.value = 0
}

watch(() => props.text, () => {
  resetScroll()
  invalidateTokenTops()
})

watch(() => props.fontSize, () => {
  invalidateTokenTops()
})

watch(layoutVersion, () => {
  invalidateTokenTops()
})

watch(() => props.isPlaying, (playing) => {
  if (playing) {
    stopAnimation()
    startAnimation()
  }
})

let resizeObserver = null

onMounted(() => {
  startAnimation()
  if (contentRef.value) {
    resizeObserver = new ResizeObserver(() => {
      layoutVersion.value++
    })
    resizeObserver.observe(contentRef.value)
  }
})

onUnmounted(() => {
  stopAnimation()
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
})

defineExpose({ resetScroll, scrollReadIndex })
</script>

<style scoped>
.teleprompter-display {
  position: relative;
  width: 100%;
  height: 100%;
  background: #0a0a0a;
  color: #e8e8e8;
  overflow: hidden;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}

.teleprompter-display.mirrored {
  transform: scaleX(-1);
}

.teleprompter-display.green-text {
  color: #00ff41;
}

.teleprompter-content {
  padding: 40vh 8% 60vh 8%;
  line-height: 1.4;
  min-height: 100%;
  word-wrap: break-word;
  overflow-wrap: break-word;
  will-change: transform;
}

.teleprompter-text {
  max-width: 900px;
  margin: 0 auto;
  text-align: left;
  font-weight: 500;
  letter-spacing: 0.02em;
}

.play-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
  pointer-events: none;
}

.play-icon {
  font-size: 64px;
  opacity: 0.6;
}

.play-hint {
  margin-top: 16px;
  font-size: 14px;
  opacity: 0.5;
}

.reading-line {
  position: absolute;
  left: 8%;
  right: 8%;
  top: 33%;
  height: 2px;
  background: rgba(74, 158, 255, 0.3);
  pointer-events: none;
  box-shadow: 0 0 12px rgba(74, 158, 255, 0.15);
}

.countdown-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  z-index: 30;
  pointer-events: none;
}

.countdown-number {
  font-size: 60vh;
  font-weight: 700;
  color: #fff;
  text-shadow: 0 0 40px rgba(255, 255, 255, 0.3);
  animation: countdown-pop 0.4s ease-out;
}

@keyframes countdown-pop {
  0% { transform: scale(1.8); opacity: 0; }
  100% { transform: scale(1); opacity: 1; }
}

.word-read.style-green { color: #4ade80; }
.word-read.style-fade  { opacity: 0.35; }
.word-read.style-dim   { color: #555; }
.word-read.style-none  { color: inherit; }

.word-current {
  color: #fff;
  font-weight: 700;
  border-bottom: 2px solid #4a9eff;
  padding-bottom: 1px;
}

.word-unread { color: inherit; }

.teleprompter-display.green-text .word-unread { color: #00ff41; }
.teleprompter-display.green-text .word-read.style-green { color: #00cc33; }
.teleprompter-display.green-text .word-current {
  color: #fff;
  border-bottom-color: #fff;
}

.debug-panel {
  position: absolute;
  bottom: 12px;
  left: 12px;
  right: 12px;
  background: rgba(0, 0, 0, 0.85);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  border: 1px solid rgba(74, 158, 255, 0.3);
  border-radius: 10px;
  padding: 10px 14px;
  z-index: 50;
  font-size: 12px;
  line-height: 1.6;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.debug-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.debug-label {
  color: #888;
}

.debug-value {
  color: #ccc;
  font-variant-numeric: tabular-nums;
}

.debug-value.active {
  color: #4ade80;
}

.debug-value.error {
  color: #f87171;
}

.debug-value.voice-debug-value {
  max-width: 70%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diag-panel {
  position: absolute;
  top: 8px;
  right: 8px;
  background: rgba(0, 0, 0, 0.8);
  border: 1px solid rgba(234, 179, 8, 0.5);
  border-radius: 8px;
  padding: 8px 12px;
  z-index: 50;
  font-size: 11px;
  line-height: 1.8;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 160px;
}

@media (max-width: 767px) {
  .teleprompter-content {
    padding: 40vh 5% 60vh 5%;
  }
}
</style>
