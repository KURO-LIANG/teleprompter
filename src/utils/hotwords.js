// ============================================================
// 稿件 → sherpa-onnx 热词文本（阶段 4c：已知稿件 → 识别偏置）
// 思路来自 open-prompter 的 ScriptBiasVocabulary（MIT，"全稿提取区分度词表
// → contextualStrings 识别偏置"），打分按中文重写：
//   - 英文大小写/缩写信号全部失效，改用「低频字优先」：含拼音表外汉字
//     （src/utils/pinyinTable.js 收录 ~2 万常用字，表外 ≈ 生僻低频）的词
//     排最前；其余按词长降序（长词区分度更高）。
//   - 建模单元为 cjkchar，热词必须是连续汉字串（sherpa 对编码失败的热词
//     会整条跳过并打日志，不会致命，但纯英文/混合词无偏置价值，直接不产出）。
// 输出格式（sherpa-onnx hotwordsFile 每行一条）：`词 :分数`
// 注意：sherpa-onnx 要求热词必须配合 modified_beam_search 解码
// （greedy_search + hotwordsFile 会被 C 端拒绝），见 asr-worker.js。
//
// 零 Vue / DOM / 第三方依赖；自测：node src/utils/hotwords.js
// ============================================================

import { PINYIN_TABLE } from './pinyinTable.js'

// 纯汉字串（基本区 U+4E00-U+9FFF，与 App tokenize 的 CJK 判定一致）
const CJK_RE = /^[\u4e00-\u9fff]+$/
const MIN_WORD_LEN = 2 // 单字无区分度（open-prompter 同款硬排除）
const MAX_WORD_LEN = 6 // 超长词覆盖面窄且占用预算
const DEFAULT_MAX_LINES = 50
const DEFAULT_SCORE = 1.5

function rareCharCount(word) {
  let n = 0
  for (const ch of word) {
    if (!PINYIN_TABLE[ch]) n++
  }
  return n
}

// ── 主入口 ──
// tokens: App.tokenizeText 产出的稿件 token（{ text, clean, br }；clean 非空
// 序列参与，换行/空白/标点 token 的 clean 为空，天然作为 run 分隔）
// 返回多行热词文本；无可提取热词时返回 ''（调用方按"无热词"处理，
// 引擎侧保持 greedy_search 行为不变）
export function generateHotwords(tokens, opts = {}) {
  const arr = Array.isArray(tokens) ? tokens : []
  const minLen = opts.minLen || MIN_WORD_LEN
  const maxLen = Math.min(opts.maxLen || MAX_WORD_LEN, MAX_WORD_LEN)
  const maxLines = opts.maxLines || DEFAULT_MAX_LINES
  const score = opts.score != null ? opts.score : DEFAULT_SCORE

  // 1) 连续汉字 run 切分：只跨越"单条 token clean 即纯汉字"的相邻 token；
  //    英文词/数字/标点/换行均断开 run（cjkchar 单元下跨字型热词无意义）
  const runs = []
  let run = ''
  for (let i = 0; i < arr.length; i++) {
    const t = arr[i]
    if (t && !t.br && typeof t.clean === 'string' && CJK_RE.test(t.clean)) {
      run += t.clean
    } else if (run) {
      runs.push(run)
      run = ''
    }
  }
  if (run) runs.push(run)

  // 2) 每条 run 内 2-6 字滑窗，去重（保留首次出现顺序，保证输出确定性）
  const seen = new Map() // word -> 首次出现序号
  let order = 0
  for (const s of runs) {
    for (let len = minLen; len <= maxLen; len++) {
      for (let i = 0; i + len <= s.length; i++) {
        const w = s.slice(i, i + len)
        if (!seen.has(w)) seen.set(w, order++)
      }
    }
  }
  if (!seen.size) return ''

  // 3) 排序（确定性）：低频字数降序 → 词长降序 → 首现顺序。
  //    同稿重复出现的词不加权（open-prompter 同款取舍：频率不占预算，
  //    避免通用词靠出现次数挤掉专名）
  const words = [...seen.keys()]
  words.sort((a, b) => {
    const ra = rareCharCount(a)
    const rb = rareCharCount(b)
    if (ra !== rb) return rb - ra
    if (a.length !== b.length) return b.length - a.length
    return (seen.get(a) || 0) - (seen.get(b) || 0)
  })

  // 4) 预算截断 + 生成文本（每行 `词 :分数`，分数交给引擎 hotwordsScore 同值）
  return words
    .slice(0, maxLines)
    .map((w) => w + ' :' + score)
    .join('\n')
}

