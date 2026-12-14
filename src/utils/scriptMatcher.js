// 语音跟随的稿件匹配纯函数（design.md §3）：归一化 + 窗口内加权 LCS 对齐
// 零 Vue / DOM / 第三方依赖；自测：node src/utils/scriptMatcher.js
//
// 阶段1（拼音加权匹配）：LCS 从"汉字精确等权"升级为"最大权重公共子序列"——
//   同字 1.0 > 无声调同音 0.85 > 声母近似且韵母相同 0.7 > 0。
//   中文 ASR 错字以同音替换为主（玖/九、在/再），精确 LCS 对替换型错字计 0 分，
//   得分被压到阈值之下导致跟随卡死（见 current-diagnosis §4）；拼音等价类直接
//   针对此缺口。定位目标从"识别准确"转为"已知文稿的朗读位置定位准确"。
import { PINYIN_TABLE } from './pinyinTable.js'

export const DEFAULT_MATCH_OPTIONS = {
  window: 120,
  threshold: 0.55,
  minScore: 0.45,
  minRecLen: 2,
  // 同音（无声调拼音有交集）权重；声母近似且韵母相同权重（Suflyor 同音 0.85 实证）
  pinyinWeight: 0.85,
  initialWeight: 0.7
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

// ── 拼音归一码（阶段1 加权匹配的基础）──
// 为每个 token 预计算"无声调拼音变体"并缓存（窗口/识别 token 高度重复，
// 缓存后 DP 内只剩字符串比较，避免逐对查表），变体结构 { py, ini, fin }：
// py = 无声调整串，ini/fin = 声母/韵母（零声母音节 ini=''，如 an/en/er）。
const INITIAL_APPROX = { z: 'zh', zh: 'z', c: 'ch', ch: 'c', s: 'sh', sh: 's', l: 'n', n: 'l', f: 'h', h: 'f' }
const FINAL_APPROX = { an: 'ang', ang: 'an', en: 'eng', eng: 'en', in: 'ing', ing: 'in' }
const _variantCache = new Map() // clean -> null | [{py,ini,fin}]

// token 的拼音变体记录：仅单个汉字有拼音（查 PINYIN_TABLE，表外回退 [原字]
// ——生僻字保持"原字精确匹配"语义）；多字词/拉丁/数字 token 无拼音（null）
function pinyinVariants(clean) {
  let v = _variantCache.get(clean)
  if (v !== undefined) return v
  v = null
  if (clean.length === 1 && clean >= '\u4e00' && clean <= '\u9fff') {
    const pys = PINYIN_TABLE[clean]
    const list = pys ? pys.split('|') : [clean]
    v = list.map(function (py) {
      let ini = ''
      let fin = py
      if (py.length >= 3 && (py[0] === 'z' || py[0] === 'c' || py[0] === 's') && py[1] === 'h') {
        ini = py.slice(0, 2)
        fin = py.slice(2)
      } else if (py.length >= 2 && 'bpmfdtnlgkhjqxrzcsyw'.indexOf(py[0]) !== -1) {
        ini = py[0]
        fin = py.slice(1)
      }
      return { py: py, ini: ini, fin: fin }
    })
  }
  _variantCache.set(clean, v)
  return v
}

// 两个单字 token 的匹配权重（clean 已不相等时调用）：同音（任一无声调变体
// 相等，含表外回退原字）0.85；声母近似（z/zh、c/ch、s/sh、l/n、f/h 双向）
// 且韵母相同，或声母相同且韵母近似（an/ang、en/eng、in/ing 双向）0.7；否则 0
function pairWeight(a, b, pinyinWeight, initialWeight) {
  const va = pinyinVariants(a)
  const vb = pinyinVariants(b)
  if (!va || !vb) return 0
  let best = 0
  for (let i = 0; i < va.length; i++) {
    const x = va[i]
    for (let j = 0; j < vb.length; j++) {
      const y = vb[j]
      if (x.py === y.py) return pinyinWeight
      if (x.fin === y.fin && INITIAL_APPROX[x.ini] === y.ini) best = initialWeight
      else if (x.ini === y.ini && FINAL_APPROX[x.fin] === y.fin) best = initialWeight
    }
  }
  return best
}

// 导出给测试/诊断：两个单字的匹配权重（同字 1.0）
export function charPairWeight(a, b) {
  if (a === b) return 1
  return pairWeight(a, b, DEFAULT_MATCH_OPTIONS.pinyinWeight, DEFAULT_MATCH_OPTIONS.initialWeight)
}

// 前向滑窗加权 LCS 匹配。baselineIndex 为当前已读到的稿件 token 下标（-1 表示
// 未开始），在 tokens[baselineIndex+1 .. baselineIndex+window] 内对识别 token
// 序列做**最大权重公共子序列**对齐：命中得 w = 两字权重（同字 1.0 / 同音 0.85 /
// 声母韵母近似 0.7），不命中得 0。得分(e) = 对齐权重和 / 识别侧有效分母。
// 选得分最高、平分取最靠前的终点 e（贪心最近的定位语义）。
// 加权 LCS 天然容忍同音/近音错字（降权命中而非零分）、漏读/ASR 吞词（中间跳过
// 不计惩罚上限）、partial 回改（每次全量重算，无消费游标）；重复段落取最近出现。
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

  // 窗口拼音全集：用于识别 token 的"存在性"判定（乱码豁免的权重版）
  const windowPinyinSet = new Set()
  for (let j = 0; j < n; j++) {
    const v = pinyinVariants(vals[j])
    if (v) for (let k = 0; k < v.length; k++) windowPinyinSet.add(v[k].py)
  }

  // 评分分母 = 识别 token 中**存在于稿件窗口**的权重和（每 token 计 1.0）。
  // "存在"= 字形在窗口，或拼音（无声调任一变体）与窗口任一 token 拼音有交集。
  // 小模型会输出大量稿件中根本不存在的乱码（如"鼎鼎鼎"）——这些字符不携带
  // 任何位置信息，若计入分母会把真实命中的得分稀释到阈值之下（实测 4 真实
  // 命中被 6 乱码稀释成 0.4 导致跟随卡死）。乱码不扣分；位置信息只来自命中。
  let denominator = 0
  const recQualifies = new Array(m)
  for (let i = 0; i < m; i++) {
    const clean = recCleans[i]
    let ok = windowSet.has(clean)
    if (!ok) {
      const v = pinyinVariants(clean)
      if (v) {
        for (let k = 0; k < v.length; k++) {
          if (windowPinyinSet.has(v[k].py)) { ok = true; break }
        }
      }
    }
    recQualifies[i] = ok
    if (ok) denominator++
  }
  if (denominator < opts.minRecLen) return null

  // 加权 LCS 滚动 DP：prevW = dp[i-1][*] 权重和，prevC = 对应路径上权重>0
  // 的对齐数（命中数）。同分时取命中数更多的一条（命中数下限的判定口径）。
  const pw = opts.pinyinWeight
  const iw = opts.initialWeight
  let prevW = new Float64Array(n + 1)
  let curW = new Float64Array(n + 1)
  let prevC = new Int16Array(n + 1)
  let curC = new Int16Array(n + 1)
  for (let i = 1; i <= m; i++) {
    const target = recCleans[i - 1]
    const tv = recQualifies[i - 1] ? pinyinVariants(target) : null // 不存在=乱码：不给任何权重
    curW[0] = 0
    curC[0] = 0
    for (let j = 1; j <= n; j++) {
      let w = 0
      const val = vals[j - 1]
      if (target === val) {
        w = 1
      } else if (tv) {
        w = pairWeight(target, val, pw, iw)
      }
      // 对角（命中）> 上 > 左，浮点同分（1e-9 内）取命中数更多者
      let bw = prevW[j - 1] + w
      let bc = prevC[j - 1] + (w > 0 ? 1 : 0)
      if (prevW[j] > bw + 1e-9 || (prevW[j] > bw - 1e-9 && prevC[j] > bc)) { bw = prevW[j]; bc = prevC[j] }
      if (curW[j - 1] > bw + 1e-9 || (curW[j - 1] > bw - 1e-9 && curC[j - 1] > bc)) { bw = curW[j - 1]; bc = curC[j - 1] }
      curW[j] = bw
      curC[j] = bc
    }
    const tw = prevW; prevW = curW; curW = tw
    const tc = prevC; prevC = curC; curC = tc
  }

  // 取得分最高、平分取最靠前的终点（最近出现语义）。
  // 返回两档：score ≥ threshold（立即推进）/ ≥ minScore（候选，调用方用
  // 时间一致性平滑确认）；低于 minScore 返回 null。
  let bestJ = 0
  let bestScore = 0
  let bestHits = 0
  for (let j = 1; j <= n; j++) {
    const s = Math.min(1, prevW[j] / denominator)
    if (s > bestScore + 1e-9) {
      bestScore = s
      bestJ = j
      bestHits = prevC[j]
    }
  }
  // 命中数下限：本次定位对齐中权重>0 的对齐数 ≥ 2 才允许推进（单字锚定太弱
  // ——重读旧句时个别字也会撞上窗口后方的同字，单字就推进会造成假前进）
  if (bestScore < opts.minScore || bestJ === 0 || bestHits < 2) return null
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
    // 现场复现的小九稿件场景（空格 token 占位使 粮@23）。
    // 阶段1 拼音加权后：玖→九 同音 0.85（且凭拼音计入分母）；网（wang）与窗口
    // 字形/拼音均无交集 → 乱码豁免（分子分母都不计）。7 个权重>0 对齐 / 8 存在
    // token → 6.85/8 ≈ 0.856（旧精确 LCS 为 6/7 ≈ 0.857，语义升级后断言同步更新）
    const script8 = tokenizeRecText('小九今天早上已经上完了厕所 现在在吃饭 吃的狗粮和鲜食')
    const r2 = matchForward('玖天天上网现在狗粮', script8, -1)
    assert(r2 && r2.newIndex === 23 && near(r2.score, 6.85 / 8), JSON.stringify(r2))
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

  test('11 同音错字 0.85 权重（阶段1 核心）', () => {
    // 权重函数直接断言：同音（无声调拼音有交集）0.85，同字 1.0，无关 0
    assert(charPairWeight('九', '九') === 1, '同字应为 1.0')
    assert(charPairWeight('九', '玖') === 0.85, '玖/九 同音: ' + charPairWeight('九', '玖'))
    assert(charPairWeight('在', '再') === 0.85, '在/再 同音')
    assert(charPairWeight('帐', '账') === 0.85, '帐/账 同音')
    assert(charPairWeight('大', '家') === 0, '无关字应为 0')
    // 行为：小九 被识别为 小玖 —— 玖凭拼音计入分母并 0.85 命中，整句仍高分推进
    const s11 = tokenizeRecText('小九在公园玩耍')
    const r11 = matchForward('小玖在公园玩耍', s11, -1)
    assert(r11 && r11.newIndex === 6 && r11.score >= 0.6, JSON.stringify(r11))
    // 在/再：首个字同音错字不阻塞推进
    const s12 = tokenizeRecText('我在这里等你回来')
    const r12 = matchForward('再这里等你回来', s12, -1)
    assert(r12 && r12.newIndex === 7 && r12.score >= 0.6, JSON.stringify(r12))
    // 帐/账：中段同音错字
    const s13 = tokenizeRecText('这一笔账要记清楚')
    const r13 = matchForward('这一笔帐要记清楚', s13, -1)
    assert(r13 && r13.newIndex === 7 && r13.score >= 0.6, JSON.stringify(r13))
  })

  test('12 声母/韵母近似 0.7 权重', () => {
    // 声母近似（双向）：z/zh、l/n；韵母近似（双向）：an/ang、in/ing
    assert(charPairWeight('早', '找') === 0.7, '早(zao)/找(zhao): ' + charPairWeight('早', '找'))
    assert(charPairWeight('找', '早') === 0.7, '双向对称')
    assert(charPairWeight('奶', '赖') === 0.7, '奶(nai)/赖(lai) n/l: ' + charPairWeight('奶', '赖'))
    assert(charPairWeight('赖', '奶') === 0.7, '双向对称')
    assert(charPairWeight('万', '网') === 0.7, '万(wan)/网(wang) an/ang')
    assert(charPairWeight('金', '京') === 0.7, '金(jin)/京(jing) in/ing')
    // 零声母不参与近似（'' 声母不与任何声母互认）
    assert(charPairWeight('安', '航') === 0, '零声母 an 不近 ang 的 h-: ' + charPairWeight('安', '航'))
    // 行为：近音错字不计入证据，但其余精确字照常锚定推进（不因错字卡死）
    const s14 = tokenizeRecText('早上八点准时出发')
    const r14 = matchForward('找上八点准时出发', s14, -1)
    assert(r14 && r14.newIndex === 7 && r14.score >= 0.6, JSON.stringify(r14))
  })

  test('13 混合场景：同音 + 近音 + 乱码 + 正确字整体推进', () => {
    // 宗→总(0.85) 杰→结(0.85) 尚→上(0.85) 同音；四(si)与窗口无拼音交集但
    // 近似于 始(shi)——"存在性"口径下不算 token（乱码豁免对称：分子分母都不计）；
    // 鼎鼎 纯乱码。9 个存在 token 全对齐 → 8.55/9
    const s15 = tokenizeRecText('季度总结会议马上开始')
    const r15 = matchForward('季度宗杰会议马尚开四鼎鼎', s15, -1)
    assert(r15 && r15.newIndex === 8, JSON.stringify(r15))
    assert(r15.score >= 0.6 && r15.score <= 1, '得分落在 [0.6,1]: ' + r15.score)
    // 乱码主导的识别串仍被豁免逻辑拒绝（不假前进）
    assert(matchForward('鼎鼎鼎鼎', s15, -1) === null, '纯乱码应返回 null')
  })

  test('14 性能 sanity：窗口 120 × rec 10 单次 < 5ms', () => {
    const big = tokenizeRecText('今天下午我们在会议室召开产品评审请大家准时参加'.repeat(6)) // 144 字 > 窗口
    const rec = '午我们在会议室召开产' // 10 字，落在窗口内
    matchForward(rec, big, 0) // 预热：拼音表缓存/变体归一化填充
    const N = 50
    let sum = 0
    console.time('matchForward 120x10 x' + N)
    for (let k = 0; k < N; k++) {
      const t0 = process.hrtime.bigint()
      matchForward(rec, big, 0)
      sum += Number(process.hrtime.bigint() - t0)
    }
    console.timeEnd('matchForward 120x10 x' + N)
    const perMs = sum / N / 1e6
    console.log('avg ' + perMs.toFixed(3) + ' ms/call')
    assert(perMs < 5, '平均单次 ' + perMs.toFixed(3) + 'ms 应 < 5ms')
  })

  console.log(failures.length ? failures.length + ' test(s) FAILED' : 'All tests passed')
  if (failures.length) process.exitCode = 1
}

// ESM 直跑检测：import.meta.url 与 process.argv[1] 比较（不引 node 模块，保持浏览器打包干净）
if (typeof process !== 'undefined' && process.argv && process.argv[1] &&
    decodeURIComponent(import.meta.url) === 'file://' + process.argv[1]) {
  runSelfTests()
}
