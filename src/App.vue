<template>
  <div class="app-root" :class="{ 'mode-prompting': mode === 'prompting' }">
    <div v-show="mode === 'edit'" class="sidebar">
      <ControlPanel
        :text="text"
        :fontSize="fontSize"
        :speed="speed"
        :isMirrored="isMirrored"
        :greenText="greenText"
        :isConnected="ws.isConnected.value"
        :isMaster="ws.role.value === 'master'"
        :roomCode="ws.roomCode.value"
        :slaveUrl="ws.slaveUrl.value"
        :highlightStyle="highlightStyle"
        :scripts="scripts"
        :activeScriptId="activeScriptId"
        :modalVisible="modalVisible"
        :editingScript="editingScript"
        :voicePhase="voiceFollow.phase.value"
        :voiceProgress="voiceFollow.progress.value"
        :voiceError="voiceFollow.errorMessage.value"
        :voiceEngine="voiceFollow.engineMode.value"
        :voiceMicDevices="voiceFollow.micDevices.value"
        :voiceMicDeviceId="voiceFollow.micDeviceId.value"
        :voiceModelTier="voiceFollow.modelTier.value"
        @setVoiceFollowEngine="voiceFollow.setEngineMode"
        @setVoiceMicDevice="voiceFollow.setMicDevice"
        @setVoiceModelTier="voiceFollow.setModelTier"
        @toggleVoiceFollow="voiceFollow.toggle()"
        @update:fontSize="fontSize = $event"
        @update:speed="speed = $event"
        @update:isMirrored="isMirrored = $event"
        @update:greenText="greenText = $event"
        @claim="ws.claimMaster()"
        @requestSync="ws.requestState()"
        @update:highlightStyle="highlightStyle = $event"
        @addScript="addScript"
        @editScript="editScript"
        @deleteScript="deleteScript"
        @startScript="startScript"
        @saveScript="saveScript"
        @closeModal="modalVisible = false"
        @joinRoom="ws.joinRoom($event)"
      />
    </div>

    <div class="main-area">
      <TeleprompterDisplay
        ref="displayRef"
        :text="text"
        :fontSize="fontSize"
        :speed="speed"
        :isPlaying="isPlaying"
        :isMirrored="isMirrored"
        :greenText="greenText"
        :countdown="countdown"
        :tokens="tokens"
        :highlightStyle="highlightStyle"
        :readIndex="voiceReadIndex"
        :voiceTargetIndex="voiceFollow.previewIndex.value"
        :voiceActive="voiceActive"
        :voiceDebugInfo="voiceDebugInfo"
        @positionSettled="voiceFollow.onManualPosition"
      />

      <div v-if="mode === 'prompting'" class="floating-controls">
        <button class="float-btn" @click.stop="togglePlay" :title="isPlaying ? '暂停' : '播放'">
          <svg v-if="isPlaying" viewBox="0 0 24 24" class="btn-icon"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" fill="currentColor"/></svg>
          <svg v-else viewBox="0 0 24 24" class="btn-icon"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>
        </button>
        <button class="float-btn" @click.stop="stopPrompting" title="停止">
          <svg viewBox="0 0 24 24" class="btn-icon"><path d="M6 6h12v12H6z" fill="currentColor"/></svg>
        </button>
        <button
          class="float-btn mic-btn"
          :class="'mic-' + voiceFollow.phase.value"
          :title="micButtonTitle"
          :aria-label="micButtonTitle"
          @click.stop="voiceFollow.toggle()"
        >
          <svg viewBox="0 0 24 24" class="btn-icon"><path d="M12 14c1.66 0 2.99-1.34 2.99-3L15 5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z" fill="currentColor"/></svg>
          <span v-if="voiceFollow.phase.value === 'loading'" class="mic-progress">{{ Math.round(voiceFollow.progress.value) }}%</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, watch, nextTick, computed } from 'vue'
