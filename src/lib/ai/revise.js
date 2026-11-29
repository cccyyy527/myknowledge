// 整篇改写：先算一份结构诊断，模型只输出操作列表，落库前再按块 id 校验一遍

import { newBlockId, liveNoteById } from '../store.js'
import { searchNotes, blockText } from '../retrieve.js'
import { chatStreamTools, loadAI, thinkOn, trimThread, settleThread } from './client.js'
import {
  SECTIONS,
  str,
  arr,
  normalizeBlocks,
  assembleBlocks,
  stripMark,
  SEC_IDS,
  secTitle,
  secOk,
  homeSection,
  qaHalf,
  BLOCK_ARG,
  AFTER_ARG,
  OUTSIDE_ARG,
} from './schema.js'
import { topicCatalog, topicExists, fallbackTopicId } from './topics.js'
import { systemFor } from './skills/index.js'
import { flatOf, pairScore } from './block-edit.js'

/* ---------- 段落归属 ---------- */

const TYPE_NAME = {
  paragraph: '段落',
  definition: '概念卡',
  formula: '公式',
  comparison: '对比',
  qa: '问答',
  pitfall: '坑',
  steps: '步骤',
  callout: '提示',
  bulletList: '列表',
  code: '代码',
  todo: '占位',
}

const squash = (v) => str(v).replace(/[\s\u3000·:：,，、/|()（）[\]【】<>《》\-—_]+/g, '')

// 标题 → 段 id：先精确、再互相包含（用户把「推导 / 细节」改成「推导」也能认出来）
const sectionByTitle = (text) => {
  const t = squash(text)
  if (!t) return ''
  const hit = SECTIONS.find((s) => squash(s.title) === t)
  if (hit) return hit.id
  const loose = SECTIONS.find((s) => squash(s.title).includes(t) || t.includes(squash(s.title)))
  return loose ? loose.id : ''
}

// 块属于哪一段：以 heading 为界；标题被手动改过就按第几个 heading 落位，别整篇错段
export function sectioned(note) {
  const out = []
  let cur = SECTIONS[0].id
  let nth = 0
  for (const b of note?.blocks || []) {
    if (b.type === 'heading' && (b.level || 2) === 2) {
      cur = sectionByTitle(b.text) || SECTIONS[Math.min(nth, SECTIONS.length - 1)].id
      nth++
      continue
    }
    out.push({ section: cur, block: b })
  }
  return out
}

const sectionsOf = (note) => new Map(sectioned(note).map((r) => [r.block.id, r.section]))

const blockKey = (b) =>
  squash(b.text || b.term || b.question || b.answer || b.latex || (b.items || [])[0] || '')

/* ---------- 结构诊断：模型自己看不出笔记哪里歪了，程序先算给它 ---------- */

export function diagnose(note) {
  const rows = sectioned(note)
  const total = rows.length
  const sections = SECTIONS.map((s) => {
    const items = rows.filter((r) => r.section === s.id).map((r) => r.block)
    const types = {}
    for (const b of items) types[b.type] = (types[b.type] || 0) + 1
    return { id: s.id, title: s.title, count: items.length, types }
  })

  const flags = []
  const empty = sections.filter((s) => !s.count).map((s) => s.title)
  if (empty.length) flags.push(`空段：${empty.join('、')} —— 一个字都没有`)

  const qa = sections.find((s) => s.id === 'qa')
  if (qa && !qa.count) flags.push('一个问答卡都没有 —— 这篇还不能直接拿来练面试')
  const pf = sections.find((s) => s.id === 'pitfall')
  if (pf && !pf.count) flags.push('没有坑卡 —— 没写自己真踩过什么')

  const contiguous = (types) => {
    const hits = []
    let run = 1
    for (let i = 1; i <= types.length; i++) {
      if (i < types.length && types[i] === types[i - 1]) {
        run++
        continue
      }
      if (run >= 3) hits.push({ type: types[i - 1], n: run })
      run = 1
    }
    return hits
  }
  for (const s of sections) {
    const items = rows.filter((r) => r.section === s.id).map((r) => r.block.type)
    for (const h of contiguous(items))
      flags.push(`${s.title} 里连着 ${h.n} 个${TYPE_NAME[h.type] || h.type} —— 多半该合并成一张卡，或者拆进别的段`)
  }

  const seen = new Map()
  const dupes = []
  for (const r of rows) {
    const k = blockKey(r.block).slice(0, 24)
    if (!k) continue
    if (seen.has(k)) dupes.push({ a: seen.get(k).id, b: r.block.id, why: k.slice(0, 16) })
    else seen.set(k, r.block)
  }
  if (dupes.length) flags.push(`${dupes.length} 组块开头一模一样 —— 可能是重复块`)

  // 术语表：一张「缩写 → 全名」的表，表里的概念别处已经讲过 —— 那是重复，该并进第一次提到它的那一块
  for (const r of rows) {
    const terms = glossaryOf(r.block)
    if (terms.length < 2) continue
    const els = []
    for (const o of rows) {
      if (o.block.id === r.block.id) continue
      const t = looseOf(o.block)
      for (const x of terms) if (!els.includes(x) && hasTerm(t, x)) els.push(x)
    }
    if (els.length >= 2)
      flags.push(
        `「${secTitle(r.section)}」那是个术语表（${els.slice(0, 4).join(' / ')}），这些概念别处已经讲过 —— 全称该并进第一次提到它的那一块，不必单开一张表`,
      )
  }

  const long = rows.filter((r) => {
    const t = str(r.block.text || r.block.answer)
    return t.length > 320 && !t.includes('\n')
  })
  if (long.length) flags.push(`${long.length} 块超过 320 字还是一次写到尾 —— 该拆成几块`)

  for (const s of sections) {
    if (!s.count) continue
    if (s.id === 'qa' && s.types.qa !== s.count)
      flags.push(`「高频问法」里有 ${s.count - (s.types.qa || 0)} 块不是问答卡 —— 大概放错段了`)
    if (s.id === 'pitfall' && s.types.pitfall !== s.count)
      flags.push(`「我踩过的坑」里有 ${s.count - (s.types.pitfall || 0)} 块不是坑卡 —— 大概放错段了`)
  }

  const text = [
    `全篇 ${total} 块。分段：`,
    ...sections.map(
      (s) =>
        `- ${s.title}（${s.id}）：${s.count} 块` +
        (s.count
          ? '，' + Object.entries(s.types).map(([t, n]) => `${TYPE_NAME[t] || t}×${n}`).join(' ')
          : ''),
    ),
    flags.length ? `\n结构问题：\n${flags.map((f) => '- ' + f).join('\n')}` : '\n结构上没看出明显问题。',
  ].join('\n')

  return { total, sections, flags, dupes, text }
}

/* ---------- 让模型出改动 ---------- */

