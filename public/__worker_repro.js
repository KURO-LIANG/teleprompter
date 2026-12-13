// W1/W2 共用：init {writeHotwords: bool}；喂注入 wav 的 PCM；回传 decode 状态
var recognizer = null
var stream = null
var listening = false

onmessage = function (e) {
  var msg = e.data
  if (msg.type === 'init') {
    importScripts('/wasm/sherpa-onnx-asr.js')
    importScripts('/wasm/sherpa-onnx-wasm-web.js')
    var Module = null
    initAsync()
    function initAsync() {
      SherpaOnnx({
        locateFile: (p) => '/wasm/' + p,
        print: () => {},
        printErr: () => {}
      }).then((m) => {
        Module = m
        var names = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']
        var files = names.map((f) => ({ f: f, bytes: null }))
        var ps = files.map((fi) =>
          fetch('/wasm/models/' + fi.f)
            .then((r) => r.arrayBuffer())
            .then((b) => { fi.bytes = new Uint8Array(b) }))
        Promise.all(ps).then(() => {
          files.forEach((fi) => Module.FS.writeFile('/' + fi.f, fi.bytes))
          if (msg.writeHotwords) {
            Module.FS.writeFile('/hotwords.txt', new TextEncoder().encode('小九今天 :1.5\n上完了厕所 :1.5\n狗粮和鲜食 :1.5'))
          }
          recognizer = createOnlineRecognizer(Module, buildCfg(msg.writeHotwords))
          listening = true
          postMessage({ type: 'ready', hotwords: !!msg.writeHotwords })
        })
      })
    }
    function buildCfg(hot) {
      return {
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: '/encoder.int8.onnx', decoder: '/decoder.int8.onnx', joiner: '/joiner.int8.onnx' },
          paraformer: { encoder: '', decoder: '' }, zipformer2Ctc: { model: '' }, nemoCtc: { model: '' }, toneCtc: { model: '' },
          tokens: '/tokens.txt', numThreads: 1, provider: 'cpu', debug: 0, modelType: '', modelingUnit: 'cjkchar', bpeVocab: ''
        },
        decodingMethod: hot ? 'modified_beam_search' : 'greedy_search',
        maxActivePaths: 4, enableEndpoint: 1,
        rule1MinTrailingSilence: 2.4, rule2MinTrailingSilence: 2.0, rule3MinUtteranceLength: 20,
        hotwordsFile: hot ? '/hotwords.txt' : '', hotwordsScore: 1.5,
        ctcFstDecoderConfig: { graph: '', maxActive: 3000 }, ruleFsts: '', ruleFars: ''
      }
    }
    return
  }
  if (msg.type === 'pcm') {
    if (!listening || !recognizer) { postMessage({ type: 'dbg', s: 'pcm 到达但未监听' }); return }
    var data = msg.data
    pcmCount = (pcmCount || 0) + 1
    if (!stream) stream = recognizer.createStream()
    var t0 = Date.now()
    stream.acceptWaveform(16000, data)
    var decodes = 0
    while (recognizer.isReady(stream)) {
      recognizer.decode(stream)
      decodes++
      if (decodes > 500) { postMessage({ type: 'dbg', s: '!! decode 超 500 次 chunk#' + pcmCount }); break }
    }
    var dt = Date.now() - t0
    var text = recognizer.getResult(stream).text || ''
    if (pcmCount % 10 === 0 || pcmCount === 1) postMessage({ type: 'dbg', s: 'chunk#' + pcmCount + ' decode=' + dt + 'ms decodes=' + decodes + ' text="' + text.slice(0, 24) + '"' })
    if (text && text !== (lastText || '')) { lastText = text; postMessage({ type: 'partial', text: text }) }
    if (pcmCount >= 100) postMessage({ type: 'dbg', s: 'DONE 100 块 text="' + text.slice(0, 24) + '"' })
    return
  }
}
var pcmCount = 0
var lastText = ''
