// 随包原生服务的看护层：拉起、就绪检测、崩溃重启、请求转发、退出清理。
// 程序在哪里由 bundled.ts 决定；这里只管进程和通信。
// 通信优先走 $ACDE_APP_SOCKETS 里的 AF_UNIX 套接字；路径超过系统上限（Linux 108 字节）时改用 127.0.0.1 的空闲端口。
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { locateBundled, type Located } from './bundled'

export type SidecarOptions = {
  /** 服务名：用作日志前缀和套接字文件名（<name>.sock，文件名不超过 30 字节）。 */
  name: string
  /** 随包程序的文件名，交给 locateBundled。 */
  program: string
  /** 应用数据目录下给这个服务用的子目录。 */
  dataSubdir: string
  /** 启动参数（数据目录、配置目录等），不含监听方式。 */
  args: (ctx: { dataDir: string }) => string[]
  /** 两种监听方式各自的参数：优先 unix；套接字路径太长时用 tcp（只绑 127.0.0.1）。 */
  listen: { unix: (socket: string) => string[]; tcp: (host: string, port: number) => string[] }
  /** 就绪探测用的路径，返回 2xx 即视为就绪。 */
  healthPath: string
  readyTimeoutMs?: number
  /** 60 秒内最多自动重启几次，超过就停在 failed。 */
  maxRestartsPerMinute?: number
}

export type SidecarState = 'idle' | 'starting' | 'ready' | 'restarting' | 'failed' | 'stopped'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** sun_path 是 108 字节（含结尾的 0），留一点余量。 */
const MAX_SOCKET_PATH = 100

type Endpoint = { kind: 'unix'; socket: string } | { kind: 'tcp'; host: '127.0.0.1'; port: number }

/**
 * 找一个 127.0.0.1 上没人在听的端口。后端自己的 listen() 会被运行时改写成套接字，
 * 所以不能用 listen(0) 取端口：随机挑一个，连不上就算空闲。
 */
async function pickFreePort(): Promise<number> {
  for (let i = 0; i < 30; i++) {
    const port = 20000 + Math.floor(Math.random() * 40000)
    const inUse = await new Promise<boolean>((resolve) => {
      const s = connect({ host: '127.0.0.1', port })
      s.once('connect', () => { s.destroy(); resolve(true) })
      s.once('error', () => resolve(false))
    })
    if (!inUse) return port
  }
  throw new Error('127.0.0.1 上找不到空闲端口')
}

export class Sidecar {
  readonly socket: string
  readonly dataDir: string
  private readonly pidFile: string
  private child: ChildProcess | null = null
  private reaped: string | null = null
  private state: SidecarState = 'idle'
  private located: Located | null = null
  private lastError = ''
  private restarts: number[] = []
  private readyPromise: Promise<void> | null = null
  private stopping = false
  private endpoint: Endpoint | null = null

  constructor(private readonly opts: SidecarOptions) {
    if (Buffer.byteLength(`${opts.name}.sock`) > 30) throw new Error(`套接字文件名太长：${opts.name}.sock`)
    const sockets = process.env.ACDE_APP_SOCKETS || join(tmpdir(), `acde-sidecar-${process.pid}`)
    const appData = process.env.ACDE_APP_DATA || process.cwd()
    this.socket = join(sockets, `${opts.name}.sock`)
    this.dataDir = join(appData, opts.dataSubdir)
    this.pidFile = join(this.dataDir, `.${opts.name}.pid`)
    const stop = () => this.stop()
    process.once('SIGTERM', () => { stop(); process.exit(0) })
    process.once('SIGINT', () => { stop(); process.exit(0) })
    process.once('exit', stop)
  }

  /** 拉起服务并等它就绪；重复调用返回同一个 Promise。 */
  start(): Promise<void> {
    if (!this.readyPromise) this.readyPromise = this.launch()
    return this.readyPromise
  }

  private async launch(): Promise<void> {
    this.state = this.restarts.length ? 'restarting' : 'starting'
    try {
      this.located = locateBundled(this.opts.program)
      mkdirSync(this.dataDir, { recursive: true })
      mkdirSync(join(this.socket, '..'), { recursive: true })
      await this.reapOrphan(this.located.path)
      rmSync(this.socket, { force: true }) // 上次被 SIGKILL 时可能留下旧套接字
      this.endpoint = Buffer.byteLength(this.socket) <= MAX_SOCKET_PATH
        ? { kind: 'unix', socket: this.socket }
        : { kind: 'tcp', host: '127.0.0.1', port: await pickFreePort() }
      if (this.endpoint.kind === 'tcp') console.error(`[sidecar] 套接字路径超过 ${MAX_SOCKET_PATH} 字节，改用 127.0.0.1:${this.endpoint.port}`)
      const listen = this.endpoint.kind === 'unix'
        ? this.opts.listen.unix(this.endpoint.socket)
        : this.opts.listen.tcp(this.endpoint.host, this.endpoint.port)
      const args = [...this.opts.args({ dataDir: this.dataDir }), ...listen]
      // 不设 detached：子进程和后端同一个进程组，运行时正常停止应用时会结束整个进程组。
      // 但实测后端被 SIGKILL、由运行时重启时，旧子进程不会被结束，所以还要靠 reapOrphan 兜底。
      const child = spawn(this.located.path, args, { cwd: this.dataDir, stdio: ['ignore', 'pipe', 'pipe'] })
      this.child = child
      if (child.pid) writeFileSync(this.pidFile, JSON.stringify({ pid: child.pid, exe: this.located.path }))
      const tag = `[${this.opts.name}]`
      child.stdout?.on('data', (b) => process.stdout.write(prefixLines(tag, b)))
      child.stderr?.on('data', (b) => process.stderr.write(prefixLines(tag, b)))
      child.once('exit', (code, signal) => this.onExit(child, code, signal))
      await this.waitReady(child)
      this.state = 'ready'
      this.lastError = ''
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
      this.state = 'failed'
      this.readyPromise = null
      throw e
    }
  }

