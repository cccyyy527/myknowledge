<script setup>
import { computed, ref, watch } from 'vue'
import { ready as mathReady, loadMath, renderMath } from '../lib/math.js'
import { liveNotes } from '../lib/store.js'
import { stripOutside } from '../lib/ai/schema.js'
import { canCreate, isWholeCard, linkLabel, resolveLink } from '../lib/links.js'

const props = defineProps({
  block: { type: Object, required: true },
  expand: { type: Boolean, default: false },
})
const emit = defineEmits(['open-note', 'make-note'])

const failed = ref(false)
watch(
  () => props.block.src,
  () => {
    failed.value = false
  },
)

const html = computed(() => {
  if (props.block.type !== 'formula') return ''
  if (!mathReady.value) loadMath()
  return renderMath(props.block.latex, { displayMode: true, throwOnError: false })
})

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

// [[笔记]] / [[笔记|显示文字]] → 可点的 chip。目标是 id 就按 id 认，改名也跟得上；
// 认不到目标时标成「未创建」，点一下照着这个名字建
const chipHtml = (link, card) => {
  const hit = resolveLink(link, liveNotes())
  const label = linkLabel(link, hit)
  const cls = ['note-link', card ? 'note-link-card' : '', hit ? '' : 'missing'].filter(Boolean).join(' ')
  const attr = hit
    ? `data-note="${esc(hit.id)}"`
    : canCreate(link)
      ? `data-make="${esc(label)}"`
      : 'disabled'
  const tip = hit
    ? `跳到《${hit.title}》`
    : canCreate(link)
      ? `还没有《${label}》，点一下新建`
      : `链接指向的笔记已经删掉了`
  return `<button class="${cls}" ${attr} title="${esc(tip)}">${esc(label)}</button>`
}

// 一段文字 → HTML：先转义，再处理 [[ ]] 和 [n]，顺序不能反（[[3]] 会被 [n] 规则先吃掉）
const htmlOf = (text) => {
  // 兜底：库里可能存着早先版本漏掉的库外标记，渲染这一层再削一遍，
  // 保证这几个字永远不出现在页面上（写入口已经削过了，这里是幂等的）
  const raw = stripOutside(String(text || ''))
  if (!raw) return ''
  const card = isWholeCard(raw)
  let s = esc(raw).replace(/\[\[([^\[\]\n]+?)\]\]/g, (_m, body) => {
    const cut = body.indexOf('|')
    const link =
      cut < 0
        ? { target: body.trim(), display: '' }
        : { target: body.slice(0, cut).trim(), display: body.slice(cut + 1).trim() }
    return chipHtml(link, card)
  })
  const refs = props.block.refs
  if (refs && refs.length) {
    s = s.replace(/\[(\d+)\]/g, (m, d) => {
      const r = refs[Number(d) - 1]
      return r ? `<button class="qa-cite" data-note="${esc(r.id)}" title="${esc(r.title)}">${d}</button>` : m
    })
  }
  // **加粗** / `行内代码`：跟问答面板里 rich() 的写法保持一致
  s = s.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>')
  s = s.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
  // 单下划线/星号那种「斜体」不认：ρ、a*b、2*3 这类正文太多，容易误伤
  // 换行：先转成 <br> 再交给 pre-wrap，两处都不落空
  return s.replace(/\n/g, '<br />')
}

const paraHtml = computed(() => (props.block.type === 'paragraph' ? htmlOf(props.block.text) : ''))
const qaHtml = computed(() => (props.block.type === 'qa' ? htmlOf(props.block.answer) : ''))
const calloutHtml = computed(() => (props.block.type === 'callout' ? htmlOf(props.block.text) : ''))
const todoHtml = computed(() => (props.block.type === 'todo' ? htmlOf(props.block.text) : ''))
const defHtml = computed(() => (props.block.type === 'definition' ? htmlOf(props.block.text) : ''))
const defDetailHtml = computed(() => (props.block.type === 'definition' ? htmlOf(props.block.detail) : ''))

// 加粗不是纯文本块才有的待遇：标题、步骤、对比表、坑、公式图注里的 **也一样要认
const textHtml = computed(() => htmlOf(props.block.text))
const termHtml = computed(() => htmlOf(props.block.term))
const formulaTitleHtml = computed(() => htmlOf(props.block.title))

const onLinkClick = (e) => {
  const el = e.target.closest?.('.qa-cite, .note-link')
  if (!el) return
  if (el.dataset.note) emit('open-note', el.dataset.note)
  else if (el.dataset.make) emit('make-note', el.dataset.make)
}
</script>