// 改一篇时不该闭着眼：把库里相邻的几篇摘要塞进 prompt，模型才知道哪句该指过去、哪句跟别人说法打架
export function relatedNotes(note, { limit = 5 } = {}) {
  if (!note) return []
  const heads = (note.blocks || [])
    .filter((b) => b.type === 'heading' && b.level === 2)
    .map((b) => str(b.text))
  const probe = [note.title, ...(note.tags || []), ...heads].filter(Boolean).join(' ')
  const extra = (note.blocks || [])
    .filter((b) => b.type !== 'heading')
    .slice(0, 8)
    .map((b) => blockText(b))
    .join(' ')
  if (!probe.trim()) return []
  return searchNotes(probe, { limit: limit + 4, extra })
    .filter((x) => x.id !== note.id)
    .slice(0, limit)
    .map((x) => {
      const full = liveNoteById(x.id)
      const bits = (full?.blocks || [])
        .filter((b) => b.type !== 'heading')
        .map((b) => blockText(b).replace(/\s+/g, ' ').trim())
        .filter(Boolean)
      const text = bits
        .slice(0, 4)
        .map((t) => (t.length > 110 ? `${t.slice(0, 110)}…` : t))
        .join(' / ')
      return { id: x.id, title: x.title, path: x.path, text }
    })
}

// 多轮：把前几轮的指令带给模型，免得它把已经改好的地方又改回去
const roundsText = (history) => {
  const list = arr(history)
    .map((x) => str(x).trim())
    .filter(Boolean)
    .slice(-4)
  if (!list.length) return ''
  return `\n前几轮已经改过这些（下面的块就是改完的样子，别重复做，也别撤销）：\n${list.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n`
}

// 这一轮才生效的额外规矩，不写进 md：md 是每次都要守的，这三条看用户开了什么开关
const REVISE_EXTRA = {
  split: `还能调 split_note：这篇装了两件不相关的事，把次要那几块挪去单独一篇（原篇不再留它们）。
- split_note 要克制：只有「这篇真正在讲两件事、拆开后各自更完整」才用。为了看起来整齐而拆细，只会让库更碎。`,
  outside: `- 用户允许你用笔记之外的知识补内容。笔记里没写清楚、或者明显缺的那一块，可以直接写进去，但要写成能站住的结论：写清成立条件、适用范围，别只丢一句结论。
- 这类库外内容调工具时带 outside:true，用户能在面板上逐条看到哪些是新知识、再决定要不要。只在 add_block / rewrite_block 上标。
- 库外内容也要守上面的规矩：不要编具体数字、论文名、公司案例；拿不准的就用 todo 块占位，别硬写。`,
  thinking: `- 每一步只想这一个动作，别在思考里把整篇稿子预演一遍 —— 后面的步骤等看到前一步的结果再想。`,
}

const reviseSystem = (allowSplit, outside, thinking) =>
  systemFor('revise', {
    append: [
      allowSplit && `- ${REVISE_EXTRA.split}`,
      outside && REVISE_EXTRA.outside,
      thinking && REVISE_EXTRA.thinking,
    ]
      .filter(Boolean)
      .join('\n'),
  })

/* ---------- 工具：一次只让模型动一块 ---------- */

// 轮数给足：一篇笔记动十来处很正常；给不够它就会半途收工
const MAX_REVISE_ROUNDS = 24

function reviseTools(allowSplit) {
  const list = [
    {
      type: 'function',
      function: {
        name: 'move_block',
        description: '把一块挪到别的小节，或调同小节内的先后顺序。只换位置，不改文字。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '块 id，原样引用给出来的那个' },
            section: { type: 'string', enum: SEC_IDS },
            after: AFTER_ARG,
          },
          required: ['id', 'section'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'rewrite_block',
        description:
          '把一块整个换掉：换块类型、换组织方式、把两三块并成一块。要给**完整的**改后内容。只动一句话、补个全称、改个措辞用 patch_block，别重吐整块。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            section: { type: 'string', enum: SEC_IDS, description: '顺手换段才填，不填就留在原段' },
            block: BLOCK_ARG,
            outside: OUTSIDE_ARG,
          },
          required: ['id', 'block'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'patch_block',
        description:
          '只改这一块里的某一小段：补一个括号里的全称、改个措辞、加半句限定、删半句。old 必须原样复制这块里连续的一截（工具回给你的 `[正文]` / `[第 2 条]` / `[第 1 行·左]` 就是可抄的原文），new 是换成什么，整段删掉就留空串。补全称 / 修措辞 / 加前提一律用它 —— 不要为了一句话重吐整块（重吐容易静默漏抄别的条目），也不要为此单开新块。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '块 id，原样引用给出来的那个' },
            old: { type: 'string', description: '要替换掉的原文，原样抄；带够上下文保证这块里只出现一次' },
            new: { type: 'string', description: '换成什么；想把这段删掉就留空串' },
          },
          required: ['id', 'old', 'new'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'add_block',
        description:
          '新增一块：补空掉的小节、放拆分出来的后半段、补库外知识。术语全称 / 别名 / 读法这类补充不算新增 —— 并进第一次提到它的那一块（用 patch_block 在括号里补一句），不要单开术语表。',
        parameters: {
          type: 'object',
          properties: {
            section: { type: 'string', enum: SEC_IDS },
            block: BLOCK_ARG,
            after: AFTER_ARG,
            outside: OUTSIDE_ARG,
          },
          required: ['section', 'block'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'drop_block',
        description:
          '删掉一块：重复的、没用的、已经合并进别块的。合并去重（内容并进新块、老块作废）一定要带 merged:true —— 那种删除默认跟着勾上；真删内容的默认不勾，要人手动点。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            merged: {
              type: 'boolean',
              description: '删它是因为内容已经并进另一块（去重），不是因为没信息',
            },
            why: { type: 'string', description: '一句话：并进了哪一块，或者为什么没用' },
          },
          required: ['id'],
        },
      },
    },
  ]
  if (allowSplit)
    list.push({
      type: 'function',
      function: {
        name: 'split_note',
        description: '这篇在讲两件事，把次要的那几块挪去单独一篇。',
        parameters: {
          type: 'object',
          properties: {
            ids: { type: 'array', items: { type: 'string' } },
            title: { type: 'string', description: '新篇标题' },
            topicId: { type: 'string', description: '从给出的分类树里原样复制' },
            why: { type: 'string', description: '为什么拆出去' },
          },
          required: ['ids', 'title'],
        },
      },
    })
  list.push({
    type: 'function',
    function: {
      name: 'finish_revision',
      description: '改完了就调这个交差，之后别再输出正文。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '只有用户明确要求改标题才填' },
          advice: { type: 'string', description: '一句话：跨笔记值得用户注意的事，没有就省略' },
        },
      },
    },
  })
  return list
}

// 现有笔记 → 一份「计划」：模型每调一次工具就在这份计划上改一笔，最后一口气转成 ops
const planOf = (note) =>
  sectioned(note).map((r) => {
    const { section: _s, ...rest } = r.block
    return { id: r.block.id, section: r.section, block: rest, op: 'keep', old: null, outside: false }
  })

