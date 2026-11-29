// L3.5 agent：模型自己查、自己读、自己决定归档

import { liveNoteById } from '../store.js'
import { searchNotes, noteText, noteIsEmpty, noteBrief } from '../retrieve.js'
import { loadAI, isAiReady, thinkOn, chatStreamTools } from './client.js'
import {
  SECTIONS,
  str,
  normalizeBlocks,
  stripMark,
  sectionDumpIssue,
  homeSection,
  qaHalf,
} from './schema.js'
import { planEdits, dupBlocks, dupIssue } from './block-edit.js'
import { reviewWrite, sameIssue, partIssue, writeChecks, overlapChecks } from './place.js'
import { topicCatalog, topicExists, fallbackTopicId } from './topics.js'
import { trimHistory } from './ask.js'
import { systemFor } from './skills/index.js'

/* ---------- L3.5：agent —— 模型自己查、自己读、自己归档 ---------- */

// 工具轮数上限：正常的问答 1～3 轮就够。归档那步会额外做一次程序复核、
// 可能打回重来一次；一轮里要改的笔记越多，read + save 的往返越多，所以留得宽一些，
// 但只要绕圈就要收
export const MAX_ROUNDS = 18

// 一次最多提几篇：不设上限，模型会把一条答案拆成十处改动，用户根本确认不过来
const MAX_PROPOSALS = 8

// 打回次数上限（按篇分开算）：复核能救人，也能把轮数全烧在同一个错误上
const MAX_BOUNCE = 6

const SECTION_IDS = ['core', 'detail', 'qa', 'pitfall', 'todo']

// 块的字段形状：blocks 和 edits 共用一份，别让两边漂走
const BLOCK_SCHEMA = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: [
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
      ],
    },
    section: {
      type: 'string',
      enum: SECTION_IDS,
      description:
        '这块归到哪一节（按内容语义，不按内容来源）：core 核心结论＝只放能追问「凭什么」的断言；detail 推导/细节＝公式、前提、无偏性、与替代方案的对比；qa 高频问法＝只有「面试官原话 + 我怎么答」的问答卡才放这里；pitfall 我踩过的坑＝真答错过做错过的事 + 怎么改；todo 还没查清的占位。',
    },
    text: {
      type: 'string',
      description: 'bulletList / steps 的 text 是这组的名字（这组在讲什么），三条以上时必填；heading 的 text 就是小标题本身',
    },
    level: { type: 'number', description: 'heading 用，固定填 3；段落级标题由程序按 section 生成' },
    term: { type: 'string' },
    title: { type: 'string', description: 'formula 块必填：一句话说这条公式在算什么' },
    detail: { type: 'string' },
    latex: { type: 'string' },
    question: { type: 'string' },
    answer: { type: 'string' },
    cause: { type: 'string' },
    avoid: { type: 'string' },
    left: { type: 'string' },
    right: { type: 'string' },
    tone: { type: 'string', enum: ['tip', 'warn'] },
    items: { type: 'array', items: { type: 'string' } },
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: { k: { type: 'string' }, a: { type: 'string' }, b: { type: 'string' } },
      },
    },
  },
  required: ['type', 'section'],
}

