// 块的 schema 与清洗：五段定义、块字段规范、模型返回值的规范化



/* ---------- 块 schema ---------- */

export const SECTIONS = [
  { id: 'core', title: '核心结论' },
  { id: 'detail', title: '推导 / 细节' },
  { id: 'qa', title: '高频问法' },
  { id: 'pitfall', title: '我踩过的坑' },
  { id: 'todo', title: '待补' },
]

export const BLOCK_SPEC = `
可用块类型与字段（只准用这些 type）：
- paragraph   { text }                          一段叙述
- definition  { term, text, detail }            概念卡：术语 / 一句话定义 / 展开（detail 可空）
- formula     { title, latex, text }            公式：title 一句话说这条在算什么 / latex / text 变量或解读
- comparison  { left, right, rows:[{k,a,b}] }   对比卡：左右两个方案 + 对比行
- qa          { question, answer }              问答卡：面试官原话 + 你的答法
- pitfall     { text, cause, avoid }            坑卡：现象 / 原因 / 怎么避免
- steps       { text, items:[...] }             步骤卡（text 是这组步骤叫什么）
- callout     { tone:'tip'|'warn', text }       提示卡
- bulletList  { text, items:[...] }             列表（text 是这组条目在讲什么，三条以上必填）
- heading     { level:3, text }                 小标题：一段里确实装着几件事时，给其中一组起个名字
- code        { text }                          代码
- todo        { text }                          还没查清的占位
**不要用 heading 冒充段落标题。** 五个大段（核心结论 / 推导 / 高频问法 / 我踩过的坑 / 待补）由程序按 section 字段自动生成，模型只准输出 level 3 的小标题。

**bulletList 的 text 三条以上必填。** 一组并列条目摆在页面上，读者得先知道这组在讲什么，否则就是一坨从中间开始的列表。text 是那行小标题（「同质其实有两种含义」「两条估计路线的代价」），items 才是条目本身。没有名字的列表说明这组话还没想清楚要说什么 —— 先想清楚，再写。

**什么时候该起小标题：** 一段里确实装着两件以上的事、而且每件事底下还有好几块，才起。判据不是块数，是「这几块合起来在讲一件事、跟上下那几块讲的不是同一件」。给一件事起标题是废话；把一件事硬拆成两个小标题是割裂。这一层是给读者的路标，不是目录。

**formula 的 title 必填。** 一条公式摆在页面上，读者第一眼要能知道它在算什么——title 就是那行小标题（「ATE 按处理状态加权」「CUPED 的方差缩减比例」）。text 讲变量和前提，不能拿它代替 title：只给 latex 是一堵墙，读者得自己反推这条式子在算啥。

text / answer / detail 这些长文本字段里可以用 \\n 换行，界面上会真的断行。适合「一句话结论 + 换行 + 一句限定」这种两行式写法；但别用换行去模仿表格或多级缩进，那属于该拆块的情况。**换行也不等于拆开**：一段里连着四五句话，那是四五件事，该拆块或改成 bulletList，不是插几个 \\n 让它看起来分行了。
关键字可以用 **两个星号** 加粗，行内术语可以用 \`反引号\` 标成代码。加粗只留给真正要扫一眼的关键词，一段里别超过两处。

**正文里不许出现「库外」这类来源标注。** 哪些内容来自模型自己的知识，由程序在别的字段上记，不写进 text：不要出现「【库外】」「（库外知识）」「库外补充：」「外部知识」这类字样，也不要写「以下为补充」当小标题顶替它。削标记的时候会连带弄坏句子，而读者要看的是内容本身，不是来源标签。

引用别的笔记：正文里提到库里另一篇笔记讲的东西时，写 [[那篇的完整标题]]（中文方括号要写两遍、标题一个字都不能改）。找不到确切标题就别硬编，宁可不用。
- 整段只有这一个引用、没有别的话时，会渲染成一张跳转卡片，适合放在某段里做「相关」。
- 标题对不上任何一篇时，界面上会显示成虚线「未创建」，点一下才新建。`

