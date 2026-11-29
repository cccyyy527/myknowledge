// 传输层：配置读写、请求超时与重试、SSE 解析、模型返回的 JSON 容错



const CFG_KEY = 'myknowledge.ai'

export const DEFAULT_AI = {
  base: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  key: '',
  // 默认开思考：判断「哪块放错段、哪些重复」这类活明显更准。思考的额度是另加的
  // （见 THINK_EXTRA），正文不会被思考挤空；面板上的勾选框随时能关成快模式
  thinking: 'on',
  // 配置版本：旧版默认是关思考，升上来按新默认开一次；之后用户自己关掉就记住了
  v: 2,
}

// 识图要单独的模型：DeepSeek 没有视觉，随便配一个能看图的就行
export const DEFAULT_VISION = {
  base: 'https://open.bigmodel.cn/api/paas/v4',
  model: 'glm-4v-flash',
  key: '',
}

export function loadAI() {
  try {
    const raw = localStorage.getItem(CFG_KEY)
    if (raw) {
      const j = JSON.parse(raw) || {}
      const cfg = { ...DEFAULT_AI, ...j, vision: { ...DEFAULT_VISION, ...(j.vision || {}) } }
      // 老配置存的是「默认关思考」那版，跟着新默认开一次；再保存就带上 v，之后不再动它
      if (!(j.v >= DEFAULT_AI.v)) cfg.thinking = DEFAULT_AI.thinking
      return cfg
    }
  } catch (e) {
    console.warn('AI 配置读取失败', e)
  }
  return { ...DEFAULT_AI, vision: { ...DEFAULT_VISION } }
}

export const saveAI = (cfg) => localStorage.setItem(CFG_KEY, JSON.stringify(cfg))

// 只清文本模型的 key，视觉模型那套留着
export function clearAI() {
  const v = loadAI().vision
  if (v && v.key) localStorage.setItem(CFG_KEY, JSON.stringify({ vision: v }))
  else localStorage.removeItem(CFG_KEY)
}

export const isAiReady = (c) => Boolean(c && c.base && c.model && c.key)

const endpoint = (base) => {
  const b = String(base || '').trim().replace(/\/+$/, '')
  return b.endsWith('/chat/completions') ? b : `${b}/chat/completions`
}

async function errText(res) {
  try {
    const j = await res.json()
    const m = j?.error?.message || j?.message || res.statusText
    return `${res.status} ${m}`
  } catch {
    return `${res.status} ${res.statusText}`
  }
}

// 等待上限：模型再慢也不该让界面永远停在「生成中」，超时就报错让用户重试
const TIMEOUT_MS = 120000

// 把外部 signal 和超时合成一个：哪个先触发都中断请求
function guard(signal, timeoutMs = TIMEOUT_MS) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => {
    ctrl.abort(
      new DOMException(`等了 ${Math.round(timeoutMs / 1000)} 秒还没有回包，先停了`, 'TimeoutError'),
    )
  }, timeoutMs)
  const onAbort = () => ctrl.abort(signal.reason)
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: ctrl.signal,
    done() {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    },
  }
}

// 服务端临时状态码：这类失败重试一次往往就好了，不该让整轮问答白跑
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504])

// DeepSeek V4 系列默认开思考模式（effort=high）：写笔记这类活用不上，更麻烦的是它会在
// 给出正文前把 max_tokens 全花在链式思考上，正文为空 —— 表现出来就是「模型没有返回内容」。
// 别家接口不认这个字段（OpenAI 会直接 400），所以只对 DeepSeek 发。
function thinkingOf(c) {
  if (!/deepseek\.com/i.test(c.base || '')) return {}
  return { thinking: { type: c.thinking === 'on' ? 'enabled' : 'disabled' } }
}

