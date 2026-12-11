// 语音跟随 - ASR 引擎 Worker（经典 Worker，非 ESM，不进 Vite 打包）
// 基于 sherpa-onnx 官方 wasm/web 构建（streaming zipformer transducer，SIMD，单线程）。
// 接入契约见 public/wasm/README.md（与 scripts/fetch-wasm.sh 产物一一对应）。
//
// 消息协议（与 design.md §4 一致）：
//   主线程 → Worker:
//     { type: 'init',  modelDir: '/wasm/' }        初始化引擎（加载 wasm + 模型）
//     { type: 'start' }                            开始监听（建流、接收 pcm）
//     { type: 'stop' }                             停止监听（InputFinished、释放流）
//     { type: 'pcm',  data: Float32Array }         16kHz 单声道 float32（buffer transferable，100ms 块）
//   Worker → 主线程:
//     { type: 'ready' }                            recognizer 创建成功，可以 start
//     { type: 'initError', message }               初始化失败（产物缺失/加载失败/创建异常）
//     { type: 'partial', text }                    流式识别结果（Worker 内 200ms 节流去重）
//     { type: 'progress', percent }                初始化总进度 0-100（wasm 就绪 5% + 模型按字节 5-100%）
//     { type: 'status', state }                    'ready' | 'listening'（可选辅助信号）
//
// ── 对 glue 的 API 假设（核对基线：public/wasm/README.md + 官方 wasm/asr demo）──
// 1. 加载顺序：importScripts 官方 JS 封装层 sherpa-onnx-asr.js（定义全局
//    createOnlineRecognizer / OnlineRecognizer / OnlineStream），再 importScripts
//    Emscripten 胶水 sherpa-onnx-wasm-web.js（MODULARIZE，EXPORT_NAME="SherpaOnnx"，
//    定义全局工厂函数）。
// 2. 初始化：const Module = await SherpaOnnx({ locateFile, print, printErr })，
//    返回 thenable，await 后 FS 与导出函数就绪（非 wasm/asr 的全局 Module 预置模式）。
// 3. 模型加载：构建无 .data 预打包。运行时 fetch 同源 /wasm/models/* 后
//    Module.FS.writeFile('/<name>', bytes) 写入 MEMFS；recognizer 配置指向
//    虚拟 FS 根路径 '/<name>'。fetch 用 res.body.getReader() 按字节上报下载进度。
// 4. createOnlineRecognizer(Module, myConfig)：第二参数存在时整体替换官方默认配置
//    （字段结构对齐官方 sherpa-onnx-asr.js 的 recognizerConfig 默认值，见 buildRecognizerConfig）。
// 5. 流式循环（官方 app-asr.js 惯例）：
//      stream = recognizer.createStream()
//      stream.acceptWaveform(16000, float32Samples)
//      while (recognizer.isReady(stream)) recognizer.decode(stream)
//      text = recognizer.getResult(stream).text
//      端点：recognizer.isEndpoint(stream) → recognizer.reset(stream)
//      收尾：stream.free()；引擎整体释放用 recognizer.free()
// 6. paraformer 模型需要收尾 tail padding；本项目为 zipformer transducer，不需要。
'use strict'

// ── 引擎配置（与 public/wasm/README.md 契约对齐；产物变更只动这里）──
var ASR_GLUE = {
  // JS 封装层：官方 sherpa-onnx-asr.js（定义 createOnlineRecognizer 等，模型无关）
  wrapperScript: '/wasm/sherpa-onnx-asr.js',
  // Emscripten 胶水（MODULARIZE 工厂，EXPORT_NAME="SherpaOnnx"）
  mainScript: '/wasm/sherpa-onnx-wasm-web.js',
  // .wasm 由 locateFile 解析到该目录（同域分发，无第三方 CDN）
  wasmDir: '/wasm/',
  // 模型：streaming-zipformer-small-bilingual-zh-en-2023-02-16 int8
  modelDir: '/wasm/models/',
  // 写入 Emscripten 虚拟 FS 的根路径（recognizer 配置引用）
  virtualPaths: {
    encoder: '/encoder.int8.onnx',
    decoder: '/decoder.int8.onnx',
    joiner: '/joiner.int8.onnx',
    tokens: '/tokens.txt'
  }
}

var ASR_SAMPLE_RATE = 16000
var ASR_PARTIAL_INTERVAL_MS = 200

