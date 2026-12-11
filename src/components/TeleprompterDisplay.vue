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
  const t = info.text || ''
  parts.push(t.length > 32 ? '…' + t.slice(-32) : (t || '（无识别文本）'))
  parts.push('matched ' + info.matchedIndex)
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

  if (props.isPlaying && !isUserInteracting.value) {
    if (props.voiceActive) {
      // 语音跟随：跳过时间推进，向识别目标位置平滑追赶；差 < 1px 贴齐即停走
      const target = voiceTargetOffset()
      if (target != null) {
        const diff = target - scrollOffset.value
        if (Math.abs(diff) < 1) {
          scrollOffset.value = target
        } else {
          scrollOffset.value = Math.max(0, Math.min(scrollOffset.value + diff * 0.15, maxOffset.value))
        }
      }
    } else {
      scrollOffset.value = Math.min(scrollOffset.value + props.speed * 0.1, maxOffset.value)
    }
  }

  frameCount.value++

  if (timestamp - lastReadCheck > 250) {
    updateScrollReadIndex()
    lastReadCheck = timestamp
  }

  animationId = requestAnimationFrame(animate)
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