// 插到 after 后面；after 不在目标小节里（或那块已经不存在）就排在该小节末尾
const insertPlanned = (plan, entry, after) => {
  const target = after ? plan.find((x) => x.id === after) : null
  let at = target && target.section === entry.section ? plan.indexOf(target) : -1
  if (at < 0) {
    for (let i = 0; i < plan.length; i++) if (plan[i].section === entry.section) at = i
  }
  if (at < 0) plan.push(entry)
  else plan.splice(at + 1, 0, entry)
}

// 工具给的块内容过一遍 normalizeBlocks：未知类型 / 空内容会被洗干净或直接丢掉
const cleanBlock = (raw, section, isNew = false) => {
  const sec = isNew ? homeSection(str(raw?.type), section) : section
  const [b] = normalizeBlocks([{ ...(raw || {}), section: sec }])
  if (!b) return null
  const { id: _id, section: sec2, ...rest } = b
  return { section: sec2, block: rest }
}

const QA_HALF = '问答卡只有问题、没有答法，用户点开是一张空卡。补上 answer（面试里该怎么答、踩过什么）再调一次；只想占个位就改用 todo 块。'

/* ---------- 块内可定位的文本：patch_block 靠它做「原文匹配 → 写回某个字段」 ---------- */

// 顺序按一块读下来的样子排：概念卡先术语、问答先问题、公式先 latex
const LINE_FIELDS = [
  ['term', '术语'],
  ['question', '问题'],
  ['latex', '公式'],
  ['text', '正文'],
  ['answer', '答法'],
  ['detail', '细节'],
  ['cause', '原因'],
  ['avoid', '避免'],
]

// 一块 → 若干「能单独改写的一段」，每段带一条写回路径（text / items[2] / rows[1].a）
export const blockLines = (b) => {
  const out = []
  for (const [k, label] of LINE_FIELDS)
    if (str(b?.[k])) out.push({ path: [k], label, text: str(b[k]) })
  arr(b?.items).forEach((x, i) => {
    if (str(x)) out.push({ path: ['items', i], label: `第 ${i + 1} 条`, text: str(x) })
  })
  arr(b?.rows).forEach((r, i) => {
    for (const [k, side] of [
      ['k', '左'],
      ['a', '中'],
      ['b', '右'],
    ])
      if (str(r?.[k])) out.push({ path: ['rows', i, k], label: `第 ${i + 1} 行·${side}`, text: str(r[k]) })
  })
  return out
}

// 这就是「带行号的文件内容」的对应物：模型照着它原样抄 old
export const blockDump = (b) => {
  const ls = blockLines(b)
  if (!ls.length) return '（这块是空的）'
  return [`type: ${str(b?.type) || '?'}`, ...ls.map((l) => `[${l.label}] ${l.text}`)].join('\n')
}

// 精确匹配优先。抄错空白是模型最常见的失败：多打一个空格、少打一个换行都会对不上，
// 所以退一步做「抹掉空白再比」—— 两个方向一次容掉。只在恰好一处命中时才认，
// 对不上就报错回原文，绝不猜着改
const findSpan = (text, old) => {
  const at = text.indexOf(old)
  if (at >= 0) return { at, len: old.length, loose: false }
  const key = old.replace(/\s+/g, '')
  if (key.length < 4) return null
  let flat = ''
  const at2 = []
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue
    flat += text[i]
    at2.push(i)
  }
  const hits = []
  for (let i = flat.indexOf(key); i >= 0; i = flat.indexOf(key, i + 1)) hits.push(i)
  if (hits.length > 1) return { ambiguous: true }
  if (!hits.length) return null
  const start = at2[hits[0]]
  const end = at2[hits[0] + key.length - 1] + 1
  return { at: start, len: end - start, loose: true }
}

// 工具改完只回一句「已改写 e1」，模型就看不到它现在接不接得上下文 ——
// 规则里那句「每步之间看一眼新状态」得真给它看：目标块给全文（old 要照着抄），
// 前后各带一块的摘要（判断接不接得上）
const nearby = (plan, id, span = 1) => {
  const i = plan.findIndex((x) => x.id === id)
  if (i < 0) return ''
  return plan
    .slice(Math.max(0, i - span), i + span + 1)
    .map((x) => {
      if (x.id === id) return `▶ ${x.id}[${secTitle(x.section)}]\n${blockDump(x.block)}`
      const t = blockText(x.block)
        .replace(/\*\*|__/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60)
      return `· ${x.id}[${secTitle(x.section)}] ${t}`
    })
    .join('\n')
}

const reply = (content, summary = '') => ({ content, summary })

// 术语表是最常见的「该改却新开一块 / 该并在原文里却重列一遍」：
// 缩写这篇里明明出现过，全称在那一块的括号里补一句就行
const glossaryReject = (plan, block, exceptId = '') => {
  const gl = glossaryTargets(plan, block, exceptId)
  const seenTerms = [...new Set(gl.hits.flatMap((h) => h.terms))]
  if (seenTerms.length < 2) return null
  const names = gl.hits.map((h) => h.id).join('、')
  const first = gl.hits[0]
  const shown = gl.terms.slice(0, 4).join(' / ') + (gl.terms.length > 4 ? ' 等' : '')
  return reply(
    `这块是一张术语表（${shown}），它讲的是这篇里已经有的东西：${seenTerms.slice(0, 4).join('、')} 分别在 ${names} 里出现过。` +
      `全称不该单开一张表 —— 用 patch_block 在 ${first.id} 里补：old 照抄「${first.terms[0]}」附近那半句，new 在它后面加上「（英文全名，中文叫法）」；其余几条同样并在第一次提到它的那一块。` +
      `这一下没写进去。`,
    '⚠ 术语表该并进原文',
  )
}