import ControlPanel from './components/ControlPanel.vue'
import TeleprompterDisplay from './components/TeleprompterDisplay.vue'
import { useWebSocket } from './composables/useWebSocket.js'
import { useVoiceFollow } from './composables/useVoiceFollow.js'

const text = ref('')
const fontSize = ref(64)
const speed = ref(5)
const isPlaying = ref(false)
const isMirrored = ref(false)
const greenText = ref(false)
const mode = ref('edit')
const countdown = ref(0)
const highlightStyle = ref('green')
const scripts = ref([])
const activeScriptId = ref(null)
const modalVisible = ref(false)
const editingScript = ref(null)
const displayRef = ref(null)
let countdownTimer = null

function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

const ws = useWebSocket()

ws.onSync((data) => {
  if (ws.role.value !== 'master') {
    text.value = data.text || ''
    fontSize.value = data.fontSize || 64
    speed.value = data.speed || 5
    isMirrored.value = data.isMirrored || false
    greenText.value = data.greenText || false
    if (data.isPlaying !== undefined) {
      isPlaying.value = data.isPlaying
    }
    if (data.scripts) {
      scripts.value = data.scripts
    }
    if (data.activeScriptId !== undefined) {
      activeScriptId.value = data.activeScriptId
    }
    if (data.isPlaying && mode.value !== 'prompting') {
      mode.value = 'prompting'
    }
  }
})

ws.onPlay((playing) => {
  if (ws.role.value !== 'master') {
    isPlaying.value = playing
  }
})

ws.onDisconnected(() => {
  isPlaying.value = false
})

ws.onSyncRequest(() => {
  if (ws.role.value === 'master') {
    syncState()
  }
})

function syncState() {
  if (ws.role.value === 'master' && ws.isConnected.value) {
    ws.sendSync({
      text: text.value,
      fontSize: fontSize.value,
      speed: speed.value,
      isPlaying: isPlaying.value,
      isMirrored: isMirrored.value,
      greenText: greenText.value,
      scripts: scripts.value,
      activeScriptId: activeScriptId.value
    })
  }
}

function broadcastScripts() {
  if (ws.role.value === 'master' && ws.isConnected.value) {
    ws.sendSync({
      fontSize: fontSize.value,
      speed: speed.value,
      isPlaying: isPlaying.value,
      isMirrored: isMirrored.value,
      greenText: greenText.value,
      scripts: scripts.value,
      activeScriptId: activeScriptId.value,
      text: text.value
    })
  }
}

function tokenizeText(value) {
  const tokens = []
  let i = 0
  while (i < value.length) {
    const ch = value[i]
    if (ch === '\n') {
      tokens.push({ text: '\n', clean: '', br: true })
      i++
    } else if (/[\u4e00-\u9fff]/.test(ch)) {
      tokens.push({ text: ch, clean: ch, br: false })
      i++
    } else if (/\s/.test(ch)) {
      let ws = ''
      while (i < value.length && /\s/.test(value[i]) && value[i] !== '\n') {
        ws += value[i]
        i++
      }
      tokens.push({ text: ws, clean: '', br: false })
    } else {
      let word = ''
      // 词段仅连续 ASCII 词字符（\w）：遇到全角标点、重音字母（é）等非 \w
      // 字符即断词，落入下方单字符兜底（clean=''）。否则 Monday，today
      // 会合并成不可匹配的长 token，识别侧 "monday" 永远无法命中。
      while (i < value.length && /[\w]/.test(value[i])) {
        word += value[i]
        i++
      }
      if (!word) { word = value[i]; i++ }
      const clean = word.replace(/[^\w\u4e00-\u9fff]/g, '').toLowerCase()
      tokens.push({ text: word, clean, br: false })
    }
  }
  return tokens
}

const tokens = computed(() => tokenizeText(text.value))

// ── 语音跟随（design.md §6）：状态仅本地，不进 syncState/broadcastScripts（AC8）──
const voiceFollow = useVoiceFollow()