export const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_notes',
      description:
        '在用户的知识库里按关键词检索笔记，返回 id、标题、分类路径、是否空笔记、开头一句。可以换不同说法多查几次。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词，比如「CUPED 协变量」' },
          limit: { type: 'integer', description: '最多返回几篇，默认 6' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_note',
      description:
        '读一篇笔记的完整正文（按小节分，每块前面带 [#块id]）。标题看起来对口时一定要读，不要只凭标题判断里面写了什么。要改已有内容时，块 id 就是改的目标。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'search_notes 返回的 id' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_topics',
      description: '列出知识库的分类树（domain / topic），归档新笔记时用来挑 topicId。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_note',
      description:
        '提交归档提案（不会直接写盘，用户要逐篇确认）。只有用户让你存成笔记、或让你改已有笔记时才调用。一次调用只管一篇笔记；这一轮确实有好几篇都要动，就按篇连着调用多次——每次都可能提，但总篇数有上限，别把同义内容拆成很多篇。',
      parameters: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['exist', 'edit', 'new'],
            description:
              'exist 往已有笔记对应小节末尾追加新块（库里已有笔记能装下这次内容就用它；但这次要说的内容那篇里已经写了就别用它，见 edit）；edit 改已有笔记里具体的块（改写 / 删除 / 就地插入 / 把放错段的块挪回去）；new 新建一篇（只有已有笔记的标题换不掉、或者这次是全新主题时才用，且必须填 nearNoteId 交代你放弃了哪篇）',
          },
          noteId: {
            type: 'string',
            description: 'mode=exist / edit 时必填，必须在 search_notes / read_note 里出现过',
          },
          topicId: { type: 'string', description: 'mode=new 时必填，取自 list_topics' },
          title: { type: 'string', description: 'mode=new 时的笔记标题，要短，不带书名号' },
          nearNoteId: {
            type: 'string',
            description:
              'mode=new 时必填：你最犹豫「是不是该写进它」的那篇（取自 search_notes 的 id）。用户会在面板上一键切过去，所以别敷衍——真读过它再填。库里一篇候选都没有时留空。',
          },
          nearNoteWhy: {
            type: 'string',
            description: 'mode=new 时用一句话说清：为什么这次内容放进上面那篇不合适（标题换了就不成立 / 面试会单独问 / 那篇已经专讲别的角度）。',
          },
          section: {
            type: 'string',
            enum: SECTION_IDS,
            description: 'mode=exist 且不想按块分段落时，整段拼到哪一节末尾',
          },
          reason: { type: 'string', description: '一句话说明为什么这么归档，会展示给用户看' },
          blocks: {
            type: 'array',
            description: 'mode=new / exist 时的内容块，每块按语义放对 section',
            items: BLOCK_SCHEMA,
          },
          edits: {
            type: 'array',
            description:
              'mode=edit 时的改动列表。块 id 取自 read_note 输出里的 [#块id]，不要自己编。旧的结论过时就用 replace 改写，写错了就用 remove 删，缺一句就用 insert 就地补；这篇其实写过、只是段落放错了，用 move 把它挪回去——别在 exist 里再加一块一样的。',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: ['replace', 'remove', 'insert', 'move'],
                  description:
                    'replace 整块改写（要给全该块内容）；remove 删除该块；insert 在目标块后面插一块新的；move 只把该块挪到 section 指定的段落，内容一个字不改（不用给块内容）',
                },
                blockId: { type: 'string', description: 'op=replace / remove / move 时必填，目标是哪一块' },
                afterBlockId: { type: 'string', description: 'op=insert 时必填，插在这一块后面' },
                why: { type: 'string', description: '一句话说明这块为什么要改，会展示给用户看' },
                ...BLOCK_SCHEMA.properties,
              },
              required: ['op'],
            },
          },
        },
        required: ['mode', 'reason'],
      },
    },
  },
]

// 回答里的 [n] 按检索顺序编号：同一篇重复命中不重新编号
function citeIndex(ctx, note) {
  const at = ctx.refs.findIndex((r) => r.id === note.id)
  if (at >= 0) return at + 1
  ctx.refs.push({ id: note.id, title: note.title })
  return ctx.refs.length
}

// 打回次数按篇分开算：以前是一个全局计数，一轮里改三篇时会被某一篇吃光，
// 别篇再错就没人救得了
const bounceKey = (args) => str(args.noteId) || str(args.nearNoteId) || 'new'
const bouncedOut = (ctx, key) => (ctx.bounceBy.get(key) || 0) >= MAX_BOUNCE
const bumpBounce = (ctx, key) => ctx.bounceBy.set(key, (ctx.bounceBy.get(key) || 0) + 1)