export const SECTION_SPEC = `
每个块必须带 section 字段，取值：
- core     核心结论：只放**断言**（一句能被追问「凭什么」的话，带关键数字）；名词解释用 definition 放这里
- detail   推导 / 细节：支撑上面那句断言的东西（公式、前提、无偏性、与替代方案对比）
- qa       高频问法：面试官真会这么问的原话 + 答法。**qa 卡只能放这一段**，少写 answer 就是一张点开空白的卡
- pitfall  我踩过的坑：真答错过、做错过的事 + 怎么改。**pitfall 卡只能放这一段**
- todo     还没查清的先占位`


/* ---------- 把模型返回的块洗干净 ---------- */

export const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v))
export const arr = (v) => (Array.isArray(v) ? v : [])

// 回答里用这一行切开「引你自己的笔记」和「模型自己的知识」。
// 只给程序认，正文渲染和写进笔记之前都要削掉，用户永远看不到这几个字。
export const OUTSIDE_MARK = '【库外】'
// 模型不会老实写同一个字面量：见过「【库外知识】」「[库外]」「（库外补充）」「**库外**」
// 「库外补充说明：」这些写法，只认死「【库外】」会漏一大半，所以认三件事：
// 括注里以「库外 / 外部知识 / 模型补充 / AI 补充」开头、尾巴不超过 10 个字，整段削
const TAIL = '[^】\\]）)\\n]{0,10}'
const WORD = '(?:库外|外部知识|模型补充|AI\\s*补充|AI\\s*知识)'
const MARK_BRACKET = `[【\\[（(]\\s*${WORD}${TAIL}[】\\]）)]`
// 括注外面可能还包着粗体，要连着 ** 一起吞掉，否则会剩下半截 ****
const MARK_BOLD_RE = new RegExp(`\\*{1,2}\\s*(?:${MARK_BRACKET}|${WORD}${TAIL}?)\\s*\\*{1,2}`, 'g')
const MARK_RE = new RegExp(MARK_BRACKET, 'g')
// 连括号都省了、整行只有「库外」「库外知识」这种标注
const MARK_LINE_RE = /^[ \t>·*•-]*库外[^\n]{0,10}[：:，,]?[ \t]*$/gm
// 切「哪段是模型自己的知识」用，不带 g
const MARK_TEST_RE = new RegExp(MARK_BRACKET)
const HAS_WORD_RE = new RegExp(WORD)