var recognizer = null
var stream = null
var listening = false
var runtimeReady = false
var initRunning = false

// partial 节流状态
var lastPartialAt = 0
var lastPartialText = ''

function postInitError(message) {
  initRunning = false
  postMessage({ type: 'initError', message: message })
}

function postProgress(percent) {
  postMessage({ type: 'progress', percent: Math.max(0, Math.min(100, Math.round(percent))) })
}

// ── init：加载 glue → 初始化运行时 → 拉取模型写入 FS → 创建 recognizer ──
function handleInit() {
  if (runtimeReady) {
    postMessage({ type: 'ready' })
    return
  }
  if (initRunning) return
  initRunning = true
  initAsync().catch(function (e) {
    // 产物缺失（404）/网络失败/FS 异常统一走 initError —— AC5 回退依据
    postInitError('语音引擎初始化失败: ' + (e && e.message ? e.message : e))
  })
}

async function initAsync() {
  // 1) 加载脚本（顺序对齐 README：先封装层，后胶水工厂）
  importScripts(ASR_GLUE.wrapperScript)
  importScripts(ASR_GLUE.mainScript)
  if (typeof SherpaOnnx !== 'function') {
    throw new Error('胶水未定义 SherpaOnnx 工厂函数: ' + ASR_GLUE.mainScript)
  }
  postProgress(2)

  // 2) 初始化运行时（await 后 FS 就绪）
  var Module = await SherpaOnnx({
    // .wasm 与 glue 同目录；显式指定避免依赖 worker 内 scriptDirectory 推断
    locateFile: function (path) {
      return ASR_GLUE.wasmDir + path
    },
    print: function (text) {
      console.log('[sherpa-onnx]', text)
    },
    printErr: function (text) {
      console.warn('[sherpa-onnx]', text)
    }
  })
  postProgress(5)

  // 3) 拉取模型写入虚拟 FS（按字节聚合进度：5% → 100%）
  var names = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']
  var totals = {}
  var receivedAll = 0
  var totalAll = 0
  names.forEach(function (n) {
    totals[n] = { received: 0, total: 0 }
  })

  function reportModelProgress() {
    if (totalAll > 0) {
      postProgress(5 + (receivedAll / totalAll) * 95)
    }
  }

  for (var i = 0; i < names.length; i++) {
    var name = names[i]
    var res = await fetch(ASR_GLUE.modelDir + name)
    if (!res.ok) {
      throw new Error('模型文件加载失败: ' + ASR_GLUE.modelDir + name + ' (HTTP ' + res.status + ')')
    }
    var total = Number(res.headers.get('content-length') || 0)
    totals[name].total = total
    totalAll += total

    var reader = res.body.getReader()
    var chunks = []
    for (;;) {
      var chunk = await reader.read()
      if (chunk.done) break
      chunks.push(chunk.value)
      totals[name].received += chunk.value.length
      receivedAll += chunk.value.length
      reportModelProgress()
    }

    var buf = new Uint8Array(totals[name].received)
    var offset = 0
    chunks.forEach(function (c) {
      buf.set(c, offset)
      offset += c.length
    })
    Module.FS.writeFile('/' + name, buf)
  }
  reportModelProgress()

  // 4) 创建 recognizer（配置模板与 README 一致）
  recognizer = createOnlineRecognizer(Module, buildRecognizerConfig())
  runtimeReady = true
  initRunning = false
  postProgress(100)
  postMessage({ type: 'ready' })
  postMessage({ type: 'status', state: 'ready' })
}

// 整体替换官方默认配置（假设 4）。字段与官方 sherpa-onnx-asr.js 的
// recognizerConfig 默认值一一对应，便于后续核对；模型路径指向虚拟 FS 根。
function buildRecognizerConfig() {
  var p = ASR_GLUE.virtualPaths
  return {
    featConfig: { sampleRate: ASR_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: p.encoder, decoder: p.decoder, joiner: p.joiner },
      paraformer: { encoder: '', decoder: '' },
      zipformer2Ctc: { model: '' },
      nemoCtc: { model: '' },
      toneCtc: { model: '' },
      tokens: p.tokens,
      numThreads: 1, // wasm 单线程构建，只能为 1
      provider: 'cpu',
      debug: 0,
      modelType: '',
      modelingUnit: 'cjkchar',
      bpeVocab: ''
    },
    decodingMethod: 'greedy_search',
    maxActivePaths: 4,
    enableEndpoint: 1,
    rule1MinTrailingSilence: 2.4,
    // rule2（已说 >2s 后的静音判定）从 1.2s 放宽到 2.0s：1.2s 对自然停顿
    // （换气/思考）过于激进，会重置识别流丢失上下文（AC2 英文尾段未跟随诱因）
    rule2MinTrailingSilence: 2.0,
    rule3MinUtteranceLength: 20,
    hotwordsFile: '',
    hotwordsScore: 1.5,
    ctcFstDecoderConfig: { graph: '', maxActive: 3000 },
    ruleFsts: '',
    ruleFars: ''
  }
}