function runReviseTool(ctx, name, raw) {
  const args = raw && typeof raw === 'object' ? raw : {}
  const plan = ctx.plan
  const id = str(args.id).trim()
  const at = plan.findIndex((e) => e.id === id)
  const ids = () => plan.map((e) => e.id).join('、') || '（这一篇没有块）'
  const noSuch = () => reply(`没有 id 为「${id}」的块，这一下没生效。现有块 id：${ids()}`, '⚠ 找不到块')

  if (name === 'finish_revision') {
    // 合并只做了一半：内容并进了新块，被并的那块还留着 —— 交差之后预览里就是两遍。
    // 规则手册里写了「合并 = 1 块改写 + N−1 次 drop_block」，但没人核对，这里核对。
    const wrote = ctx.wrote || new Set()
    const ds = planDupes(plan, wrote).filter((d) => wrote.has(d.a.id) || wrote.has(d.b.id))
    if (ds.length && (ctx.dupBounced || 0) < 2) {
      ctx.dupBounced = (ctx.dupBounced || 0) + 1
      return reply(halfMergeText(ds), '⚠ 合并没做完')
    }
    if (ds.length) {
      const tail = `这一篇还有 ${ds.map((d) => `${d.b.id}/${d.a.id}`).join('、')} 在讲同一批条目，没并完。`
      ctx.advice = [str(args.advice).trim(), tail].filter(Boolean).join(' ')
    } else ctx.advice = str(args.advice).trim()
    ctx.title = stripMark(args.title)
    ctx.done = true
    return reply('收到，这一轮结束。', '✅ 交差')
  }

  if (name === 'move_block') {
    if (at < 0) return noSuch()
    const section = secOk(args.section)
    if (!section) return reply(`section 只能是 ${SEC_IDS.join(' / ')}，这一下没生效。`, '⚠ 小节名不对')
    const [e] = plan.splice(at, 1)
    if (e.op === 'keep') {
      e.op = 'move'
      e.oldSection = e.section
    }
    e.section = section
    insertPlanned(plan, e, str(args.after).trim())
    return reply(
      `已把 ${e.id} 挪到「${secTitle(section)}」。现在这一带：\n${nearby(plan, e.id)}`,
      `↔ 挪一块 → ${secTitle(section)}`,
    )
  }

  if (name === 'rewrite_block') {
    if (at < 0) return noSuch()
    const e = plan[at]
    const got = cleanBlock(args.block, secOk(args.section) || e.section)
    if (!got)
      return reply('这块内容是空的、或者块类型不认识，没写进去。按块类型规范给全字段再调一次。', '⚠ 块不完整')
    if (qaHalf(got.block)) return reply(QA_HALF, '⚠ 问答卡没答法')
    // 原块本来就是术语表 → 那是在整理它自己，不拦；
    // 原块是正文 → 把它改写成术语表会丢内容，连它自己那句一起算，提示并回原文
    if (glossaryOf(e.old || e.block).length < 2) {
      const glBad = glossaryReject(plan, got.block, e.id)
      if (glBad) return glBad
    }
    // 新建的块本来就还没进笔记，改写它不用记 old
    if (e.op !== 'add') {
      if (!e.old || e.op === 'keep') e.old = { ...e.block }
      e.op = 'replace'
    }
    e.block = got.block
    e.section = got.section
    if (args.outside === true) e.outside = true
    ctx.wrote?.add(e.id)
    return reply(
      `已改写 ${e.id}。${dupWarn(plan, ctx.wrote, e.id)}现在这一带：\n${nearby(plan, e.id)}`,
      `✏ 改写一块（${TYPE_NAME[got.block.type] || got.block.type}）`,
    )
  }

  if (name === 'patch_block') {
    if (at < 0) return noSuch()
    const e = plan[at]
    const old = str(args.old)
    const nw = str(args.new)
    if (!old)
      return reply(
        `没给 old —— 要说清替换掉哪一小段。${e.id} 现在长这样，照抄里面的一截再调：\n${blockDump(e.block)}`,
        '⚠ 缺 old',
      )

    // 只在字段内部找：跨字段的「匹配」写不回去，也不该写回去
    const lines = blockLines(e.block)
    const counted = lines.map((l) => ({ ...l, n: l.text.split(old).length - 1 }))
    const total = counted.reduce((s, l) => s + l.n, 0)
    if (total > 1) {
      const where = counted
        .filter((l) => l.n)
        .map((l) => `${l.label}×${l.n}`)
        .join('、')
      return reply(
        `「${old}」在这块里出现了 ${total} 次（${where}），改哪处不明确。前后多带一段让它只出现一次：\n${blockDump(e.block)}`,
        '⚠ 匹配不唯一',
      )
    }
    let hit = total === 1 ? counted.find((l) => l.n) : null
    let span = hit ? { at: hit.text.indexOf(old), len: old.length, loose: false } : null
    // 一处都没精确命中：再按空白宽松找一遍，整个块里也只许一处
    for (const l of hit ? [] : lines) {
      const s = findSpan(l.text, old)
      if (!s) continue
      if (s.ambiguous || hit) {
        const where = hit ? `${hit.label}、${l.label}` : `${l.label}里有两处`
        return reply(
          `「${old}」对得上不止一处（${where}），改哪处不明确。前后多带一段再调：\n${blockDump(e.block)}`,
          '⚠ 匹配不唯一',
        )
      }
      hit = l
      span = s
    }
    if (!hit || !span)
      return reply(
        `「${old}」在 ${e.id} 里找不到 —— 一个字都不能差（全角半角、空格、标点都要对上），也别跨字段抄。它现在长这样：\n${blockDump(e.block)}`,
        '⚠ 对不上原文',
      )

    const next = JSON.parse(JSON.stringify(e.block))
    let o = next
    for (let i = 0; i < hit.path.length - 1; i++) o = o[hit.path[i]]
    const key = hit.path[hit.path.length - 1]
    o[key] = hit.text.slice(0, span.at) + nw + hit.text.slice(span.at + span.len)

    // 局部手术也要复检：可能把一块改空、或把问答卡的答法掏掉
    const ok = cleanBlock(next, e.section)
    if (!ok)
      return reply(
        `改完这块就不成块了（关键字段被改空），已回滚，${e.id} 还是原样：\n${blockDump(e.block)}`,
        '⚠ 改完变空，已回滚',
      )
    if (qaHalf(ok.block)) return reply(`${QA_HALF}这一下会把答法掏空，已回滚。`, '⚠ 问答卡会被改空')

    // 改一小段也能把一块改成「术语表」：原块本来不是表才查，查到了就退回
    if (glossaryOf(e.old || e.block).length < 2) {
      const glBad = glossaryReject(plan, ok.block, e.id)
      if (glBad) return glBad
    }

    // 落库走的还是 replace 那条老路：patch 只是更细的输入方式，ops 结构一点没变
    if (e.op !== 'add') {
      if (!e.old || e.op === 'keep') e.old = { ...e.block }
      e.op = 'replace'
    }
    e.block = ok.block
    ctx.wrote?.add(e.id)
    return reply(
      `已改 ${e.id} 的「${hit.label}」${span.loose ? '（原文空白对不上，按宽松匹配折中认了）' : ''}。${dupWarn(plan, ctx.wrote, e.id)}这块现在长这样：\n${blockDump(e.block)}`,
      `✎ 补一句（${e.id}）`,
    )
  }

  if (name === 'add_block') {
    const section = secOk(args.section)
    if (!section) return reply(`section 只能是 ${SEC_IDS.join(' / ')}，这一下没生效。`, '⚠ 小节名不对')
    const got = cleanBlock(args.block, section, true)
    if (!got)
      return reply('这块内容是空的、或者块类型不认识，没加进去。按块类型规范给全字段再调一次。', '⚠ 块不完整')
    if (qaHalf(got.block)) return reply(QA_HALF, '⚠ 问答卡没答法')
    const glBad = glossaryReject(plan, got.block, '')
    if (glBad) return glBad
    const e = {
      id: `pending-${++ctx.seq}`,
      section: got.section,
      block: got.block,
      op: 'add',
      old: null,
      outside: args.outside === true,
    }
    insertPlanned(plan, e, str(args.after).trim())
    ctx.wrote?.add(e.id)
    return reply(
      `已在「${secTitle(e.section)}」加了 1 块，临时 id 是 ${e.id}（后面还要动它就用这个 id）。${dupWarn(plan, ctx.wrote, e.id)}现在这一带：\n${nearby(plan, e.id)}`,
      `➕ 新增一块 → ${secTitle(e.section)}`,
    )
  }

  if (name === 'drop_block') {
    if (at < 0) return noSuch()
    const [e] = plan.splice(at, 1)
    // 这轮刚加的块还没真进笔记，撤掉就等于没加
    if (e.op === 'add') return reply('那块是这轮刚加的，已撤掉。', '🗑 撤销刚加的块')
    const merged = args.merged === true || str(args.merged) === 'true'
    ctx.drops.push({
      op: 'drop',
      id: e.id,
      section: e.section || '',
      block: e.old || e.block,
      merged,
      why: str(args.why),
    })
    // 删完它两侧的块这会儿贴在一起了，得让模型看见接不接得上
    const cut = plan[Math.max(0, at - 1)] || plan[at] || null
    const around = cut ? `\n现在这一带：\n${nearby(plan, cut.id)}` : ''
    return merged
      ? reply(`已把 ${e.id} 标成「并进别的块」—— 这块默认跟着勾上。${around}`, '🔗 合并去重')
      : reply(`已删掉 ${e.id}。${around}`, '🗑 删一块')
  }

  if (name === 'split_note') {
    const title = stripMark(args.title)
    if (!title) return reply('没给新篇标题，这一下没拆。', '⚠ 缺新篇标题')
    const picked = []
    for (const one of arr(args.ids).map((x) => str(x).trim())) {
      const i = plan.findIndex((x) => x.id === one)
      if (i < 0) continue
      const [e] = plan.splice(i, 1)
      if (e.op === 'add') continue
      picked.push({ id: e.id, block: e.old || e.block })
    }
    if (!picked.length) return reply(`这些 id 都没找到，没拆成。现有块 id：${ids()}`, '⚠ 没拆成')
    // 编不出来的分类就跟着原篇走：拆出去的子篇默认和母篇同一类
    const topicId = topicExists(str(args.topicId))
      ? str(args.topicId)
      : topicExists(ctx.note.topicId)
        ? ctx.note.topicId
        : fallbackTopicId()
    // 拆到同一篇的多组 split 归成一条，别在面板上出现两张一模一样的卡
    let op = ctx.splits.find((s) => s.to.title === title)
    if (!op) {
      op = { op: 'split', to: { title, topicId, why: str(args.why) }, blocks: [], ids: [] }
      ctx.splits.push(op)
    }
    for (const p of picked) {
      op.blocks.push({ ...p.block, id: p.id })
      op.ids.push(p.id)
    }
    return reply(`已把 ${picked.length} 块挪去《${title}》。`, `✂ 拆出 ${picked.length} 块 → 《${title}》`)
  }

  return reply(`没有叫 ${name} 的工具。`, '⚠ 工具不存在')
}