// 提案按「一篇一条」攒着：以前是单个 ctx.proposal，第二次调用直接把第一篇覆盖掉，
// 界面上还看不出异常。同一篇再提一次就用新的顶掉旧的（edit 是例外：两批改动合起来重算，
// 「先改三处、再补一处」是最常见的追加意图）
function putProposal(ctx, item) {
  const at = item.noteId ? ctx.proposals.findIndex((p) => p.noteId === item.noteId) : -1
  if (at < 0 && ctx.proposals.length >= MAX_PROPOSALS) return false
  if (at < 0) {
    ctx.proposals.push(item)
    return true
  }
  const old = ctx.proposals[at]
  if (old.target === 'edit' && item.target === 'edit') {
    const note = liveNoteById(item.noteId)
    const plan = note ? planEdits(note, [...old.rawEdits, ...item.rawEdits]) : null
    if (plan?.changed.length) {
      item.rawEdits = [...old.rawEdits, ...item.rawEdits]
      item.edits = plan.changed
      item.blocks = plan.blocks
      item.skipped = plan.skipped
      item.reason = item.reason || old.reason
    }
  }
  // 同一篇追加两批块（「先补结论、再补个坑」）也合起来，别让后一批顶掉前一批
  if (old.target === 'exist' && item.target === 'exist' && old.blocks?.length) {
    item.blocks = [...old.blocks, ...(item.blocks || [])]
    item.checks = writeChecks(item.blocks, { note: liveNoteById(item.noteId) })
  }
  ctx.proposals.splice(at, 1, item)
  return true
}

// 让模型知道「已经有几篇了、还剩几个名额」：不给数字，它会一直提下去
function tally(ctx) {
  const n = ctx.proposals.length
  const left = MAX_PROPOSALS - n
  return left > 0
    ? `这一轮已有 ${n} 篇待确认。还有别的篇确实要动，就继续调 save_note（最多再 ${left} 篇）；没有了就别再调。`
    : `这一轮已有 ${n} 篇待确认，到上限了，别再提新的。`
}

const tooMany = (ctx) => ({
  content: `一次最多提 ${MAX_PROPOSALS} 篇，现在已经满了。挑这次最该改的几篇留下，别的下次再说。`,
  summary: `🗂 提案过多（已 ${ctx.proposals.length} 篇）`,
})