// 思考过程（reasoning_content）也算在 max_tokens 里：开了思考还要原来的正文额度，
// 就得另给思考留一份，否则它想完就没地方写正文了 —— 那正是「开了思考就不出内容」的原因。
// 这份额度给足：思考多花的是它自己的时间，正文额度被挤掉才是真丢内容。
const THINK_EXTRA = 8192

export const thinkOn = (c) => c?.thinking === 'on' && /deepseek\.com/i.test(c.base || '')

// 只在真开思考时加预算，关着的时候行为和以前完全一样。
// 各家模型能接受的单次输出上限不一样、还会随模型升级变，所以不把它钉死：发高了服务端会 400
// 并在报错里写明合法区间，request 会照着降下来并记住（见 outputCap）
const THINK_CAP = 16384
const budgetOf = (maxTokens, cfg) =>
  thinkOn(cfg || loadAI()) ? Math.min(maxTokens + THINK_EXTRA, THINK_CAP) : maxTokens

// 服务端报错里写着「max_tokens 的合法区间是 [1, N]」，N 就是它真能接受的上限
let outputCap = 0
const capFrom = (msg) => {
  const m = /max_tokens[^[]*\[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(msg || '')
  return m ? Number(m[1]) : 0
}

// 所有请求都走这里：端点 / 鉴权 / 超时 / 取消只管一份，read 负责把 response 读成值
async function request(cfg, body, { signal, timeoutMs, retry = 1 } = {}, read) {
  const c = cfg || loadAI()
  if (!isAiReady(c)) throw new Error('还没填 API Key，先到「设置」里配一下')
  let attempt = 0
  let clamped = false
  for (;;) {
    const g = guard(signal, timeoutMs)
    // 撞过上限就按服务端说的值发，别每次都先去撞一次墙
    const payload = { model: c.model, ...thinkingOf(c), ...body }
    if (outputCap && typeof payload.max_tokens === 'number')
      payload.max_tokens = Math.min(payload.max_tokens, outputCap)
    try {
      const res = await fetch(endpoint(c.base), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${c.key}`,
        },
        body: JSON.stringify(payload),
        signal: g.signal,
      })
      if (!res.ok) {
        const e = new Error(await errText(res))
        e.status = res.status
        throw e
      }
      return await read(res)
    } catch (e) {
      // 输出额度发大了：服务端在报错里说了合法区间，照着降一次再发，并把这个上限记住
      const cap = e.status === 400 && !clamped ? capFrom(e.message) : 0
      if (cap && typeof body.max_tokens === 'number' && cap < body.max_tokens) {
        outputCap = cap
        clamped = true
        continue
      }
      if (attempt >= retry || !RETRY_STATUS.has(e.status) || signal?.aborted) throw e
      attempt++
      await new Promise((r) => setTimeout(r, 700))
    } finally {
      g.done()
    }
  }
}

// 流式回包一行一个 `data: {...}`，这里只负责抽出来，怎么解析交给调用方
async function readSse(res, onData) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop() || ''
    for (const line of lines) {
      const s = line.trim()
      if (!s.startsWith('data:')) continue
      const payload = s.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      let j
      try {
        j = JSON.parse(payload)
      } catch {
        continue
      }
      onData(j)
    }
  }
}

// 会先思考的模型（V4 Flash 这类）把预算花在思考上时，content 会是空的。
// 只报「没有返回内容」等于把线索全扔了，这里按 finish_reason 说清到底为什么空。
// raw 是原始回包片段：模型名不存在、网关报错这类和服务端约定好的格式对不上时，
// 光看 finish_reason 是猜不出来的，得把原文带出来。
function noContent({ finish, reasoningChars = 0, maxTokens, raw } = {}) {
  const used = reasoningChars ? `，其中 ${reasoningChars} 字花在思考过程上` : ''
  const tail = raw ? `\n\n原始回包：${raw}` : ''
  // 思考也算在 max_tokens 里，想太久就把正文位置占完了 —— 这个只能靠关思考解，调上限没用
  if (finish === 'length' && reasoningChars)
    return `模型没有返回内容：思考把输出额度用光了（max_tokens=${maxTokens ?? '?'}${used}），正文一个字没剩。关掉「深度思考」再试一次${tail}`
  if (finish === 'length')
    return `模型没有返回内容：输出撞到长度上限（max_tokens=${maxTokens ?? '?'}）${used}，把上限调大或让它少写点${tail}`
  if (finish === 'content_filter')
    return `模型没有返回内容：这次输出被判成敏感内容拦掉了，换个问法试试${tail}`
  if (finish === 'insufficient_system_resource')
    return `模型没有返回内容：服务端资源不足，等一会儿重试${tail}`
  if (reasoningChars)
    return `模型没有返回内容：只输出了思考过程${used}，没轮到正式回答，重试一次通常就好${tail}`
  return `模型没有返回内容：这个模型名可能不支持当前调用方式（比如不支持流式或 tools），换个模型试试${tail}`
}

// 回包可能很大（尤其带 tool_calls 的），只留开头一小段用于排错
function brief(v) {
  if (v == null) return ''
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v)
    return s.length > 300 ? `${s.slice(0, 300)}…` : s
  } catch {
    return String(v)
  }
}


// DeepSeek 新版模型的原生工具调用写法：它不按 OpenAI 协议把调用放进 tool_calls 字段，
// 而是把 <｜｜DSML｜｜tool_calls>…</｜｜DSML｜｜tool_calls> 直接写进正文。网关没翻译这一层时，
// 不认这种写法就会把一坨标记当成答案显示出来 —— 用户看到的是一串看不懂的标签，这一问等于白问。
// 所以两种通道都收：先看 tool_calls，没有再从正文里把 DSML 抠出来。
const DSML_TAG = '[｜|]{1,3}DSML[｜|]{1,3}'
const RE_DSML_MARK = new RegExp(`<${DSML_TAG}`)
const RE_DSML_BLOCK = new RegExp(
  `<${DSML_TAG}\\s*(?:tool_)?calls>[\\s\\S]*?</${DSML_TAG}\\s*(?:tool_)?calls>`,
  'g',
)
const RE_DSML_ANY = new RegExp(`</?${DSML_TAG}[^>]*>`, 'g')
const RE_DSML_INVOKE = new RegExp(
  `<${DSML_TAG}\\s*invoke\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)</${DSML_TAG}\\s*invoke>`,
  'g',
)
const RE_DSML_PARAM = new RegExp(
  `<${DSML_TAG}\\s*parameter\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)</${DSML_TAG}\\s*parameter>`,
  'g',
)

export function parseDsml(text) {
  const src = String(text || '')
  const calls = []
  for (const m of src.matchAll(RE_DSML_INVOKE)) {
    const args = {}
    for (const p of m[2].matchAll(RE_DSML_PARAM)) {
      const v = p[2].trim()
      // 结构化的参数（blocks、checks 这些）在 DSML 里是 JSON 文本，还原成对象再序列化回去，
      // 否则 runTool 里拿到的是一串字符串而不是数组
      try {
        args[p[1]] = /^[[{]/.test(v) ? JSON.parse(v) : v
      } catch {
        args[p[1]] = v
      }
    }
    calls.push({
      id: `call_dsml_${calls.length}_${Date.now().toString(36)}`,
      type: 'function',
      function: { name: m[1], arguments: JSON.stringify(args) },
    })
  }
  return {
    calls,
    text: src.replace(RE_DSML_BLOCK, '').replace(RE_DSML_ANY, '').trim(),
  }
}

// 标记跨 chunk 会断开，所以尾巴留一小截先不吐；一旦认出标记就彻底静音，
// 后面整段都是工具调用内容，不该当成答案显示给用户
const DSML_HOLD = 16
export function dsmlMute(onDelta) {
  let hold = ''
  let text = ''
  let muted = false
  const push = (s) => {
    if (!s) return
    text += s
    onDelta && onDelta(s, text)
  }
  return {
    get text() {
      return text
    },
    feed(chunk) {
      if (muted) return
      hold += chunk
      // 必须在整段缓冲里找：每次待放行的那截只有几字节，标记永远凑不齐在里面
      const at = hold.search(RE_DSML_MARK)
      if (at >= 0) {
        muted = true
        const vis = hold.slice(0, at)
        hold = ''
        push(vis)
        return
      }
      if (hold.length <= DSML_HOLD) return
      const head = hold.slice(0, hold.length - DSML_HOLD)
      hold = hold.slice(head.length)
      push(head)
    },
    flush() {
      const rest = hold
      hold = ''
      if (muted || !rest) return
      const at = rest.search(RE_DSML_MARK)
      if (at >= 0) muted = true
      push(at >= 0 ? rest.slice(0, at) : rest)
    },
  }
}

export function chat(messages, { cfg, temperature = 0.3, maxTokens = 3000, signal, onNoThinking } = {}) {
  const c = cfg || loadAI()
  const once = (cc) => {
    const mt = budgetOf(maxTokens, cc)
    return request(
      cc,
      { messages, temperature, max_tokens: mt, stream: false },
      { signal },
      async (res) => {
        const json = await res.json()
        const choice = json?.choices?.[0]
        const text = choice?.message?.content
        if (text) return text
        const reasoning = choice?.message?.reasoning_content || ''
        const e = new Error(
          noContent({
            finish: choice?.finish_reason,
            reasoningChars: reasoning.length,
            maxTokens: mt,
            raw: brief(json?.error || json),
          }),
        )
        // 思考把额度吃光：正文空、思考有内容、且是撞上限结束的
        e.starved = Boolean(reasoning) && choice?.finish_reason === 'length'
        throw e
      },
    )
  }

  // DeepSeek 不给「思考预算」参数，思考想吃多少就吃多少，唯一能保证正文的办法就是关掉它。
  // 所以思考撞死时自动关思考重跑一次：同一件事只换「想不想」，不重复劳动。
  if (!thinkOn(c)) return once(c)
  return once(c).catch(async (e) => {
    if (!e.starved || signal?.aborted) throw e
    onNoThinking && onNoThinking()
    return once({ ...c, thinking: 'off' })
  })
}

// 同一套接口的流式版本：边收边显示，长答案不用干等
export function chatStream(
  messages,
  { cfg, temperature = 0.3, maxTokens = 2000, onDelta, onThink, signal } = {},
) {
  let finish = ''
  let reasoning = ''
  let sample = ''
  const sink = dsmlMute(onDelta)
  const mt = budgetOf(maxTokens, cfg)
  return request(
    cfg,
    { messages, temperature, max_tokens: mt, stream: true },
    { signal },
    async (res) => {
      await readSse(res, (j) => {
        if (!sample) sample = brief(j)
        const ch = j?.choices?.[0]
        if (ch?.finish_reason) finish = ch.finish_reason
        if (ch?.delta?.reasoning_content) {
          reasoning += ch.delta.reasoning_content
          onThink && onThink(ch.delta.reasoning_content, reasoning)
        }
        const delta = ch?.delta?.content || ''
        if (!delta) return
        sink.feed(delta)
      })
      sink.flush()
      if (!sink.text)
        throw new Error(
          noContent({ finish, reasoningChars: reasoning.length, maxTokens: mt, raw: sample }),
        )
      return sink.text
    },
  )
}

// 模型有时会包 ```json 或者前后加解释，这里只取中间那个对象
export function pickJson(text) {
  let t = String(text ?? '').trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) t = fence[1].trim()
  const s = t.indexOf('{')
  const e = t.lastIndexOf('}')
  if (s >= 0 && e > s) t = t.slice(s, e + 1)
  try {
    return JSON.parse(t)
  } catch {}
  // 模型常见手滑：对象 / 数组最后多一个逗号。修一下再试，别为这个让整轮白跑
  try {
    return JSON.parse(t.replace(/,\s*([}\]])/g, '$1'))
  } catch {}
  const cut = t.length > 2000 ? '（多半是输出被长度上限截断了，少给点内容再试）' : ''
  throw new Error(`模型返回的不是合法 JSON${cut}，重试一次通常就好`)
}

// 设置页的连通性测试
export async function ping(cfg) {
  const text = await chat(
    [
      { role: 'system', content: '只回复 ok' },
      { role: 'user', content: 'ping' },
    ],
    { cfg, temperature: 0, maxTokens: 512 },
  )
  return text.trim()
}

// 历史里带 tool_calls 的 assistant 消息如果没带 reasoning_content，思考模式下再发一次
// 会被 DeepSeek 直接 400 拒掉（比如上一轮思考被降级过、这轮用户又把开关打开）
export const threadGap = (list = []) =>
  list.some((m) => m?.role === 'assistant' && m.tool_calls?.length && !m.reasoning_content)

// 对话线程别无限长：超过 max 条就从最早的一轮用户消息处切。
// 前两条（system + 第一轮的开场上下文）永远留着，否则模型会忘了自己在改什么
export function trimThread(list, max) {
  if (list.length <= max) return list
  let cut = list.length - (max - 2)
  while (cut < list.length - 1 && list[cut].role !== 'user') cut++
  return [list[0], list[1], ...list.slice(cut)]
}

// 一轮跑完交给下一轮的线程：工具调用留下的 tool_calls / tool 消息里没有 reasoning_content，
// 用户下次开着思考接着聊就会被 DeepSeek 400 拒掉。工具结果本身就是人话，压成一句接在
// 模型的回答后面，线程就成了纯对话 —— 思考开关怎么切都不炸，模型照样知道自己动过哪块
export function settleThread(list) {
  const t = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim()
  const out = []
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
    if (m.role === 'tool') continue
    if (m.role !== 'assistant') {
      out.push({ ...m })
      continue
    }
    if (!m.tool_calls?.length) {
      out.push({ role: 'assistant', content: m.content })
      continue
    }
    const acts = []
    for (let j = i + 1; j < list.length && list[j].role === 'tool'; j++) {
      const one = t(list[j].content)
      if (one) acts.push(one)
    }
    const said = t(m.content)
    const did = acts.length ? `（这轮我调了工具：${acts.join('；')}）` : ''
    out.push({ role: 'assistant', content: [said, did].filter(Boolean).join('\n\n') || '（这轮没动）' })
  }
  return out
}