watch(tokens, (v) => voiceFollow.setTokens(v))

// 提词模式 + 引擎 listening/ready 时接管滚动与高亮；error/off 保持 false → 回退时间滚动（AC5）
const voiceActive = computed(() => {
  if (mode.value !== 'prompting') return false
  const p = voiceFollow.phase.value
  return p === 'listening' || p === 'ready'
})

// 高亮通道（effectiveReadIndex = max 钩子）：未启用语音时恒为 0，与改动前行为一致。
// 高亮与滚动目标均取 preview 层（最新鲜的语音位置估计，单调不回退）；
// 确认层 matchedIndex 只作匹配基准与调试显示（prompter 三层位置分离）
const voiceReadIndex = computed(() => {
  if (!voiceActive.value) return 0
  const idx = Math.max(voiceFollow.matchedIndex.value, voiceFollow.previewIndex.value)
  return idx > 0 ? idx : 0
})

// 调试面板语音行：phase off 时为 null（Display 完全不渲染，零影响）
const voiceDebugInfo = computed(() => {
  if (voiceFollow.phase.value === 'off') return null
  const isLocal = voiceFollow.engineMode.value === 'local'
  return {
    engine: voiceFollow.engineMode.value,
    text: voiceFollow.lastRecognized.value,
    matchedIndex: voiceFollow.matchedIndex.value,
    previewIndex: voiceFollow.previewIndex.value,
    followState: voiceFollow.followState.value,
    followConfidence: voiceFollow.followConfidence.value != null ? voiceFollow.followConfidence.value.toFixed(2) : null,
    micLevel: isLocal && voiceFollow.micLevel.value != null ? voiceFollow.micLevel.value.toFixed(2) : null
  }
})

const micButtonTitle = computed(() => {
  const p = voiceFollow.phase.value
  if (p === 'loading') return `语音引擎加载中 ${Math.round(voiceFollow.progress.value)}%，点击取消`
  if (p === 'listening') return '语音监听中，点击关闭语音跟随'
  if (p === 'ready') return '语音已就绪，点击关闭语音跟随'
  if (p === 'error') return `${voiceFollow.errorMessage.value || '语音跟随出错'}，点击重试`
  return '开启语音跟随'
})

// 提词启停联动（startPrompting/stopPrompting 与主从同步切模式都经由 mode 变化）
watch(mode, (m) => {
  if (m === 'prompting') {
    voiceFollow.beginPrompting()
  } else {
    voiceFollow.endPrompting()
  }
})

function addScript() {
  editingScript.value = null
  modalVisible.value = true
}

function editScript(id) {
  editingScript.value = scripts.value.find(s => s.id === id) || null
  modalVisible.value = true
}

function deleteScript(id) {
  scripts.value = scripts.value.filter(s => s.id !== id)
  if (activeScriptId.value === id) {
    activeScriptId.value = null
    text.value = ''
  }
  broadcastScripts()
}

function saveScript({ id, title, text: scriptText }) {
  if (id) {
    const script = scripts.value.find(s => s.id === id)
    if (script) {
      script.title = title
      script.text = scriptText
    }
  } else {
    scripts.value.push({
      id: generateId(),
      title,
      text: scriptText
    })
  }
  broadcastScripts()
}

function startScript(id) {
  const script = scripts.value.find(s => s.id === id)
  if (!script) return
  activeScriptId.value = id
  text.value = script.text
  startPrompting()
  if (ws.role.value === 'master' && ws.isConnected.value) {
    syncState()
  }
}

watch([fontSize, speed, isMirrored, greenText, text], () => {
  if (ws.role.value === 'master') syncState()
})

watch(isPlaying, (val) => {
  if (ws.role.value === 'master' && ws.isConnected.value) {
    ws.sendPlay(val)
  }
})