async function runTool(ctx, call) {
  const name = call.function?.name || ''
  let args = {}
  try {
    args = JSON.parse(call.function?.arguments || '{}') || {}
  } catch {
    args = {}
  }

  if (name === 'search_notes') {
    const q = str(args.query).trim()
    const limit = Math.min(10, Math.max(1, Number(args.limit) || 6))
    const hits = q ? searchNotes(q, { limit }) : []
    if (!hits.length) {
      return {
        content: `「${q}」没有检索到相关笔记。可以换个说法再查（比如只用核心名词），或者用 list_topics 看都有哪些分类。`,
        summary: `🔍 查「${q}」→ 0 篇`,
      }
    }
    const lines = hits.map((h) => {
      const n = citeIndex(ctx, liveNoteById(h.id) || h)
      const flags = h.empty ? '｜空笔记（只有小节标题，没有正文）' : h.lead ? `｜开头：${h.lead}` : ''
      const tags = h.tags.length ? `｜标签：${h.tags.join('、')}` : ''
      const stat = h.empty
        ? ''
        : `｜已有 ${h.count} 块${h.sections.length ? `：${h.sections.map((s) => `${s.title || '（无小节）'} ${s.n}`).join('、')}` : ''}`
      ctx.seen.set(h.id, h)
      return `[${n}] 《${h.title}》（id: ${h.id}）｜位置：${h.path}${stat}${flags}${tags}`
    })
    const hint = ctx.seen.size
      ? '\n要归档时：这几篇里只要有一篇的标题能概括这次内容，就该并进去（exist / edit），别另起一篇重复的。'
      : ''
    return {
      content: `找到 ${hits.length} 篇（编号用于回答里的 [n]）：\n${lines.join('\n')}${hint}`,
      summary: `🔍 查「${q}」→ ${hits.length} 篇`,
    }
  }

  if (name === 'read_note') {
    const note = liveNoteById(str(args.id))
    if (!note) {
      return { content: `没有 id 为 ${str(args.id)} 的笔记，用 search_notes 重新查。`, summary: '📖 读不到（id 不对）' }
    }
    const n = citeIndex(ctx, note)
    const empty = noteIsEmpty(note)
    ctx.read.add(note.id)
    return {
      content: `[${n}] ${noteText(note, { ids: true })}`,
      summary: `📖 读《${note.title}》→ ${empty ? '空笔记' : '正文'}`,
    }
  }

  if (name === 'list_topics') {
    return { content: `分类树：\n${topicCatalog()}`, summary: '🗂 看分类树' }
  }

  if (name === 'save_note') {
    const note = liveNoteById(str(args.noteId))

    // 改已有块：模型必须拿 read_note 给的块 id 当靶子，对不上的直接丢掉
    if (args.mode === 'edit') {
      if (!note) {
        return {
          content: `noteId「${str(args.noteId)}」对不上任何笔记。改已有笔记前先 search_notes 找到它、read_note 读出块 id，再提交。`,
          summary: '🗂 提案无效（noteId 不对）',
        }
      }
      const plan = planEdits(note, args.edits)
      if (!plan.changed.length) {
        const miss = plan.skipped.map((x) => `${x.op} ${x.id || '（没给 id）'}`).join('、')
        return {
          content: `没有一条改动对得上《${note.title}》里的块（${miss || 'edits 是空的'}）。块 id 只能取自 read_note 输出里的 [#块id]，不要自己编；先 read_note 再改。`,
          summary: '🗂 提案无效（块 id 对不上）',
        }
      }
      // 改块那一路也可能把一张 qa 卡改得只剩问题：同样打回一次
      const halfEdit = plan.changed.map((x) => x.after).filter((b) => b && qaHalf(b))
      if (halfEdit.length && !bouncedOut(ctx, `${bounceKey(args)}-qa`)) {
        bumpBounce(ctx, `${bounceKey(args)}-qa`)
        return {
          content: `改完之后有 ${halfEdit.length} 张问答卡只剩问题、没有答法（比如「${str(halfEdit[0].question).slice(0, 24)}」）。用户点开是一张空卡。给 qa 卡补上 answer 再提交；只想留个问题占位就改用 todo 块。`,
          summary: `🗂 打回：${halfEdit.length} 张问答卡没答法`,
        }
      }
      // 往原块后面 insert 一块「术语表」也算重复：这几条原块里已经有了（改块那一路也要提）
      const after = plan.changed.map((x) => x.after).filter(Boolean)
      const checks = overlapChecks(after, note)
      const ok = putProposal(ctx, {
        target: 'edit',
        noteId: note.id,
        noteTitle: note.title,
        reason: stripMark(str(args.reason)),
        rawEdits: Array.isArray(args.edits) ? args.edits : [],
        edits: plan.changed,
        blocks: plan.blocks,
        skipped: plan.skipped,
        checks,
      })
      if (!ok) return tooMany(ctx)
      const n = plan.changed.length
      const drop = plan.skipped.length ? `，另有 ${plan.skipped.length} 处对不上被丢掉` : ''
      const tip = checks.length ? `，${checks.length} 条复核提示` : ''
      return {
        content: `提案已记录：改《${note.title}》${n} 处${drop}${tip}。${tally(ctx)}用户会看到改动前后的对照，可以改也可以取消——不要在正文里复述这些改动。`,
        summary: `🗂 改《${note.title}》${n} 处${tip}`,
      }
    }

    const blocks = normalizeBlocks(args.blocks)
    if (!blocks.length) {
      return {
        content: 'blocks 为空或不合法，提案没有记录。请重新调用 save_note，给出至少一个真正有内容的块。',
        summary: '🗂 提案无效（blocks 为空）',
      }
    }
    // 段落归位是硬要求：整条答案都标 qa 等于把断言、推导全降级成问答卡，
    // 那篇笔记的「核心结论」会一直是空的
    // 反过来也一样：问答卡 / 坑卡只有唯一归属段。模型不给 section 时会落进 core，
    // 「核心结论」里就冒出一张问答卡。这种放错没有第二种解释，程序直接归位，不为它烧一轮
    for (const b of blocks) b.section = homeSection(b.type, b.section)
    const dump = sectionDumpIssue(blocks)
    if (dump) {
      return {
        content: `${dump}\n重新调用 save_note，块内容可以照搬，只把 section 改对。`,
        summary: '🗂 打回：段落和块类型对不上',
      }
    }
    // 只有问题、没有答法的问答卡落库后是一张点开的空卡，面试前练不了。
    // 打回一次让它补答法；还不行就照写，面板上的写前检查会把这句摆给用户看
    const half = blocks.filter(qaHalf)
    const hkey = `${bounceKey(args)}-qa`
    if (half.length && !bouncedOut(ctx, hkey)) {
      bumpBounce(ctx, hkey)
      return {
        content: `有 ${half.length} 张问答卡只写了问题、没有答法（比如「${str(half[0].question).slice(0, 24)}」）。用户点开是一张空卡，没法拿来练。给每张 qa 卡补上 answer —— 面试里你会怎么答，两三句就行；只想留个问题占位就改成 todo 块。`,
        summary: `🗂 打回：${half.length} 张问答卡没答法`,
      }
    }
    const oldNote = liveNoteById(str(args.noteId))
    const mode = args.mode === 'exist' && oldNote ? 'exist' : 'new'
    // 这次要加的东西这篇里已经有了：正解是把那一块归位或改写，不是再抄一份
    if (mode === 'exist') {
      const dup = dupBlocks(oldNote, blocks)
      if (dup.length) return { content: dupIssue(dup), summary: `🗂 打回：${dup.length} 块这篇已有` }
    }

    // 程序复核：跟库里其它篇（和目标这篇的近似块）比一遍，顺带判「该不该写在这儿」。
    // 模型看不到别篇已经写了什么，这一层不补，「同义改写漏检」和「总想新建」都治不了
    const review = await reviewWrite({
      blocks,
      chosenId: mode === 'exist' ? oldNote.id : '',
      cfg: ctx.cfg,
      signal: ctx.signal,
    })
    const targetId = mode === 'exist' ? oldNote.id : ''
    const bkey = bounceKey(args)
    const same = review.dup.filter((x) => x.v === 'same')
    if (same.length && !bouncedOut(ctx, bkey)) {
      bumpBounce(ctx, bkey)
      return {
        content: sameIssue(same, targetId),
        summary: `🗂 打回：库里已有同一件事（${same.length} 处）`,
      }
    }
    // 部分重叠：内容不重复，但落点错了——那几块正是已有那一块往下该说的话。
    // 以前只写进面板当提示，模型和用户都容易直接点「采用」，于是原块旁边又多堆四块。
    // 打回一次，把块 id 直接给出来：补全称用 op=replace 改原块，真新增才 op=insert 紧跟其后
    const soft = review.dup.filter((x) => x.v === 'part')
    const inNote = targetId ? soft.filter((x) => x.note?.id === targetId && x.old) : []
    const pkey = `${targetId || 'new'}-part`
    // 只打回一次：模型第二次仍然这样提，说明它认定这些是新主题，再拦下去是拿程序盖过判断
    if (inNote.length && !ctx.partDone.has(pkey)) {
      ctx.partDone.add(pkey)
      return {
        content: partIssue(inNote, oldNote),
        summary: `🗂 打回：${inNote.length} 块该并进已有块`,
      }
    }
    // 程序检索出来的「更像该写进去的那篇」：和模型选的不一样才拿出来说
    const better =
      review.place && review.place.noteId && review.place.noteId !== targetId
        ? liveNoteById(review.place.noteId)
        : null

    const nearId = str(args.nearNoteId)
    const near = nearId ? liveNoteById(nearId) : null

    // 新建是最省事但也最容易造重复的选项。库里查到过候选、却没读过任何一篇就新建，
    // 一律打回：先看一遍再决定，这是「总是倾向新建」的主要来源。
    if (mode === 'new' && ctx.seen.size && !bouncedOut(ctx, bkey)) {
      if (!near) {
        const cands = [...ctx.seen.values()]
          .sort((a, b) => b.count - a.count)
          .map((h) => `- 《${h.title}》（id: ${h.id}）${h.empty ? '空笔记' : `已有 ${h.count} 块`}`)
          .join('\n')
        bumpBounce(ctx, bkey)
        return {
          content: `库里查到过这些相关笔记，你不能直接新建：\n${cands}\n先 read_note 读最接近的那篇，然后二选一——能装下就改成 mode=exist / edit；确实装不下就继续 new，但要把那篇填进 nearNoteId，并在 nearNoteWhy 里说清为什么放不进它。`,
          summary: '🗂 打回：新建前没读候选笔记',
        }
      }
      if (!ctx.read.has(near.id)) {
        bumpBounce(ctx, bkey)
        return {
          content: `nearNoteId 指向《${near.title}》，但你这一轮没读过它的正文。先 read_note（id: ${near.id}）看清楚它已经写了什么，再回答「这次内容放进去合不合适」。`,
          summary: `🗂 打回：没读《${near.title}》就判它不合适`,
        }
      }
    }
    // agent 压根没搜过库：程序按这次内容检索出来的那篇，就是它该先看的那篇
    if (mode === 'new' && !ctx.seen.size && better && !bouncedOut(ctx, bkey)) {
      bumpBounce(ctx, bkey)
      return {
        content: `你要新建一篇，但按这次内容在库里检索，最接近的是《${better.title}》（id: ${better.id}）。先 read_note 看它已经写了什么：能装下就改成 mode=exist / edit 写进去；确实装不下再继续 new，并把 nearNoteId 填 ${better.id}、nearNoteWhy 一句话说清为什么它装不下。`,
        summary: `🗂 打回：没看《${better.title}》就新建`,
      }
    }

    const topicId = mode === 'exist' ? oldNote.topicId : topicExists(args.topicId) ? args.topicId : fallbackTopicId()
    // 用户能不能一眼看出「其实还有更好的落点」，全靠这一对：新建时是模型放弃的那篇，
    // 追加时是程序检索觉得更像的那篇
    const altNote = mode === 'new' ? near : better
    const alt =
      altNote && altNote.id !== (mode === 'exist' ? oldNote.id : '')
        ? {
            noteId: altNote.id,
            noteTitle: altNote.title,
            why: stripMark(str(mode === 'new' ? args.nearNoteWhy : review.place?.why)),
          }
        : null
    const checks = writeChecks(blocks, { note: mode === 'exist' ? oldNote : null, soft })
    const ok = putProposal(ctx, {
      target: mode,
      title: str(args.title),
      topicId,
      noteId: mode === 'exist' ? oldNote.id : '',
      noteTitle: mode === 'exist' ? oldNote.title : str(args.title),
      section: SECTIONS.some((s) => s.id === args.section) ? args.section : blocks[0].section || 'core',
      reason: stripMark(str(args.reason)),
      rawEdits: [],
      blocks,
      alt,
      checks,
    })
    if (!ok) return tooMany(ctx)
    const where =
      mode === 'exist'
        ? `写进《${oldNote.title}》${blocks.length} 块`
        : `新建《${str(args.title) || '未命名'}》${blocks.length} 块`
    const extra = [alt ? `备选落点《${alt.noteTitle}》` : '', checks.length ? `${checks.length} 条复核提示` : '']
      .filter(Boolean)
      .join('；')
    return {
      content: `提案已记录：${where}${extra ? `（${extra} 会一并给用户看）` : ''}。${tally(ctx)}用户会看到这些内容，可以改也可以取消——不要在正文里复述。`,
      summary: `🗂 归档：${where}${checks.length ? `（${checks.length} 条提示）` : ''}`,
    }

  }

  return { content: `没有叫 ${name} 的工具。`, summary: `⚠ 未知工具 ${name}` }
}