// 带 tools 的流式请求：正文边收边显示，顺带把 tool_calls 拼起来
export function chatStreamTools(
  messages,
  {
    cfg,
    tools,
    toolChoice,
    temperature = 0.2,
    maxTokens = 2000,
    onDelta,
    onThink,
    signal,
    onNoThinking,
  } = {},
) {
  const c = cfg || loadAI()
  // 关思考时把历史里的 reasoning_content 去掉：那个字段只在思考模式下合法
  const stripReasoning = (list) =>
    list.some((m) => 'reasoning_content' in m)
      ? list.map(({ reasoning_content, ...rest }) => rest)
      : list
  const once = (cc0) => {
    // 线程里有补不回 reasoning_content 的 tool_calls 消息时，这一轮只能关着思考跑：
    // 光不发 reasoning_content 没用，请求体里的 thinking 也得真的关掉，否则接口还是 400
    const cc = threadGap(messages) && thinkOn(cc0) ? { ...cc0, thinking: 'off' } : cc0
    const on = thinkOn(cc)
    const mt = budgetOf(maxTokens, cc)
    const body = { messages: on ? messages : stripReasoning(messages), temperature, max_tokens: mt, stream: true }
    if (tools?.length) {
      body.tools = tools
      body.tool_choice = toolChoice || 'auto'
    }
    const calls = []
    const sink = dsmlMute(onDelta)
    let raw = ''
    let finish = ''
    let reasoning = ''
    let sample = ''
    // 标记开头是 <｜｜DSML｜｜，跨 chunk 会断开，交给 dsmlMute 静音处理
    return request(cc, body, { signal }, async (res) => {
      await readSse(res, (j) => {
        if (!sample) sample = brief(j)
        const ch = j?.choices?.[0]
        if (ch?.finish_reason) finish = ch.finish_reason
        const delta = ch?.delta
        if (!delta) return
        if (delta.reasoning_content) {
          reasoning += delta.reasoning_content
          onThink && onThink(delta.reasoning_content, reasoning)
        }
        if (delta.content) {
          raw += delta.content
          sink.feed(delta.content)
        }
        for (const [i, tc] of (delta.tool_calls || []).entries()) {
          const at = Number.isInteger(tc.index) ? tc.index : i
          const cur =
            calls[at] ||
            (calls[at] = { id: '', type: 'function', function: { name: '', arguments: '' } })
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.function.name += tc.function.name
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments
        }
      })
      sink.flush()
      let text = sink.text
      let toolCalls = calls
        .filter(Boolean)
        .filter((x) => x.function.name)
        .map((x, i) => ({ ...x, id: x.id || `call_${Date.now().toString(36)}_${i}` }))
      // 结构化通道没给调用，但正文里出现了 DSML：把它翻译成正常的工具调用接着跑
      if (!toolCalls.length && RE_DSML_MARK.test(raw)) {
        const parsed = parseDsml(raw)
        if (parsed.calls.length) {
          toolCalls = parsed.calls
          text = parsed.text
        } else {
          // 标记进来了却解析不出完整调用：多半是输出撞到上限，标签从中间断掉了
          const e = new Error(
            finish === 'length'
              ? '模型把工具调用写成了文本，而且撞到了输出上限被截断。把问题问小一点，或重试一次。'
              : '模型把工具调用写成了文本，但格式不完整，这一轮没有执行。重试一次试试。',
          )
          e.starved = true
          throw e
        }
      } else if (RE_DSML_MARK.test(text)) {
        // 两个通道同时出现时静音会漏掉后半段，这里再剥一次，别把标记当答案显示
        text = parseDsml(text).text
      }
      // 一句话没给、工具也没调，这一轮就是空的：早点说清原因，别让 agent 白转到第 6 轮
      if (!text && !toolCalls.length) {
        const e = new Error(
          noContent({ finish, reasoningChars: reasoning.length, maxTokens: mt, raw: sample }),
        )
        e.starved = Boolean(reasoning) && finish === 'length'
        throw e
      }
      // thinking 是「这一轮到底有没有开思考」：调用方要靠它决定要不要把 reasoning_content
      // 原样回传给 API，降级重跑过的那一轮是 false。
      // finish 是 stop / length / tool_calls：带工具时撞到长度上限，tool_calls 的参数会从中间断掉，
      // 调用方得知道这件事，否则只看到「JSON 解析失败」而不知道是被截断的
      return { text, toolCalls, reasoning, thinking: on, finish }
    }).catch((e) => {
      // 端点压根不认 tools / functions 时才值得退回预检索流程：只认 4xx 里明确提到 tools 的报错，
      // 别让「超时」「没返回内容」这种偶发错误把 agent 永久关掉
      if (e.status >= 400 && e.status < 500 && /tool|function/i.test(e.message)) e.noTools = true
      throw e
    })
  }
  // 和 chat() 一样的兜底：思考把额度吃光就关掉思考重跑这一轮
  if (!thinkOn(c)) return once(c)
  return once(c).catch((e) => {
    if (!e.starved || signal?.aborted) throw e
    onNoThinking && onNoThinking()
    return once({ ...c, thinking: 'off' })
  })
}
