// memos for Dopame OS 的后端入口：只做路由。
// - memos 自己的接口（/api、/file、/memos.api.*、/healthz ……）原样转给随包的 memos 进程；
// - 其余页面路由（/、/explore、/memos/xxx ……）返回包内本地的入口页 memos-shell.html。
//   运行时只执行包内本地文件里的 JS 模块，所以前端产物在 public/ 里随包，入口页也由这里给。
// 随包程序在哪里由 server/bundled.ts 决定；进程、就绪、重启、转发由 server/sidecar.ts 负责。
import { readFileSync } from 'node:fs'
import { webFile } from './server/bundled'
import { Sidecar } from './server/sidecar'

const memos = new Sidecar({
  name: 'memos',
  program: 'memos',
  dataSubdir: 'memos',
  // 数据、配置都放在应用数据目录；默认的 /etc/memos/config 不读
  args: ({ dataDir }) => ['--data', dataDir, '--config-dir', `${dataDir}/config`],
  listen: {
    unix: (socket) => ['--unix-sock', socket],
    tcp: (host, port) => ['--addr', host, '--port', String(port)],
  },
  healthPath: '/healthz',
})
memos.start().catch((e) => console.error('[memos] 启动失败：', e.message))

/** memos 服务端自己处理的路径前缀（见 upstream/server/frontend/frontend.go 的 shouldSkipFrontendStatic 和各 mux.Handle）。 */
const MEMOS_PREFIXES = ['/api', '/file', '/memos.api', '/.well-known', '/healthz', '/robots.txt', '/sitemap.xml', '/mcp']

export function isMemosRoute(path: string): boolean {
  return MEMOS_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}.`))
}

let shell: string | null = null
function shellHtml(): string {
  // 构建产物不变，读一次即可
  shell ??= readFileSync(webFile('memos-shell.html'), 'utf8')
  return shell
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/_dopame/status') return Response.json(memos.status())
    if (isMemosRoute(url.pathname)) return memos.proxy(request)
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('not found', { status: 404 })
    try {
      return new Response(request.method === 'HEAD' ? null : shellHtml(), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache, no-store, must-revalidate' },
      })
    } catch (e) {
      return new Response(`入口页缺失：${e instanceof Error ? e.message : e}`, { status: 500 })
    }
  },
}