async function startPrompting() {
  mode.value = 'prompting'
  isPlaying.value = false

  nextTick(() => {
    displayRef.value?.resetScroll()
  })

  if (window.innerWidth < 768) {
    await enterFullscreen().catch(() => {})
    lockLandscape()
  }

  countdown.value = 3
  countdownTimer = setInterval(() => {
    countdown.value--
    if (countdown.value <= 0) {
      clearInterval(countdownTimer)
      countdownTimer = null
      isPlaying.value = true
    }
  }, 1000)
}

function stopPrompting() {
  if (countdownTimer) {
    clearInterval(countdownTimer)
    countdownTimer = null
  }
  countdown.value = 0
  isPlaying.value = false
  exitFullscreen()
  mode.value = 'edit'
}

function enterFullscreen() {
  const el = document.documentElement
  if (el.requestFullscreen) return el.requestFullscreen()
  if (el.webkitRequestFullscreen) return el.webkitRequestFullscreen()
  return Promise.resolve()
}

function lockLandscape() {
  try {
    if (screen.orientation && screen.orientation.lock) {
      screen.orientation.lock('landscape').catch(() => {})
    }
  } catch (e) {}
}

function exitFullscreen() {
  try {
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen()
    }
    if (screen.orientation && screen.orientation.unlock) {
      screen.orientation.unlock()
    }
  } catch (e) {}
}

function togglePlay() {
  isPlaying.value = !isPlaying.value
}
</script>

<style>
:root {
  --bg-primary: #0a0a0a;
  --bg-sidebar: #141414;
  --text-primary: #e8e8e8;
  --accent: #4a9eff;
}

* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

html, body, #app {
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg-primary);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}
</style>

<style scoped>
.app-root {
  display: flex;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.sidebar {
  width: 380px;
  height: 100%;
  flex-shrink: 0;
  position: relative;
  z-index: 10;
  transition: width 0.3s ease;
}

.main-area {
  flex: 1;
  height: 100%;
  position: relative;
  overflow: hidden;
  min-width: 0;
}

.floating-controls {
  position: absolute;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  gap: 12px;
  z-index: 50;
  pointer-events: auto;
}

.float-btn {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  border: none;
  background: rgba(30, 30, 30, 0.85);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  color: #fff;
  font-size: 20px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.4);
}

.float-btn:active {
  background: rgba(74, 158, 255, 0.3);
}

/* 麦克风按钮四态：灰=off / 黄=loading(含进度%) / 蓝=ready·listening / 红=error */
.mic-btn {
  position: relative;
}

.mic-btn.mic-off {
  color: #9ca3af;
}

.mic-btn.mic-loading {
  color: #eab308;
}

.mic-btn.mic-ready,
.mic-btn.mic-listening {
  color: #4a9eff;
}

.mic-btn.mic-listening {
  box-shadow: 0 0 12px rgba(74, 158, 255, 0.55);
}

.mic-btn.mic-error {
  color: #f87171;
  box-shadow: 0 0 12px rgba(239, 68, 68, 0.45);
}

.mic-progress {
  position: absolute;
  bottom: 7px;
  left: 50%;
  transform: translateX(-50%);
  font-size: 9px;
  line-height: 1;
  color: inherit;
  font-variant-numeric: tabular-nums;
}

.btn-icon {
  width: 22px;
  height: 22px;
}

/* Tablet: 768-1023px */
@media (max-width: 1023px) {
  .app-root {
    flex-direction: column;
  }

  .sidebar {
    width: 100%;
    height: auto;
    max-height: 50vh;
    flex-shrink: 0;
  }

  .main-area {
    flex: 1;
  }
}

/* Mobile: < 768px */
@media (max-width: 767px) {
  .app-root.mode-prompting .sidebar {
    display: none;
  }

  .sidebar {
    max-height: 55vh;
  }

  .app-root:not(.mode-prompting) .main-area {
    display: none;
  }

  .app-root:not(.mode-prompting) .sidebar {
    max-height: 100vh;
  }
}
</style>
