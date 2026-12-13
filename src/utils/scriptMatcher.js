// 语音跟随的稿件匹配纯函数（design.md §3）：归一化 + 窗口内 LCS 对齐
// 零 Vue / DOM / 第三方依赖；自测：node src/utils/scriptMatcher.js

export const DEFAULT_MATCH_OPTIONS = {
  window: 120,
  threshold: 0.55,
  minScore: 0.45,
  minRecLen: 2
}

// 归一化：全半角统一（NFKC）+ 小写 + 去标点/空白，仅保留 [a-z0-9_] 与 CJK 汉字。
// 与 App.vue tokenizeText 生成的 token.clean（\w + \u4e00-\u9fff，小写）同口径，
// 额外做 NFKC 使识别文本里的全角字母数字能对上稿件侧的半角。
export function normalizeText(s) {
  return String(s == null ? '' : s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9_\u4e00-\u9fff]/g, '')
}

// 识别文本分词：与 App.vue tokenizeText 相同的分段规则（汉字单字、其余按连续词段），
// clean 统一走 normalizeText；导出给调用方做增量缓存的 token 切分
export function tokenizeRecText(value) {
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
      // 与 App.vue tokenizeText 同口径：词段仅连续 ASCII 词字符（\w），
      // 非词字符（全角标点、重音字母等）即断词，走单字符兜底
      while (i < value.length && /[\w]/.test(value[i])) {
        word += value[i]
        i++
      }
      if (!word) { word = value[i]; i++ }
      tokens.push({ text: word, clean: normalizeText(word), br: false })
    }
  }
  return tokens
}

// 识别侧参与匹配的 clean 序列（空 clean 忽略）。
// recText 可传字符串，或 tokenizeRecText 产出的 token 数组 / clean 字符串数组（增量缓存用）
function collectRecCleans(recText) {
  const out = []
  if (Array.isArray(recText)) {
    for (let i = 0; i < recText.length; i++) {
      const t = recText[i]
      const c = typeof t === 'string' ? normalizeText(t) : (t && t.clean)
      if (c) out.push(c)
    }
    return out
  }
  const raw = typeof recText === 'string' ? recText : String(recText == null ? '' : recText)
  const toks = tokenizeRecText(raw)
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].clean) out.push(toks[i].clean)
  }
  return out
}

// 前向滑窗 LCS 匹配。baselineIndex 为当前已读到的稿件 token 下标（-1 表示未开始），
// 在 tokens[baselineIndex+1 .. baselineIndex+window] 内对识别 token 序列做最长公共
// 子序列（LCS）对齐：得分(e) = LCS(rec, tokens[win..e]) / rec token 总数。
// 选得分最高、平分取最靠前的终点 e（贪心最近的定位语义），得分 ≥ threshold 才返回。
// LCS 天然容忍错字（不命中）、漏读/ASR 吞词（中间跳过不计惩罚上限）、partial 回改
// （每次全量重算，无消费游标）；重复段落取最近出现，正确跟随朗读顺序。
// 返回 { newIndex, score, consumedRecTokens }：
// - newIndex：对齐终点的稿件 token 下标，恒 > baselineIndex，单次推进 ≤ window（防跳页）
// - consumedRecTokens：本次参与匹配的 rec token 总数（历史兼容字段，增量游标已弃用）
export function matchForward(recText, tokens, baselineIndex, options) {
  const opts = { ...DEFAULT_MATCH_OPTIONS, ...options }
  if (!Array.isArray(tokens) || !tokens.length) return null
  if (typeof baselineIndex !== 'number' || Number.isNaN(baselineIndex)) return null
  const recCleans = collectRecCleans(recText)
  if (!recCleans.length || recCleans.length < opts.minRecLen) return null

  const base = Math.floor(baselineIndex)
  const winStart = Math.max(0, base + 1)
  const winEnd = Math.min(tokens.length, winStart + opts.window)

  // 窗口内参与匹配的 token（clean 非空），idxs 映射回 tokens 原始下标
  const idxs = []
  const vals = []
  for (let j = winStart; j < winEnd; j++) {
    const clean = tokens[j] && tokens[j].clean
    if (clean) { idxs.push(j); vals.push(clean) }
  }
  const windowSet = new Set(vals)
  const m = recCleans.length
  const n = vals.length
  if (!m || !n) return null

  // LCS 滚动 DP：prev = dp[i-1][*]，cur = dp[i][*]；dp[i][j] = rec[:i] 与 vals[:j] 的 LCS 长度
  let prev = new Int16Array(n + 1)
  let cur = new Int16Array(n + 1)
  for (let i = 1; i <= m; i++) {
    const target = recCleans[i - 1]
    cur[0] = 0
    for (let j = 1; j <= n; j++) {
      cur[j] = target === vals[j - 1] ? prev[j - 1] + 1 : (prev[j] > cur[j - 1] ? prev[j] : cur[j - 1])
    }
    const tmp = prev
    prev = cur
    cur = tmp
  }

  // 评分分母 = 识别 token 中**存在于稿件窗口**的数量。小模型会输出大量稿件中
  // 根本不存在的乱码（如"鼎鼎鼎"）——这些字符不携带任何位置信息，若计入
  // 分母会把真实命中的得分稀释到阈值之下（实测 4 真实命中被 6 乱码稀释成
  // 0.4 导致跟随卡死）。乱码不扣分；位置信息只来自命中序列本身。
  let denominator = 0
  for (let i = 0; i < m; i++) {
    if (windowSet.has(recCleans[i])) denominator++
  }
  if (denominator < opts.minRecLen) return null

  // 命中数下限：LCS ≥ 2 才允许推进（单字锚定太弱——重读旧句时个别字也会
  // 撞上窗口后方的同字，单字就推进会造成假前进）
  if (prev[n] < 2) return null

  // 取得分最高、平分取最靠前的终点（最近出现语义）。
  // 返回两档：score ≥ threshold（立即推进）/ ≥ minScore（候选，调用方用
  // 时间一致性平滑确认）；低于 minScore 返回 null。
  let bestJ = 0
  let bestScore = 0
  for (let j = 1; j <= n; j++) {
    const s = prev[j] / denominator
    if (s > bestScore + 1e-9) {
      bestScore = s
      bestJ = j
    }
  }
  if (bestScore < opts.minScore || bestJ === 0) return null
  const newIndex = idxs[bestJ - 1]
  if (newIndex <= base) return null
  return { newIndex, score: bestScore, consumedRecTokens: m }
}