// 块 id / 笔记 id 只给工具认（read_note 用它指块、save_note 的 blockId 填它），
// 模型偶尔会把 [#b-xxxx] 这类编号抄进回答正文，渲染和落盘前一律削掉
const ID_MARK_RE = /\[#[^\]\n]{1,40}\]/g
// 独立的不带 g 的版本：带 g 的正则 test() 会记状态，连着调用结果会来回跳
const hasIdMark = (s) => /\[#[^\]\n]{1,40}\]/.test(s)

// 削掉编号后顺手把留下的空格和悬空标点收干净：「四项 [#a] [#b]、三组」→「四项、三组」
const tidyIds = (s) =>
  s
    .replace(/[ \t]*\[#[^\]\n]{1,40}\][ \t]*/g, ' ')
    .replace(/[ \t]+([，。、；：！？,.!?;:）)])/g, '$1')
    .replace(/([（(])[ \t]+/g, '$1')
    .replace(/(\S)[ \t]{2,}/g, '$1 ')
    .replace(/[ \t]+$/gm, '')

// 只削标记，不动排版：渲染层也要用，别顺手 trim 掉用户的行首缩进
export const stripOutside = (v) => {
  const s = str(v)
  if (!HAS_WORD_RE.test(s)) return s
  let t = s.replace(MARK_BOLD_RE, '').replace(MARK_RE, '').replace(MARK_LINE_RE, '')
  // 标记剥掉后常留下一个孤零零的冒号 / 顿号 / 开头空格
  t = t.replace(/^[ \t]*[：:，,、][ \t]*/, '').replace(/^[ \t]+/, '')
  return t
}

// 程序认的标记削掉之后，正文里还留着这几个词 → 那是模型在跟读者解释来源，
// 该打回让它删掉：笔记里不该出现「库外」这类字眼
const SOURCE_WORD_RE = /库外|外部知识|模型补充/
export const sourceWord = (b) => {
  const m = JSON.stringify(b || {}).match(SOURCE_WORD_RE)
  return m ? m[0] : ''
}
export const SOURCE_WORD = (w) =>
  `这块里还写着「${w}」—— 正文里不要提来源。把这类括注、标注删掉，内容本身照写；哪些是新补的由工具参数记，读者不用知道。`

// 写进笔记、渲染之前都把标记抹掉，内容整段保留 —— 落盘时不再区分「库内 / 库外」
export const stripMark = (v) => {
  const s = stripOutside(v)
  // 没出现编号就原样返回，免得动到别的正文排版
  return (hasIdMark(s) ? tidyIds(s) : s).trim()
}

// 回答里出现标记时，后面那段是模型自己的知识，要单独标出来；两边都削一遍再返回
export const splitOutside = (text) => {
  const s = str(text)
  const m = s.match(MARK_TEST_RE)
  if (!m) return { inside: stripMark(s), outside: '' }
  return {
    inside: stripMark(s.slice(0, m.index)),
    outside: stripMark(s.slice(m.index + m[0].length)),
  }
}

export const VALID = new Set([
  'paragraph',
  'definition',
  'formula',
  'comparison',
  'qa',
  'pitfall',
  'steps',
  'callout',
  'bulletList',
  'heading',
  'code',
  'todo',
])

let seq = 0
export const bid = () => `b-${Date.now().toString(36)}-${++seq}`

export function normalizeBlocks(list) {
  const out = []
  for (const raw of arr(list)) {
    if (!raw || typeof raw !== 'object') continue
    const type = VALID.has(raw.type) ? raw.type : 'paragraph'
    const section = SECTIONS.some((s) => s.id === raw.section) ? raw.section : 'core'
    const b = { id: bid(), type, section }
    if (type === 'paragraph') b.text = stripMark(raw.text)
    else if (type === 'definition') {
      b.term = stripMark(raw.term)
      b.text = stripMark(raw.text)
      b.detail = stripMark(raw.detail)
    } else if (type === 'formula') {
      b.title = stripMark(raw.title)
      b.latex = str(raw.latex)
      b.text = stripMark(raw.text)
    } else if (type === 'comparison') {
      b.left = stripMark(raw.left)
      b.right = stripMark(raw.right)
      b.rows = arr(raw.rows).map((r) => ({ k: str(r?.k), a: stripMark(r?.a), b: stripMark(r?.b) }))
    } else if (type === 'qa') {
      b.question = stripMark(raw.question)
      b.answer = stripMark(raw.answer)
    } else if (type === 'pitfall') {
      b.text = stripMark(raw.text)
      b.cause = stripMark(raw.cause)
      b.avoid = stripMark(raw.avoid)
    } else if (type === 'steps' || type === 'bulletList') {
      b.text = stripMark(raw.text)
      b.items = arr(raw.items).map(stripMark).filter(Boolean)
      if (!b.items.length) b.items = ['']
    } else if (type === 'callout') {
      b.tone = raw.tone === 'warn' ? 'warn' : 'tip'
      b.text = stripMark(raw.text)
    } else if (type === 'heading') {
      // 段落标题由程序按 section 生成；模型给的 heading 一律当小标题，level 永远写 3，
      // 免得它自己插一个 level 2 把五段骨架顶掉
      b.level = 3
      b.text = stripMark(raw.text)
    } else b.text = stripMark(raw.text)

    const blank =
      type === 'qa'
        ? !b.question && !b.answer
        : type === 'pitfall'
          ? !b.text && !b.cause
          : type === 'definition'
            ? !b.term && !b.text
            : type === 'comparison'
              ? !b.rows.length
              : type === 'heading'
                ? !b.text
                : !(b.items ? b.items.join('') : b.text || b.latex)
    if (!blank) out.push(b)
  }
  return out
}

// 一条答案是从问答来的，不代表它的内容属于「高频问法」。模型没拿到段落规范时
// 容易图省事把整条答案都标成 qa，落库后那篇笔记就只剩一堆问答卡、断言和推导全没归位。
// 判据：全塞进 qa、且真写成问答卡的不到一半 —— 这就是没按语义归位。
export function sectionDumpIssue(blocks) {
  const list = arr(blocks).filter((b) => b.type !== 'heading')
  if (list.length < 2) return ''
  const problems = []
  if (list.every((b) => (b.section || 'core') === 'qa')) {
    const cards = list.filter((b) => b.type === 'qa').length
    if (cards * 2 < list.length)
      problems.push(
        `这 ${list.length} 块全标成了 qa（高频问法），但其中只有 ${cards} 块真是问答卡。段落按内容语义定，跟这次内容从哪来无关：能站住的断言进 core，公式 / 前提 / 推导 / 对比进 detail，只有「面试官会这么问 + 我怎么答」的卡才进 qa。`,
      )
  }
  // 逐块看：问答段 / 坑段是最窄的两个段，塞进别的类型一定是放错了。
  // 以前只拦「全塞 qa」，于是公式塞 core、一段断言塞进坑段，程序一句话都不说
  const wrong = list.filter((b) => {
    const sec = b.section || 'core'
    return (sec === 'qa' && b.type !== 'qa') || (sec === 'pitfall' && b.type !== 'pitfall')
  })
  if (wrong.length) {
    const rows = wrong
      .slice(0, 4)
      .map((b) => `- ${b.type} 块「${str(b.text || b.term || b.question || b.answer || (b.items || [])[0]).slice(0, 16)}」被标成 ${b.section}`)
      .join('\n')
    problems.push(
      `这些块的段落和类型对不上：\n${rows}\n「高频问法」只放 qa 卡，「我踩过的坑」只放 pitfall 卡。断言进 core，推导 / 前提 / 公式 / 对比进 detail；不是这两种卡就别往这两个段塞。`,
    )
  }
  return problems.join('\n')
}


// 去掉内部使用的 section 字段，只留真正的块字段
export const stripSection = (b) => {
  const { section, ...rest } = b
  return rest
}

/* ---------- 工具参数：给模型的 function schema ---------- */

export const SEC_IDS = SECTIONS.map((s) => s.id)
export const secTitle = (id) => (SECTIONS.find((s) => s.id === id) || SECTIONS[0]).title
export const secOk = (v) => (SEC_IDS.includes(str(v)) ? str(v) : '')

// 问答卡只属于「高频问法」、坑卡只属于「我踩过的坑」——这两个段窄到没有第二种解释。
// 新块不填 section 时会默认落进当前那段，于是「核心结论」里冒出一张问答卡。
// 新块直接按类型归位，不给它放错的机会
export const homeSection = (type, section) => {
  const home = type === 'qa' ? 'qa' : type === 'pitfall' ? 'pitfall' : ''
  if (home) return home
  return SECTIONS.some((s) => s.id === section) ? section : SECTIONS[0].id
}

// 只有问题、没有答法的问答卡是半成品：落库后就是一张点开空白的卡
export const qaHalf = (b) => b?.type === 'qa' && !str(b.answer)

// 一条光秃秃的公式：页面上只有一个式子，读者得自己反推它在算什么。
// 跟「问答卡必须有答法」是同一类不变量 —— 块本身是完整的，缺的是那句「这是什么」
export const formulaBare = (b) => b?.type === 'formula' && !str(b.title)

export const FORMULA_BARE =
  '公式缺 title：读者看到一个式子，不知道它在算什么。补一行「这条公式在算什么」（例如「ATE 按处理状态加权」），不是把 text 里的变量解释搬上来。'

// 没名字的列表：三条以上的并列条目堆在页面上，读者不知道这组在讲什么。
// 两条以内一眼能看完，不逼它起名；三条以上就该有个说法了
export const listBare = (b) =>
  b?.type === 'bulletList' && arr(b.items).length >= 3 && !str(b.text)

export const LIST_BARE =
  '列表缺 text：三条以上的条目摆在页面上，读者不知道这组在讲什么，只会看到一坨从中间开始的列表。补一行「这组在讲什么」（例如「同质其实有两种含义」）；这一步补不出来，说明这几条本来就不是一组，该拆成别的块。'


// 与 BLOCK_SPEC 一一对应：这里只列字段名，怎么填靠 system 里那段说明
export const BLOCK_ARG = {
  type: 'object',
  description: '改完的块内容：type 必填，其余字段按块类型规范给',
  properties: {
    type: { type: 'string', enum: [...VALID] },
    level: { type: 'number', description: 'heading 用，固定填 3；段落级标题由程序生成，不用管' },
    text: { type: 'string' },
    term: { type: 'string' },
    title: { type: 'string', description: 'formula 必填：一句话说这条公式在算什么（会渲染成式子下面的小标题）' },
    detail: { type: 'string' },
    latex: { type: 'string' },
    left: { type: 'string' },
    right: { type: 'string' },
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: { k: { type: 'string' }, a: { type: 'string' }, b: { type: 'string' } },
      },
    },
    question: { type: 'string' },
    answer: { type: 'string' },
    cause: { type: 'string' },
    avoid: { type: 'string' },
    items: { type: 'array', items: { type: 'string' } },
    tone: { type: 'string', enum: ['tip', 'warn'] },
  },
  required: ['type'],
}

export const AFTER_ARG = { type: 'string', description: '插到哪一块后面（块 id）；省略就排在该小节末尾' }
export const OUTSIDE_ARG = { type: 'boolean', description: '这块用了笔记之外的知识才填 true' }
// 新加的块必须先回答「新在哪」。模型填不出这句话的时候，通常就是它正打算
// 把上文已经说过的东西换种写法再写一遍 —— 这一格的作用是让它自己先撞上这个问题
export const ADDS_ARG = {
  type: 'string',
  description:
    '这块让读者多知道了什么**新**事？一句话。如果只是把上文某个东西的英文全称 / 别名 / 中文叫法 / 符号读法补出来，那不算新事 —— 别用 add_block，用 patch_block 并进第一次提到它的那一块。',
}

/* ---------- 把块按段落拼成一条完整的 blocks 序列（含 heading），用于新建笔记 ---------- */
export function assembleBlocks(blocks) {
  let i = 0
  const hid = () => `b-h-${Date.now().toString(36)}-${++i}`
  const out = []
  for (const sec of SECTIONS) {
    const items = blocks.filter((b) => (b.section || 'core') === sec.id)
    // 空段落不生成标题：留着只有一行空 heading，读起来像没写完
    if (!items.length) continue
    out.push({ id: hid(), type: 'heading', level: 2, text: sec.title })
    for (let j = 0; j < items.length; j++) {
      const b = items[j]
      // 小标题后面直接接另一个标题（或到头了）就是空的：那种标题只会让页面断成两截
      if (b.type === 'heading') {
        const next = items[j + 1]
        if (!next || next.type === 'heading') continue
      }
      out.push({ id: hid(), ...stripSection(b) })
    }
  }
  return out
}