// agent 循环：有 tool_call 就执行工具接着问，没有了就是最终回答
export async function agentRun({
  messages,
  cfg,
  strict = false,
  refs = [],
  maxTokens = 2000,
  onDelta,
  onThink,
  onTrace,
  signal,
} = {}) {
  if (!isAiReady(cfg || loadAI())) throw new Error('还没填 API Key，先到「设置」里配一下')
  const conf = cfg || loadAI()
  const msgs = [...messages]
  // 问答那轮已经引用过的笔记算「查过也读过」：续聊时模型不会重搜一遍，
  // 不预先灌进来会把它已经看过的候选当成没看过而打回
  const cited = refs.map((r) => ({ id: r.id, note: liveNoteById(r.id) })).filter((x) => x.note)
  const ctx = {
    refs: refs.map((r) => ({ ...r })),
    // 一轮里可以提多篇：一篇一条，面板上逐篇确认
    proposals: [],
    seen: new Map(cited.map((x) => [x.id, noteBrief(x.note, 0)])),
    read: new Set(cited.map((x) => x.id)),
    // 写库复核要用的东西：模型配置、外部取消、以及「打回得了几次」的计数（按篇分开）
    cfg: conf,
    signal,
    bounceBy: new Map(),
    // 「这几块该并进已有块」只提醒一次：模型坚持不改，就是要它自己担这个判断
    partDone: new Set(),
  }
  // 思考开关一旦降级或这一轮没产出思考内容，后面就一路关着：历史里的 assistant 消息已经
  // 缺 reasoning_content，DeepSeek 在思考模式下会因此直接 400，补不回来了
  let think = thinkOn(conf)
  const call = (extra) =>
    chatStreamTools(msgs, {
      cfg: think ? conf : { ...conf, thinking: 'off' },
      tools: TOOLS,
      temperature: strict ? 0.1 : 0.25,
      maxTokens,
      onDelta,
      onThink,
      signal,
      ...extra,
    })
  let answer = ''
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { text, toolCalls, reasoning, thinking } = await call()
    if (!toolCalls.length) {
      answer = text
      msgs.push({ role: 'assistant', content: text })
      break
    }
    const am = {
      role: 'assistant',
      content: text || null,
      tool_calls: toolCalls.map((c) => ({ id: c.id, type: 'function', function: c.function })),
    }
    // DeepSeek 开思考时，带 tools 的下一轮必须原样回传 reasoning_content，否则 400
    if (thinking && reasoning) am.reasoning_content = reasoning
    if (!(thinking && reasoning)) think = false
    msgs.push(am)
    for (const c of toolCalls) {
      const out = await runTool(ctx, c)
      onTrace && onTrace(out.summary)
      msgs.push({ role: 'tool', tool_call_id: c.id, content: out.content })
    }
  }
  // 轮数用尽时再要一轮，这次不许调工具：拿已经查到的材料给个答案，比直接报错有用得多
  if (!answer) answer = (await call({ toolChoice: 'none' })).text
  if (!answer) throw new Error(`模型查了 ${MAX_ROUNDS} 轮还没给出答案，换个问法试试`)
  return {
    text: answer,
    refs: ctx.refs,
    proposals: ctx.proposals,
    // 老的两条路（一次性归档、以及只取一份提案的调用方）继续能用
    proposal: ctx.proposals[0] || null,
    messages: msgs,
  }
}

// history 只放最近几轮问答，别把整段对话灌进去
export function askAgent({ question, history = [], cfg, strict = false, skill, extra, ...rest } = {}) {
  const messages = [
    { role: 'system', content: systemFor(strict ? 'agent-strict' : 'agent', { role: skill, extra }) },
    ...trimHistory(history),
    { role: 'user', content: question },
  ]
  return agentRun({ messages, cfg, strict, ...rest })
}

// 沿着问答那轮的同一个会话往下走：模型还记着刚才查过什么，判断更准。
// 但 system 必须换掉重来 —— 上一轮可能是「出题官」，那套人设留在归档轮里会和这一轮真正要做的事抢注意力
export function archiveAgent({ messages = [], refs = [], cfg, onTrace, signal } = {}) {
  const kept = messages.filter((m) => m.role !== 'system')
  const next = [
    { role: 'system', content: systemFor('archive') },
    ...kept,
    { role: 'user', content: '把上面这轮问答存进知识库。' },
  ]
  return agentRun({ messages: next, refs, cfg, maxTokens: 2000, onTrace, signal })
}