// ---- 自测（node 直跑入口）----

function runSelfTests() {
  const failures = []
  function assert(cond, msg) {
    if (!cond) throw new Error(msg)
  }
  function near(a, b) {
    return Math.abs(a - b) < 1e-9
  }
  function test(name, fn) {
    try {
      fn()
      console.log('PASS ' + name)
    } catch (e) {
      failures.push(name)
      console.log('FAIL ' + name + ' - ' + (e && e.message))
    }
  }

  const script1 = tokenizeRecText('今天天气很好 我们一起去公园散步 明天再继续')

  test('0 normalizeText 归一化口径', () => {
    assert(normalizeText('Ｈｅｌｌｏ， ＷＯＲＬＤ！') === 'helloworld', '全角字母+标点: ' + normalizeText('Ｈｅｌｌｏ， ＷＯＲＬＤ！'))
    assert(normalizeText('你好，世界！ Hi.') === '你好世界hi', '中文标点+英文')
    assert(normalizeText('ＡＢＣ１２３') === 'abc123', '全角字母数字')
    assert(normalizeText('  A B\tC\nD  ') === 'abcd', '去所有空白')
  })

  test('1 正常逐句前进', () => {
    const r1 = matchForward('今天天气很好', script1, -1)
    assert(r1 && r1.newIndex === 5 && r1.score === 1 && r1.consumedRecTokens === 6, JSON.stringify(r1))
    const r2 = matchForward('我们一起去公园散步', script1, r1.newIndex)
    assert(r2 && r2.newIndex === 15 && r2.score === 1 && r2.consumedRecTokens === 9, JSON.stringify(r2))
    assert(r2.newIndex > r1.newIndex, '只前进不回退')
    const r3 = matchForward(['今', '天', '天', '气', '很', '好'], script1, -1)
    assert(r3 && r3.newIndex === 5 && r3.score === 1, '数组输入: ' + JSON.stringify(r3))
  })

  test('2 有错字仍命中', () => {
    const r = matchForward('今天天气很糟 我们一起去公园散步', script1, -1)
    assert(r && r.newIndex === 15 && r.score === 1 && r.consumedRecTokens === 15, JSON.stringify(r))
  })

  test('3 跳 1-2 字命中', () => {
    const script2 = tokenizeRecText('今天天气非常好 我们出发吧')
    const r = matchForward('今天天气好 我们出发吧', script2, -1)
    assert(r && r.newIndex === 12 && r.score === 1 && r.consumedRecTokens === 10, JSON.stringify(r))
    const script3 = tokenizeRecText('这是一个很好的例子')
    const r2 = matchForward('这是个很好的例子', script3, -1)
    assert(r2 && r2.newIndex === 8 && r2.score === 1, JSON.stringify(r2))
  })

  test('4 重读不回退', () => {
    assert(matchForward('今天天气很好', script1, 5) === null, '重读已读整句应返回 null')
    assert(matchForward('好 今天', script1, 5) === null, '重读已读片段应返回 null')
  })

  test('5 超窗内容不跳页', () => {
    const script4 = tokenizeRecText('开头十个字' + '甲乙丙丁戊己庚辛壬癸'.repeat(13) + '结尾句在这里出现')
    const baseline = 4
    assert(matchForward('结尾句在这里出现', script4, baseline) === null, '窗外内容应返回 null')
    const r = matchForward('乙丙丁戊', script4, baseline)
    assert(r && r.newIndex === 9 && r.score === 1, JSON.stringify(r))
    assert(r.newIndex - baseline <= DEFAULT_MATCH_OPTIONS.window, '终点距 baseline ≤ window')
  })

  test('6 rec 过短返回 null', () => {
    assert(matchForward('今', script1, 0) === null, '单 token')
    assert(matchForward('', script1, 0) === null, '空串')
    assert(matchForward('，。！', script1, 0) === null, '纯标点')
    assert(matchForward('hello', script1, 0) === null, '单个英文词')
  })

  test('7 中英混排', () => {
    const script5 = tokenizeRecText('今天是周一 我们开会讨论 project timeline 明天见')
    const r1 = matchForward('今天是周一 我们开会讨论 project timeline 明天见', script5, -1)
    assert(r1 && r1.newIndex === 19 && r1.score === 1 && r1.consumedRecTokens === 16, JSON.stringify(r1))
    const r2 = matchForward('今天是周一 我们开会讨论 project timline 明天见', script5, -1)
    assert(r2 && r2.newIndex === 19 && r2.score === 1, JSON.stringify(r2))
    const r3 = matchForward('今天是周一 我们开会讨论 ＰＲＯＪＥＣＴ timeline 明天见', script5, -1)
    // 切词收紧后全角字母逐字成单 token（clean 为半角字母），单个字母不命中
    // 稿件的 'project' 整词 → 7 个字母 miss，其余 15 个 token 命中，15/22 ≥ 0.6 仍推进
    assert(r3 && r3.newIndex === 19 && r3.score === 1, JSON.stringify(r3))
    // 全角标点断词回归（缺陷修复）：稿件 'Monday，today' 不再合并为 mondaytoday
    const script6 = tokenizeRecText('Monday，today is fine')
    const cleans6 = script6.map((t) => t.clean).filter(Boolean)
    assert(cleans6.join('|') === 'monday|today|is|fine', '全角逗号断词: ' + cleans6.join('|'))
    const r4 = matchForward('Monday today is fine', script6, -1)
    assert(r4 && r4.newIndex === 6 && r4.score === 1, JSON.stringify(r4))
  })

  test('8 末尾语气词不推进终点（LCS 忽略尾部未命中）', () => {
    const r = matchForward('今天天气很好 呃', script1, -1)
    assert(r && r.newIndex === 5 && r.score === 1 && r.consumedRecTokens === 7, JSON.stringify(r))
  })

  test('9 ASR 中途吞词仍对齐（真实场景：小模型丢一截字）', () => {
    // 用户实测：念"今天下午三点，我们在会议室召开"被识别成"今天天三市产品频鼎鼎大家"
    // 错误率约 40%，LCS 得分 ~0.58 落在候选档（≥ minScore），调用方确认后推进
    const script7 = tokenizeRecText('今天下午三点 我们在会议室召开产品评审 请大家准时参加')
    const r = matchForward('今天天三市产品频鼎鼎大家', script7, -1)
    assert(r && r.newIndex >= 18 && r.score >= 0.6, JSON.stringify(r))
    // 现场复现的小九稿件场景（空格 token 占位使 粮@23）
    const script8 = tokenizeRecText('小九今天早上已经上完了厕所 现在在吃饭 吃的狗粮和鲜食')
    const r2 = matchForward('玖天天上网现在狗粮', script8, -1)
    assert(r2 && r2.newIndex === 23 && near(r2.score, 6 / 7), JSON.stringify(r2))
  })

  test('10 partial 回改不再卡死（全量重算，无消费游标）', () => {
    const script9 = tokenizeRecText('今天下午三点 我们在会议室召开产品评审')
    // 第一条 partial 锚定到 三(4)
    const r1 = matchForward('今天三', script9, -1)
    assert(r1 && r1.newIndex === 4 && r1.score === 1, JSON.stringify(r1))
    // partial 回改 今天三→今天天三：老游标方案会永久错位，LCS 全量重算不受影响
    const r2 = matchForward('今天天三', script9, r1.newIndex)
    assert(r2 === null || r2.newIndex >= r1.newIndex, '回改后不回退: ' + JSON.stringify(r2))
    // 后续 partial 补全后继续推进
    const r3 = matchForward('今天天三点我们在会议室召开', script9, r1.newIndex)
    assert(r3 && r3.newIndex >= 14 && r3.score >= 0.6, JSON.stringify(r3))
  })

  console.log(failures.length ? failures.length + ' test(s) FAILED' : 'All tests passed')
  if (failures.length) process.exitCode = 1
}

// ESM 直跑检测：import.meta.url 与 process.argv[1] 比较（不引 node 模块，保持浏览器打包干净）
if (typeof process !== 'undefined' && process.argv && process.argv[1] &&
    decodeURIComponent(import.meta.url) === 'file://' + process.argv[1]) {
  runSelfTests()
}
