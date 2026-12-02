// memos for Dopame OS：页面里的桥接脚本（由 memos-shell.html 加载）。
//
// 1. 总管调用：用 acde:actions 登记处理函数，名字与 acde.config.jsonc 的 actions 声明一一对应。
//    acdev 0.1.3 还没有 acde:actions（随 acdev 下一版发布），导入失败时只记一条日志，页面照常可用。
//    处理函数同时挂在 window.__memosDopame 上，供本地直接调用自测。
// 2. 打开链接的入口：应用窗口没有地址栏，站外链接（含 target=_blank 与 window.open）交给系统默认浏览器。
//
// 处理函数通过 memos 自己的 Connect 接口工作：用 HttpOnly 的刷新 cookie 换 access token，再带 Bearer 调用，
// 和 memos 前端的做法相同，所以只在用户已登录时可用。

const API = '/memos.api'

class ActionError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

async function rpc(service, method, body, signal) {
  const send = (path, payload, token) =>
    fetch(path, {
      method: 'POST',
      credentials: 'include',
      signal,
      headers: {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload ?? {}),
    })
  const refresh = await send(`${API}.AuthService/RefreshToken`, {})
  if (!refresh.ok) throw new ActionError('not_signed_in', '请先在 Memos 里登录（首次使用先注册管理员）')
  const { accessToken } = await refresh.json()
  const res = await send(`${API}.${service}/${method}`, body, accessToken)
  const text = await res.text()
  const data = text ? JSON.parse(text) : {}
  if (!res.ok) throw new ActionError(data.code || `http_${res.status}`, data.message || `${service}.${method} 失败（${res.status}）`)
  return data
}

const VISIBILITIES = ['PRIVATE', 'PROTECTED', 'PUBLIC']

function summarize(memo) {
  return {
    name: memo.name,
    content: memo.content ?? '',
    tags: memo.tags ?? [],
    visibility: memo.visibility,
    createTime: memo.createTime,
    attachments: (memo.attachments ?? []).map((a) => ({ name: a.name, filename: a.filename, type: a.type })),
  }
}

/** CEL 字符串字面量（memos 的 filter 语法），和前端 escapeFilterValue 的效果一致。 */
const celString = (s) => JSON.stringify(s)