  private async waitReady(child: ChildProcess): Promise<void> {
    const deadline = Date.now() + (this.opts.readyTimeoutMs ?? 20_000)
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${this.opts.name} 启动后立即退出（${child.exitCode ?? child.signalCode}）`)
      try {
        const res = await fetch(...this.target(this.opts.healthPath, {}))
        if (res.ok) return
      } catch {
        // 套接字还没建好
      }
      await sleep(100)
    }
    throw new Error(`${this.opts.name} 在 ${this.opts.readyTimeoutMs ?? 20_000} ms 内没有就绪`)
  }

  /**
   * 上一个后端被强杀时留下的子进程：按 pid 文件找到它，确认 /proc/<pid>/exe 就是这个随包程序
   * （防止 pid 被别的进程复用时误杀），先 SIGTERM，3 秒后还在就 SIGKILL。
   */
  private async reapOrphan(exe: string): Promise<void> {
    let rec: { pid?: number; exe?: string }
    try {
      rec = JSON.parse(readFileSync(this.pidFile, 'utf8'))
    } catch {
      return // 没有 pid 文件
    }
    const pid = rec.pid
    if (!pid || pid === this.child?.pid) return
    let running: string
    try {
      running = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '') // 程序文件被重新构建替换后会带这个后缀
    } catch {
      rmSync(this.pidFile, { force: true }) // 进程已经不在了
      return
    }
    if (running !== exe && running !== rec.exe) {
      rmSync(this.pidFile, { force: true }) // pid 已被别的程序复用，不动它
      return
    }
    console.error(`[sidecar] 发现上次遗留的 ${this.opts.name}（pid ${pid}），先结束它`)
    try { process.kill(pid, 'SIGTERM') } catch {}
    for (let i = 0; i < 30; i++) {
      try { process.kill(pid, 0) } catch { break }
      await sleep(100)
    }
    try { process.kill(pid, 'SIGKILL') } catch {}
    rmSync(this.pidFile, { force: true })
    this.reaped = `pid ${pid}`
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null) {
    if (child !== this.child) return
    this.child = null
    rmSync(this.pidFile, { force: true })
    this.readyPromise = null
    if (this.stopping) { this.state = 'stopped'; return }
    this.lastError = `${this.opts.name} 意外退出（code=${code} signal=${signal}）`
    console.error(`[sidecar] ${this.lastError}`)
    const now = Date.now()
    this.restarts = this.restarts.filter((t) => now - t < 60_000)
    if (this.restarts.length >= (this.opts.maxRestartsPerMinute ?? 4)) { this.state = 'failed'; return }
    this.restarts.push(now)
    this.state = 'restarting'
    setTimeout(() => this.start().catch(() => {}), 500 * this.restarts.length)
  }

  /** 结束服务：先 SIGTERM，3 秒后还在就 SIGKILL；清掉套接字文件。可重复调用。 */
  stop() {
    this.stopping = true
    const child = this.child
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      const t = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 3000)
      t.unref?.()
    }
    try { rmSync(this.socket, { force: true }) } catch {}
    this.state = 'stopped'
  }

  status() {
    return {
      name: this.opts.name,
      state: this.state,
      pid: this.child?.pid ?? null,
      layout: this.located?.layout ?? null,
      path: this.located?.path ?? null,
      endpoint: this.endpoint,
      dataDir: this.dataDir,
      restartsLastMinute: this.restarts.length,
      reapedOrphan: this.reaped,
      lastError: this.lastError || null,
    }
  }

  /** 按当前监听方式给出 fetch 的地址和选项。 */
  private target(pathAndQuery: string, init: RequestInit): [string, RequestInit] {
    const ep = this.endpoint
    if (ep?.kind === 'tcp') return [`http://${ep.host}:${ep.port}${pathAndQuery}`, init]
    return [`http://localhost${pathAndQuery}`, { ...init, unix: this.socket } as RequestInit]
  }

  /** 把页面的请求原样转给服务；path 不传时用原路径。服务没就绪时回 503 和原因。 */
  async proxy(req: Request, path?: string): Promise<Response> {
    try {
      await this.start()
    } catch {
      return unavailable(this.opts.name, this.lastError)
    }
    const url = new URL(req.url)
    const headers = new Headers(req.headers)
    headers.delete('accept-encoding') // 让服务回不压缩的内容，避免转发时重复解压
    headers.delete('host')
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    try {
      const res = await fetch(...this.target(`${path ?? url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: hasBody ? req.body : undefined,
        redirect: 'manual',
        signal: req.signal,
      }))
      const out = new Headers(res.headers)
      out.delete('content-encoding')
      out.delete('content-length')
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
    } catch (e) {
      return unavailable(this.opts.name, e instanceof Error ? e.message : String(e))
    }
  }
}

function prefixLines(tag: string, chunk: Buffer): string {
  return chunk.toString().split('\n').filter(Boolean).map((l) => `${tag} ${l}\n`).join('')
}

function unavailable(name: string, reason: string): Response {
  const body = `<!doctype html><meta charset="utf-8"><title>${name} 暂不可用</title>` +
    `<main><h1>${name} 服务没有启动成功</h1><p role="alert">${escapeHtml(reason || '原因未知')}</p>` +
    `<p>关掉窗口重新打开应用会再试一次。</p></main>`
  return new Response(body, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '2' } })
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}