// 合并去重的那一半：内容并进新块、老块作废。模型该在 drop_block 上打 merged，
// 它忘了的话这里按字面兜一层 —— 老块的字面基本都落在新块里，说明它是「并进去」而不是「删内容」。
// 只在同一个小节内比：跨小节撞词多半是巧合，误勾会把真删的内容悄悄抹掉
const unitsOf = (b) => {
  const out = []
  for (const it of arr(b.items)) out.push(String(it))
  for (const r of arr(b.rows)) out.push(`${r.k || ''}${r.a || ''}${r.b || ''}`)
  for (const k of ['text', 'term', 'question', 'answer', 'latex', 'detail', 'cause', 'avoid'])
    if (b[k]) out.push(String(b[k]))
  return out.map((x) => stripMark(x).trim()).filter((x) => x.length >= 8)
}

/* ---------- 合并做没做完：两块还在讲同一批条目 ---------- */

// 这一条在对方里说过没有。两种口径：对方的整块字面已经包含了它（≥.75，管「几条并成一段」），
// 或者对方有个几乎一样的条目（≥.6，管「逐条重列」）
const seenIn = (f, list, whole) =>
  !!f && (pairScore(f, whole) >= 0.75 || list.some((x) => x && pairScore(f, x) >= 0.6))

// 两块重合多少条、各自独有的是哪几条。
// 判据是「较短那块的条目有多少在对方里已经说过」。单向覆盖率会漏掉
// 「原文 4 条 / 术语表 7 条 / 重合 3 条」这种并了一半的局面：3/4 过线、3/7 不过线，
// 于是方向跟着比率走偏，给出的建议正好是反的（让模型去改已经不重复的那一块）。
const pairOverlap = (x, y) => {
  const ux = unitsOf(x)
  const uy = unitsOf(y)
  if (!ux.length || !uy.length) return null
  const fx = ux.map((t) => flatOf({ text: t }))
  const fy = uy.map((t) => flatOf({ text: t }))
  const wx = flatOf(x)
  const wy = flatOf(y)
  const onlyX = []
  const hitX = []
  ux.forEach((t, i) => (seenIn(fx[i], fy, wy) ? hitX : onlyX).push(t))
  const onlyY = []
  const hitY = []
  uy.forEach((t, i) => (seenIn(fy[i], fx, wx) ? hitY : onlyY).push(t))
  const shared = Math.min(hitX.length, hitY.length)
  const small = Math.min(ux.length, uy.length)
  // 只有一条重合时只认「整块被另一块盖住」（几条并成一段），而且得够长，
  // 免得一个短句恰好出现在别的块里就判成重复。
  // 门槛原本是 20，实测把一个 16～19 字的整块（单条列表并进坑卡）全都漏掉：
  // 条目本身已经过了 unitsOf 的 8 字下限，再叠一道 20 字只会漏判，压到 12
  if (shared === 1) {
    const one = small === 1 ? (ux.length === 1 ? ux[0] : uy[0]) : ''
    if (!one || one.length < 12) return null
  } else if (shared < 2 || shared / small < 0.6) return null
  return { onlyX, onlyY, hitX, hitY, shared, totalX: ux.length, totalY: uy.length }
}

// 全篇找「两块在讲同一批条目」。留哪一块：这轮**最后写**的那块优先（内容刚并进去了），
// 都不是就留独有内容多的那块；另一块是「该被并掉 / 该削掉重复」的一侧
const planDupes = (plan, wrote = new Set()) => {
  const live = arr(plan).filter((e) => e.block && e.block.type !== 'heading')
  const last = [...wrote].pop()
  const out = []
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const o = pairOverlap(live[i].block, live[j].block)
      if (!o) continue
      let keepFirst = o.onlyX.length > o.onlyY.length
      if (last === live[i].id) keepFirst = true
      else if (last === live[j].id) keepFirst = false
      out.push({
        a: keepFirst ? live[i] : live[j],
        b: keepFirst ? live[j] : live[i],
        shared: o.shared,
        keepOnly: keepFirst ? o.onlyX : o.onlyY,
        dropOnly: keepFirst ? o.onlyY : o.onlyX,
        dropDup: keepFirst ? o.hitY : o.hitX,
        dropTotal: keepFirst ? o.totalY : o.totalX,
      })
    }
  }
  return out
}