<template>
  <h2 v-if="block.type === 'heading' && block.level === 2" class="blk-h2 rt" v-html="textHtml"></h2>
  <h3 v-else-if="block.type === 'heading'" class="blk-h3 rt" v-html="textHtml"></h3>

  <p v-else-if="block.type === 'paragraph'" class="blk-p rt" @click="onLinkClick" v-html="paraHtml"></p>

  <aside v-else-if="block.type === 'callout'" class="blk-callout rt" :class="'tone-' + (block.tone || 'tip')">
    <span class="callout-icon">{{ block.tone === 'warn' ? '!' : 'i' }}</span>
    <span @click="onLinkClick" v-html="calloutHtml"></span>
  </aside>

  <figure v-else-if="block.type === 'formula'" class="blk-formula">
    <div v-if="block.title" class="formula-title rt" v-html="formulaTitleHtml"></div>
    <div class="formula-body" v-html="html"></div>
    <figcaption v-if="block.text" class="rt" v-html="textHtml"></figcaption>
  </figure>

  <figure v-else-if="block.type === 'image'" class="blk-img">
    <img
      v-if="block.src && !failed"
      :src="block.src"
      :alt="block.text || '图片'"
      loading="lazy"
      referrerpolicy="no-referrer"
      @error="failed = true"
    />
    <div v-else class="img-bad">
      <span>{{ block.src ? '图没加载出来，链接可能失效或不许外链' : '还没填图片链接' }}</span>
      <a v-if="block.src" :href="block.src" target="_blank" rel="noreferrer">打开原图</a>
    </div>
    <figcaption v-if="block.text" class="rt" v-html="textHtml"></figcaption>
  </figure>

  <div v-else-if="block.type === 'definition'" class="blk-def">
    <div class="def-term rt" v-html="termHtml"></div>
    <div class="def-text" @click="onLinkClick" v-html="defHtml"></div>
    <div v-if="block.detail" class="def-detail" @click="onLinkClick" v-html="defDetailHtml"></div>
  </div>

  <div v-else-if="block.type === 'steps'" class="blk-steps">
    <div v-if="block.text" class="steps-title rt" v-html="textHtml"></div>
    <ol>
      <li v-for="(s, i) in block.items || []" :key="i" v-html="htmlOf(s)"></li>
    </ol>
  </div>

  <div v-else-if="block.type === 'comparison'" class="blk-cmp rt">
    <div class="cmp-head">
      <span></span>
      <span class="cmp-a" v-html="htmlOf(block.left)"></span>
      <span class="cmp-b" v-html="htmlOf(block.right)"></span>
    </div>
    <div v-for="(r, i) in block.rows || []" :key="i" class="cmp-row">
      <span class="cmp-k" v-html="htmlOf(r.k)"></span>
      <span v-html="htmlOf(r.a)"></span>
      <span v-html="htmlOf(r.b)"></span>
    </div>
  </div>

  <details v-else-if="block.type === 'qa'" class="blk-qa" :open="expand">
    <summary><span class="qa-badge">Q</span><span class="rt" v-html="htmlOf(block.question || '（未填问题）')"></span></summary>
    <div class="qa-a" @click="onLinkClick" v-html="qaHtml"></div>
  </details>

  <div v-else-if="block.type === 'pitfall'" class="blk-pitfall rt">
    <div class="pit-title">坑</div>
    <div class="pit-row"><span class="pit-k">现象</span><span v-html="textHtml"></span></div>
    <div v-if="block.cause" class="pit-row"><span class="pit-k">原因</span><span v-html="htmlOf(block.cause)"></span></div>
    <div v-if="block.avoid" class="pit-row"><span class="pit-k">避免</span><span v-html="htmlOf(block.avoid)"></span></div>
  </div>

  <div v-else-if="block.type === 'todo'" class="blk-todo rt">
    <span class="todo-mark">待补</span><span @click="onLinkClick" v-html="todoHtml"></span>
  </div>

  <pre v-else-if="block.type === 'code'" class="blk-code"><code>{{ block.text }}</code></pre>

  <div v-else-if="block.type === 'bulletList'" class="blk-bullets">
    <div v-if="block.text" class="list-title rt" v-html="textHtml"></div>
    <ul class="blk-list rt">
      <li v-for="(it, i) in block.items || []" :key="i" v-html="htmlOf(it)"></li>
    </ul>
  </div>

  <hr v-else-if="block.type === 'divider'" />

  <p v-else class="blk-p blk-unknown">[{{ block.type }}] {{ block.text }}</p>
</template>