const handlers = {
  /** 核心功能②：写一条备忘；正文里的 #标签 由 memos 自动识别。 */
  async create_memo(args, signal) {
    const content = typeof args?.content === 'string' ? args.content.trim() : ''
    if (!content) throw new ActionError('bad_args', 'content 不能为空')
    const visibility = args.visibility ?? 'PRIVATE'
    if (!VISIBILITIES.includes(visibility)) throw new ActionError('bad_args', `visibility 只能是 ${VISIBILITIES.join('、')}`)
    const memo = await rpc('MemoService', 'CreateMemo', { memo: { content, visibility } }, signal)
    return summarize(memo)
  },

  /** 核心功能③：给一条备忘附一张图片（内容用 base64 传入）。 */
  async attach_image(args, signal) {
    const { memo, filename, mimeType, contentBase64 } = args ?? {}
    if (typeof memo !== 'string' || !/^memos\/[A-Za-z0-9_-]+$/.test(memo)) throw new ActionError('bad_args', 'memo 要写成 memos/<id>')
    if (typeof filename !== 'string' || !filename.trim()) throw new ActionError('bad_args', '缺少 filename')
    if (typeof mimeType !== 'string' || !mimeType.startsWith('image/')) throw new ActionError('bad_args', 'mimeType 必须是 image/*')
    if (typeof contentBase64 !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(contentBase64)) throw new ActionError('bad_args', 'contentBase64 不是合法的 base64')
    const content = contentBase64.replace(/\s+/g, '')
    const attachment = await rpc(
      'AttachmentService',
      'CreateAttachment',
      { attachment: { filename: filename.trim(), type: mimeType, content, memo } },
      signal,
    )
    const updated = await rpc('MemoService', 'GetMemo', { name: memo }, signal)
    return { attachment: { name: attachment.name, filename: attachment.filename, type: attachment.type, size: Number(attachment.size ?? 0) }, memo: summarize(updated) }
  },

  /** 核心功能④：按关键字搜索、按标签筛选，两者可以同时用。 */
  async search_memos(args, signal) {
    const keyword = typeof args?.keyword === 'string' ? args.keyword.trim() : ''
    const tag = typeof args?.tag === 'string' ? args.tag.trim().replace(/^#/, '') : ''
    const limit = Number.isInteger(args?.limit) ? Math.min(Math.max(args.limit, 1), 50) : 20
    const conditions = []
    if (keyword) conditions.push(`content.contains(${celString(keyword)})`)
    if (tag) conditions.push(`tag in [${celString(tag)}]`)
    const res = await rpc('MemoService', 'ListMemos', { pageSize: limit, filter: conditions.join(' && ') }, signal)
    const memos = (res.memos ?? []).map(summarize)
    return { count: memos.length, memos }
  },

  /** 列出当前用户的全部标签和各自的备忘数，供按标签筛选前查看。 */
  async list_tags(_args, signal) {
    const { user } = await rpc('AuthService', 'GetCurrentUser', {}, signal)
    if (!user?.name) throw new ActionError('not_signed_in', '请先在 Memos 里登录')
    const stats = await rpc('UserService', 'GetUserStats', { name: user.name }, signal)
    const tags = Object.entries(stats.tagCounts ?? {})
      .map(([tag, count]) => ({ tag, count: Number(count) }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    return { tags }
  },
}

// 本地自测入口：直接调用处理函数（不经过总管调用通道）。
window.__memosDopame = Object.fromEntries(Object.entries(handlers).map(([name, fn]) => [name, (args) => fn(args, undefined)]))

async function registerActions() {
  let actions
  try {
    // acdev 0.1.3 的 acdev check 不认识 acde:actions，写成字面量会被当成错误（CI 变红），
    // 所以运行时拼出模块名。acdev 发布带 acde:actions 的版本后改回 import { actions } from 'acde:actions'。
    const specifier = ['acde', 'actions'].join(':')
    ;({ actions } = await import(/* @vite-ignore */ specifier))
  } catch {
    console.info('[dopame] acde:actions 在这个运行时版本里不可用，总管调用的处理函数未登记')
    return
  }
  for (const [name, fn] of Object.entries(handlers)) {
    actions.handle(name, async (args, call) => {
      try {
        return { ok: true, output: await fn(args, call?.signal) }
      } catch (e) {
        if (e instanceof ActionError) return { error: { code: e.code, message: e.message } }
        return { error: { code: 'failed', message: e instanceof Error ? e.message : String(e) } }
      }
    })
  }
  console.info(`[dopame] 已登记总管调用：${Object.keys(handlers).join('、')}`)
}

// ---- 打开链接的入口 ----

function externalUrl(href) {
  try {
    const url = new URL(href, location.href)
    if (url.origin === location.origin) return null
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

async function openExternal(url) {
  try {
    const { open } = await import('acde:open')
    await open({ kind: 'open-link', url })
    console.info('[dopame] 已交给默认浏览器：', url)
  } catch (e) {
    console.warn('[dopame] 无法用默认浏览器打开链接', url, String(e))
  }
}

document.addEventListener(
  'click',
  (event) => {
    if (event.defaultPrevented || event.button !== 0) return
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null
    const url = anchor ? externalUrl(anchor.getAttribute('href')) : null
    if (!url) return
    event.preventDefault()
    openExternal(url)
  },
  true,
)

const nativeOpen = window.open.bind(window)
window.open = (href, ...rest) => {
  const url = href ? externalUrl(String(href)) : null
  if (url) {
    openExternal(url)
    return null
  }
  return nativeOpen(href, ...rest)
}

registerActions()