// ---- 自测（node 直跑入口，与 scriptMatcher.js 同款模式）----
function runSelfTests() {
  const failures = []
  function assert(cond, msg) {
    if (!cond) failures.push(msg)
    console.log((cond ? 'PASS' : 'FAIL') + ' ' + msg)
  }
  // 模拟 App.tokenizeText 的产物形态：汉字单字 token、英文词 token、换行 token
  const tok = (text, clean) => ({ text, clean, br: false })
  const brTok = () => ({ text: '\n', clean: '', br: true })

  function tokenize(text) {
    const out = []
    for (const ch of text) {
      if (ch === '\n') out.push(brTok())
      else if (/[\u4e00-\u9fff]/.test(ch)) out.push(tok(ch, ch))
      else if (/\s/.test(ch)) out.push(tok(ch, ''))
      else out.push(tok(ch, ''))
    }
    return out
  }

  let result

  test('1 基本滑窗与格式', () => {
    result = generateHotwords(tokenize('人工智能改变世界'))
    const lines = result.split('\n')
    assert(lines.length <= 50, '行数 ≤ 50')
    assert(lines.every((l) => /^[\u4e00-\u9fff]{2,6} :1\.5$/.test(l)), '每行形如 "汉字串 :1.5"')
    assert(lines.some((l) => l.startsWith('人工智能')), '长词"人工智能"在列')
  })

  test('2 run 切分：英文/换行/空白断开', () => {
    result = generateHotwords(tokenize('你好 MONDAY 世界\n再见'))
    const lines = result.split('\n')
    // 词部（分数前的部分）不得含英文/数字（分数 ":1.5" 含数字属正常格式）
    const wordPart = (l) => l.slice(0, l.lastIndexOf(' :'))
    assert(lines.every((l) => /^[^\x00-\x7f]+$/.test(wordPart(l))), '热词词部不含英文/数字')
    assert(!lines.some((l) => l.startsWith('界再见')), '换行断开 run（界再见不产生）')
    assert(lines.some((l) => l.startsWith('你好')), '你好在列')
  })

  test('3 低频字优先：生僻字词排最前', () => {
    // 瓧/瓰 为拼音表外生僻字（见自测 6 前置断言），前程/似锦全为常用字
    assert(!PINYIN_TABLE['瓧'] && !PINYIN_TABLE['瓰'], '瓧/瓰 确在拼音表外')
    result = generateHotwords(tokenize('前程似锦'))
    const normal = result.split('\n')[0]
    result = generateHotwords(tokenize('瓧瓰前程似锦'))
    const rare = result.split('\n')[0]
    assert(/[瓧瓰]/.test(rare), '含生僻字的词排第一（实际: ' + rare + '）')
    assert(normal.length > 0, '纯常用稿也产出合理词（实际: ' + normal + '）')
  })

  test('4 去重与确定性：同输入两次输出一致', () => {
    const t = tokenize('今天下午我们在会议室召开产品评审，会议三点半开始')
    assert(generateHotwords(t) === generateHotwords(t), '同输入输出一致（确定性）')
    const lines = generateHotwords(t).split('\n')
    assert(new Set(lines).size === lines.length, '无重复行')
  })

  test('5 上限 50 行', () => {
    // 60 字连续汉字 run，滑窗候选远超 50
    const long = '今天下午我们在会议室召开产品评审会议讨论新产品发布计划以及市场推广策略和预算安排'.slice(0, 60)
    result = generateHotwords(tokenize(long))
    assert(result.split('\n').length <= 50, '长稿输出 ≤ 50 行（实际 ' + result.split('\n').length + '）')
  })

  test('6 空输入/无汉字输入返回空串', () => {
    assert(generateHotwords([]) === '', '空数组 → ""')
    assert(generateHotwords(tokenize('hello world\nMONDAY')) === '', '纯英文 → ""')
    assert(generateHotwords(null) === '', 'null → ""')
  })

  test('7 单字 run 不产出（词长下限 2）', () => {
    result = generateHotwords(tokenize('的'))
    assert(result === '', '单字 run → ""')
    result = generateHotwords(tokenize('的了'))
    assert(result === '的了 :1.5', '两字 run → 一行（实际: ' + JSON.stringify(result) + '）')
  })

  console.log(failures.length ? failures.length + ' test(s) FAILED' : 'All tests passed')
  if (failures.length) process.exitCode = 1
}

function test(name, fn) {
  try {
    fn()
  } catch (e) {
    console.log('FAIL ' + name + ' 异常: ' + e.message)
  }
}

// ESM 直跑检测（与 scriptMatcher.js 同款：不引 node 模块，保持浏览器打包干净）
if (typeof process !== 'undefined' && process.argv && process.argv[1] &&
    decodeURIComponent(import.meta.url) === 'file://' + decodeURIComponent(process.argv[1])) {
  runSelfTests()
}