// 一条条目在提示里怎么简称：带 **术语** 的取加粗里那几个字，英文缩写取开头那串，
// 其余取第一个分隔符之前。逐字截断会把 `estimand 目标量 → estimator 估计量` 切成半句
const clipLine = (s, n = 12) => {
  const t = str(s).replace(/\s+/g, ' ').trim()
  const bold = t.match(/^(?:\*\*|__)([^*_]{1,20})(?:\*\*|__)/)
  if (bold) return bold[1]
  const ascii = t.match(/^([A-Za-z][A-Za-z0-9_]{1,20})(?=[\s（(：:,，])/)
  if (ascii) return ascii[1]
  const head = t.match(/^([^：:，。；、→]{1,12})[：:，。；、→]/)
  if (head) return head[1].trim()
  const plain = t.replace(/\*\*|__/g, '')
  return plain.length > n ? plain.slice(0, n) + '…' : plain
}

const namesOf = (list, n = 4) => list.slice(0, n).map((x) => clipLine(x)).join('、')

// 写完一块就提示一次：它和另一块在讲同一批条目，两份留着预览里就是两遍
const dupWarn = (plan, wrote, id) => {
  const d = planDupes(plan, wrote || new Set()).find((x) => x.a.id === id || x.b.id === id)
  if (!d) return ''
  // 模型刚写的就是那块冗余的：让它把补充写进保留的那一块
  if (d.b.id === id)
    return `⚠ 这块有 ${d.shared} 条 ${d.a.id} 里已经有了（${namesOf(d.dropDup)}）—— 该把补充写进 ${d.a.id}，别在这边重列一遍。\n`
  const other = d.b.id
  if (!d.dropOnly.length)
    return `⚠ ${other} 已经被这块整个盖住了（${d.shared} 条重合，它没有独有的内容）—— drop_block ${other} merged:true，不然预览里是两遍。\n`
  return `⚠ ${other} 有 ${d.shared} 条跟这块讲的是同一批（${namesOf(d.dropDup)}）。它还剩「${namesOf(d.dropOnly)}」是独有的 —— 把那几条并进这块再 drop_block ${other} merged:true；或者 rewrite_block ${other} 只留这几条。两份都留着，预览里就是两遍。\n`
}

const halfMergeText = (ds) =>
  `先别交差：合并只做了一半，预览里会是两遍。\n` +
  ds.map(
    (d) =>
      `- ${d.b.id} 和 ${d.a.id}：${d.shared} 条在讲同一批（${namesOf(d.dropDup)}）` +
      (d.dropOnly.length ? `，${d.b.id} 还独有「${namesOf(d.dropOnly)}」` : `，${d.b.id} 已经没有独有的内容`),
  ).join('\n') +
  `\n合并 = 1 块改写/新增 + N−1 次 drop_block（merged:true）：把独有那几条并进 ${ds[0].a.id}，` +
  `再 drop_block ${ds[0].b.id} merged:true；或者 rewrite_block ${ds[0].b.id} 只留它独有的那几条，两块不再重列。这一下没交差。`

/* ---------- 术语表：该并进原文那一块，不该单开一块 ---------- */

// 一条只是「术语 → 英文全名」的条目：`**ATE**：average treatment effect，平均处理效应。`
// 等式条目（`ATE = E[Y(1)−Y(0)]`）不算 —— 那是断言，右面是大写公式不是小写英文名
const TERM_LINE =
  /^(?:\*\*|__)?(?:([A-Z][A-Z0-9]{1,6})|([\u4e00-\u9fa5]{2,6}))(?:\*\*|__)?\s*[：:=]\s*(?:\*\*|__)?[a-zA-Z][a-z]/

// 只去掉「列表符号 + 空格」：`**ATE**：…` 开头那个 `*` 是加粗不是列表符号，
// 一起吃掉会让 TERM_LINE 的 `(?:\*\*|__)?` 前缀永远对不上
const linesOf = (b) => {
  const out = []
  // 条目和长文本字段都允许用 \n 分行，整段当一行就等于只认第一行
  for (const x of arr(b?.items)) out.push(...str(x).split('\n'))
  // 对比卡就是一张表：k 是术语、a 是全称，中间得有分隔符，
  // 不然拼成「ATEaverage treatment effect」永远对不上 TERM_LINE
  for (const r of arr(b?.rows)) out.push(`${str(r.k)}：${str(r.a)}${str(r.b)}`)
  for (const k of ['text', 'term', 'answer', 'detail'])
    if (b?.[k]) out.push(...str(b[k]).split('\n'))
  return out
    .map((x) => x.replace(/^[-*•·]\s+/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

// 整块是不是一张「术语 → 名字」的表：至少 2 条命中，且过半数条目都只是这种条目
export function glossaryOf(block) {
  const lines = linesOf(block)
  const terms = []
  for (const l of lines) {
    if (l.length > 80) continue
    const m = l.match(TERM_LINE)
    if (m) terms.push(m[1] || m[2])
  }
  if (terms.length < 2 || terms.length * 2 < lines.length) return []
  return terms
}

// 「这段文字里提过没提过这个东西」要找边界，`flatOf` 却把标点空白全抹了 ——
// `用 the ATE 估计` 会被抹成 `用theATE估计`，缩写两侧全是字母，永远判不中。
// 所以判术语只在原文上做：保留分隔，只去掉会干扰边界的 markdown 星号
const looseOf = (b) =>
  [
    b?.text,
    b?.term,
    b?.question,
    b?.answer,
    b?.latex,
    b?.detail,
    b?.cause,
    b?.avoid,
    arr(b?.items).join('\n'),
    arr(b?.rows).map((r) => `${str(r.k)}${str(r.a)}${str(r.b)}`).join('\n'),
  ]
    .filter(Boolean)
    .join('\n')
    .replace(/\*\*|__/g, '')

// 英文缩写看两侧有没有紧贴字母数字；中文词没有词边界，抹掉空白后看包含
const hasTerm = (loose, term) =>
  /^[A-Za-z0-9]+$/.test(term)
    ? new RegExp(`(^|[^A-Za-z0-9])${term}([^A-Za-z0-9]|$)`).test(loose)
    : loose.replace(/\s+/g, '').includes(term)

export function glossaryTargets(plan, block, exceptId = '') {
  const terms = glossaryOf(block)
  if (!terms.length) return { terms, hits: [] }
  const hits = []
  for (const e of arr(plan)) {
    if (e.op === 'add' || !e.block) continue
    if (exceptId && e.id === exceptId) continue
    const t = looseOf(e.block)
    if (!t) continue
    const got = terms.filter((x) => hasTerm(t, x))
    if (got.length) hits.push({ id: e.id, terms: got })
  }
  return { terms, hits }
}

export function coversAsMerged(oldBlock, newBlocks) {
  const t = flatOf(oldBlock || {})
  if (!t) return false
  for (const nb of arr(newBlocks)) {
    if (!nb) continue
    if (pairScore(t, flatOf(nb)) >= 0.5) return true
    for (const u of unitsOf(nb)) if (pairScore(t, u) >= 0.5) return true
  }
  return false
}

// 合并只做了一半：新加 / 改写的块跟原文里还留着的块讲同一件事 —— 那样写完预览里就会出现两遍。
// 面板拿它当写前提示，不替用户决定删（删内容得他自己点）
export function leftoverMerges(note, ops) {
  const news = arr(ops).filter((o) => (o.op === 'add' || o.op === 'replace') && o.block)
  if (!news.length) return []
  const gone = new Set(
    arr(ops)
      .filter((o) => (o.op === 'drop' && o.checked) || (o.op === 'replace' && o.checked))
      .map((o) => o.id),
  )
  const rest = arr(note?.blocks).filter((b) => b.type !== 'heading' && !gone.has(b.id))
  const out = []
  for (const b of rest) {
    const t = flatOf(b)
    if (!t || t.length < 8) continue
    const hit = news.some(
      (n) =>
        pairScore(t, flatOf(n.block)) >= 0.5 || unitsOf(n.block).some((u) => pairScore(t, u) >= 0.5),
    )
    if (hit) out.push(b)
  }
  return out
}

// 计划 → ops。挪回原段的不算挪（否则落库时会被当成「没变」而丢掉顺序）
const planToOps = (ctx) => [
  ...ctx.plan.map((e) => {
    const flag = e.outside ? { outside: true } : {}
    if (e.op === 'add') return { op: 'add', section: e.section, block: e.block, ...flag }
    if (e.op === 'replace')
      return { op: 'replace', id: e.id, section: e.section, block: e.block, old: e.old, ...flag }
    if (e.op === 'move' && e.section !== e.oldSection)
      return { op: 'move', id: e.id, section: e.section, oldSection: e.oldSection }
    return { op: 'keep', id: e.id }
  }),
  ...ctx.drops,
  ...ctx.splits,
]

// 对话线程别无限长：超过这么多条就从最早的一轮用户消息处切（system + 开场快照永远留着）
const MAX_THREAD = 26

export async function reviseNote({
  note,
  instruction,
  cfg,
  related,
  allowSplit = false,
  outside = false,
  history = [],
  messages,
  onStep,
} = {}) {
  const cur = sectioned(note).map((r) => ({ ...r.block, section: r.section }))
  const rel = related === undefined ? relatedNotes(note) : arr(related)
  const relText = rel.length
    ? rel
        .map(
          (r, i) =>
            `${i + 1}. 《${r.title}》（${r.path || '未归类'}）${r.text ? `：${r.text}` : '（这篇还是空的）'}`,
        )
        .join('\n')
    : '（库里没有明显相邻的笔记，这篇可以独立成篇）'

  const conf = cfg || loadAI()
  const want = str(instruction).trim() || '按结构诊断把这篇理顺，缺的段落补上'
  const snap = `现有块（id 要原样引用）：\n${JSON.stringify(cur)}`
  const intro = `笔记标题：${note?.title || ''}

结构诊断（程序算的，比肉眼准）：
${diagnose(note).text}

库里相邻的笔记：
${relText}

${snap}
${allowSplit ? `\n分类树（split_note 的 topicId 从这里原样复制）：\n${topicCatalog()}\n` : ''}${roundsText(history)}
想要的改动：${want}`
  // 接着聊：把这一轮的现状和指令接在对话后面，模型记得自己前面改了什么、说过什么
  const follow = `这一轮现在的样子（是你前面几轮改完的成品；块 id 以这里为准，以前的 id 已经作废）：
${JSON.stringify(cur)}

这一轮要做的：${want}`

  // 有线程就沿用（真对话），没有就开一条新的；旧线程里可能还留着工具消息，这里再拍平一遍
  const thread = arr(messages).length
    ? [...settleThread(arr(messages)), { role: 'user', content: follow }]
    : [
        { role: 'system', content: reviseSystem(allowSplit, outside, thinkOn(conf)) },
        { role: 'user', content: intro },
      ]

  const ctx = {
    plan: planOf(note),
    note,
    drops: [],
    splits: [],
    done: false,
    title: '',
    advice: '',
    reply: '',
    seq: 0,
    wrote: new Set(),
    dupBounced: 0,
  }
  const tools = reviseTools(allowSplit)
  let fellBack = false
  // 思考开关一旦降级、或某一轮没产出思考内容，后面就一路关着：那几段 assistant 消息里
  // 没有 reasoning_content，思考模式下再发会被 DeepSeek 直接 400 拒掉
  let think = thinkOn(conf)

  // 一轮只想一个动作：不再要求模型一次吐出整篇 JSON，它想怎么改就调哪个工具
  for (let round = 0; round < MAX_REVISE_ROUNDS && !ctx.done; round++) {
    let res
    try {
      res = await chatStreamTools(thread, {
        cfg: think ? conf : { ...conf, thinking: 'off' },
        tools,
        temperature: 0.25,
        maxTokens: 2500,
        onNoThinking: () => {
          fellBack = true
        },
      })
    } catch (e) {
      // 整篇助手是靠工具一块块改的，模型不认 tools 就干不了活：直接说清该换模型
      if (e.noTools) throw new Error(`当前模型不支持工具调用（整篇助手需要），到「设置」换成 deepseek-chat 这类通用模型再试`)
      throw e
    }
    const { text, toolCalls, reasoning, thinking } = res
    // 它不调工具、直接说话了：放回对话线程里（用户能接着追问），已经改好的照旧保留
    if (!toolCalls.length) {
      const said = str(text).trim()
      if (said) {
        ctx.reply = said
        if (!ctx.advice) ctx.advice = said.replace(/\s+/g, ' ').slice(0, 120)
        const m = { role: 'assistant', content: said }
        if (thinking && reasoning) m.reasoning_content = reasoning
        if (!(thinking && reasoning)) think = false
        thread.push(m)
      }
      break
    }
    const said = {
      role: 'assistant',
      content: text || null,
      tool_calls: toolCalls.map((c) => ({ id: c.id, type: 'function', function: c.function })),
    }
    // DeepSeek 开思考又要带 tools 时，下一轮必须把这个字段原样回传，否则直接 400
    if (thinking && reasoning) said.reasoning_content = reasoning
    if (!(thinking && reasoning)) think = false
    thread.push(said)
    for (const c of toolCalls) {
      let args = {}
      try {
        args = JSON.parse(c.function.arguments || '{}')
      } catch {
        args = {}
      }
      const out = runReviseTool(ctx, c.function.name, args)
      if (onStep && out.summary) onStep(out.summary)
      thread.push({ role: 'tool', tool_call_id: c.id, content: out.content })
    }
  }

  return {
    title: stripMark(ctx.title),
    advice: ctx.advice,
    reply: ctx.reply,
    messages: trimThread(settleThread(thread), MAX_THREAD),
    related: rel,
    ops: normalizeOps(planToOps(ctx), note),
    noticed: fellBack,
  }
}

/* ---------- 把模型返回的 ops 掰正 ---------- */

// 模型可能给不存在的 id、把 add 当 replace、重复同一个块、挪到不存在的段，这里全部掰正
export function normalizeOps(raw, note) {
  const all = new Map(sectioned(note).map((r) => [r.block.id, r.block]))
  const secOf = sectionsOf(note)
  const seen = new Set()
  const out = []

  for (const item of arr(raw)) {
    if (!item || typeof item !== 'object') continue
    let op = ['keep', 'move', 'replace', 'add', 'drop', 'split'].includes(item.op) ? item.op : ''
    const id = str(item.id)

    if (op === 'keep') {
      const ids = arr(item.ids).length ? arr(item.ids).map(str) : [id]
      for (const one of ids) {
        if (!all.has(one) || seen.has(one)) continue
        seen.add(one)
        out.push({ op: 'keep', id: one, block: all.get(one) })
      }
      continue
    }

    if (op === 'move') {
      const section = SECTIONS.some((s) => s.id === item.section) ? item.section : ''
      if (!all.has(id) || seen.has(id) || !section || section === secOf.get(id)) continue
      seen.add(id)
      out.push({ op: 'move', id, section, block: all.get(id), oldSection: secOf.get(id) })
      continue
    }

    if (op === 'drop') {
      if (!all.has(id) || seen.has(id)) continue
      seen.add(id)
      out.push({ op: 'drop', id, block: all.get(id) })
      continue
    }

    if (op === 'split') {
      const to = item.to && typeof item.to === 'object' ? item.to : item
      const title = stripMark(to.title)
      if (!title) continue
      const ids = arr(item.ids).length ? arr(item.ids).map(str) : [id]
      const picked = []
      for (const one of ids) {
        if (!all.has(one) || seen.has(one)) continue
        seen.add(one)
        picked.push(all.get(one))
      }
      if (!picked.length) continue
      // 编不出来的分类就跟着原篇走：拆出去的子篇默认和母篇同一类
      const topicId = topicExists(str(to.topicId))
        ? str(to.topicId)
        : topicExists(note.topicId)
          ? note.topicId
          : fallbackTopicId()
      const why = str(to.why)
      // 拆到同一篇的多组 split 归成一条，别在面板上出现两张一模一样的卡
      const same = out.find((o) => o.op === 'split' && o.to.title === title)
      if (same) {
        same.blocks.push(...picked)
        same.ids.push(...picked.map((b) => b.id))
        if (!same.to.why && why) same.to.why = why
      } else {
        out.push({ op: 'split', to: { title, topicId, why }, blocks: picked, ids: picked.map((b) => b.id) })
      }
      continue
    }

    if (op === 'replace') {
      if (!all.has(id) || seen.has(id)) op = 'add'
      else seen.add(id)
    }
    if (!op) op = id && all.has(id) ? 'replace' : 'add'
    // 块内容模型有时放在 block 里、有时直接平铺在这一层
    const inner = item.block && typeof item.block === 'object' ? item.block : item
    // 改写没给 section 就留在原段，别让整块悄悄跑到「核心结论」
    const section = str(item.section) || str(inner.section) || (op === 'replace' ? secOf.get(id) : '')
    const [b] = normalizeBlocks([{ ...inner, section }])
    if (!b) continue
    const { id: _tmp, outside: _o, ...rest } = b
    // 库外标记挂在 op 上、不进块：写进去之后就是笔记自己的内容了，不需要长期带着「这是 AI 补的」
    const flag = item.outside === true || inner.outside === true ? { outside: true } : {}
    if (op === 'replace') out.push({ op, id, section: b.section, block: rest, old: all.get(id), ...flag })
    else out.push({ op: 'add', section: b.section, block: rest, ...flag })
  }
  return out
}

// 空段落不留在笔记里：heading 后面没块就别显示
const compact = (list) => {
  const out = []
  for (let i = 0; i < list.length; i++) {
    const b = list[i]
    const next = list[i + 1]
    if (b.type === 'heading' && b.level === 2 && (!next || next.type === 'heading')) continue
    out.push(b)
  }
  return out
}

// 按用户勾过的行改写笔记；heading 由 assembleBlocks 重新生成。
// 顺手记一份 marks（块 id → 改/移/新），预览版靠它给成品上色；drop 掉的块不可能出现在成品里，另开一个集合
export function applyOps(note, rows) {
  const marks = new Map()
  const dropped = new Set()
  // 拆出去的内容按新篇标题归组，落库由调用方决定（这里只算，不建笔记）
  const splits = new Map()
  if (!note) return { marks, dropped, splits }
  const secOf = sectionsOf(note)
  const byId = new Map(sectioned(note).map((r) => [r.block.id, r.block]))
  const items = []
  const done = new Set()
  const push = (section, block) => items.push({ ...block, section: section || 'core' })

  for (const r of rows) {
    if (r.op === 'keep') {
      const b = byId.get(r.id)
      if (b && !done.has(r.id)) {
        done.add(r.id)
        push(secOf.get(r.id), b)
      }
    } else if (r.op === 'move') {
      const b = byId.get(r.id)
      if (!b || done.has(r.id)) continue
      done.add(r.id)
      if (r.checked) marks.set(r.id, 'move')
      push(r.checked ? r.section : secOf.get(r.id), b)
    } else if (r.op === 'replace') {
      if (done.has(r.id)) continue
      done.add(r.id)
      if (r.checked) {
        marks.set(r.id, 'replace')
        push(r.section, { ...r.block, id: r.id })
      } else push(secOf.get(r.id), byId.get(r.id))
    } else if (r.op === 'add') {
      if (r.checked) {
        const id = newBlockId()
        push(r.section, { ...r.block, id })
        marks.set(id, 'add')
      }
    } else if (r.op === 'drop') {
      if (r.checked) {
        done.add(r.id)
        dropped.add(r.id)
      }
    } else if (r.op === 'split') {
      // 整组勾选：移到新篇的块在原篇里删掉，不必逐块勾
      if (!r.checked) continue
      const moved = arr(r.blocks)
      if (!moved.length) continue
      const key = str(r.to && r.to.title) || '拆分出来的笔记'
      if (!splits.has(key)) {
        splits.set(key, {
          title: key,
          topicId: str(r.to && r.to.topicId),
          why: str(r.to && r.to.why),
          blocks: [],
        })
      }
      const bag = splits.get(key)
      for (const b of moved) {
        if (done.has(b.id)) continue
        done.add(b.id)
        dropped.add(b.id)
        marks.set(b.id, 'split')
        bag.blocks.push(b)
      }
    }
  }
  // 模型漏掉的原块按原样留住，别悄悄吃掉用户写的东西
  for (const [id, b] of byId) {
    if (done.has(id)) continue
    push(secOf.get(id), b)
  }
  note.blocks = compact(assembleBlocks(items))
  return { marks, dropped, splits }
}