// ── start / stop ──
function handleStart() {
  if (!runtimeReady || !recognizer) {
    console.warn('[asr-worker] start 被忽略：引擎未就绪')
    return
  }
  listening = true
  lastPartialAt = 0
  lastPartialText = ''
  postMessage({ type: 'status', state: 'listening' })
}

function handleStop() {
  listening = false
  if (stream && recognizer) {
    try {
      stream.inputFinished()
    } catch (e) { /* 忽略收尾异常 */ }
    try {
      stream.free()
    } catch (e) { /* 忽略收尾异常 */ }
  }
  stream = null
  lastPartialText = ''
  postMessage({ type: 'status', state: 'ready' })
}

// ── pcm：喂入识别循环（假设 5）──
// 自愈与诊断：decode 异常不会冒泡出 Worker（页面侧看不到），这里计数并回传
// diag 消息；连续异常达到阈值时重建识别流继续工作，避免"静默卡死"。
var pcmCount = 0
var decodeErrs = 0
var consecutiveErrs = 0

function handlePcm(data) {
  if (!listening || !recognizer) return
  if (!(data instanceof Float32Array) || data.length === 0) return

  pcmCount++
  var chunkRms = 0
  for (var ri = 0; ri < data.length; ri++) chunkRms += data[ri] * data[ri]
  chunkRms = data.length ? Math.sqrt(chunkRms / data.length) : 0
  var heartbeat = pcmCount % 100 === 0 // 每 ~10s 一条心跳，页面控制台可见

  if (!stream) {
    stream = recognizer.createStream()
  }

  var text = ''
  try {
    stream.acceptWaveform(ASR_SAMPLE_RATE, data)
    while (recognizer.isReady(stream)) {
      recognizer.decode(stream)
    }
    text = recognizer.getResult(stream).text || ''
    consecutiveErrs = 0
  } catch (e) {
    decodeErrs++
    consecutiveErrs++
    postMessage({ type: 'diag', info: 'decode 异常 #' + decodeErrs + ': ' + (e && e.message ? e.message : e) })
    if (consecutiveErrs >= 3 && stream) {
      // 识别流状态可能已损坏：丢弃重建，从当前位置继续
      try {
        stream.free()
      } catch (e2) { /* 忽略 */ }
      stream = recognizer.createStream()
      consecutiveErrs = 0
      postMessage({ type: 'diag', info: '识别流已重建（连续异常自愈）' })
    }
    return
  }

  if (heartbeat) {
    postMessage({ type: 'diag', info: '心跳: 已收 ' + pcmCount + ' 块 PCM, 累计异常 ' + decodeErrs + ', 最近电平 ' + chunkRms.toFixed(3) + ', 当前文本长 ' + text.length })
  }
  // 端点检测：静音超限则先冲掉当前文本再重置流，避免上下文无限增长
  if (recognizer.isEndpoint(stream)) {
    if (text && text !== lastPartialText) {
      postMessage({ type: 'partial', text: text })
      lastPartialText = text
      lastPartialAt = Date.now()
    }
    recognizer.reset(stream)
    return
  }
  maybePostPartial(text)
}

function maybePostPartial(text) {
  if (!text || text === lastPartialText) return
  var now = Date.now()
  if (now - lastPartialAt < ASR_PARTIAL_INTERVAL_MS) return
  lastPartialAt = now
  lastPartialText = text
  postMessage({ type: 'partial', text: text })
}

onmessage = function (e) {
  var msg = e.data
  if (!msg || !msg.type) return
  switch (msg.type) {
    case 'init':
      handleInit()
      break
    case 'start':
      handleStart()
      break
    case 'stop':
      handleStop()
      break
    case 'pcm':
      handlePcm(msg.data)
      break
  }
}
