// 随包程序定位层：整个后端里只有这个文件知道「随包程序放在包里的哪个位置」。
//
// 当前方案（public-bin）：程序放在工程的 public/bin/，acdev build 原样拷到包里的 web/bin/，执行位保留。
// 原因：acdev 0.1.3 不认 backend.files（写了不报错，但构建时不拷）。
// 以后改用 backend.files 时，程序构建后会在 backend/ 下，只需调整 LAYOUTS，调用方不用改。
import { accessSync, constants } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 构建后的后端入口所在目录。用 import.meta.url 推出，Bun 和 Node.js 都适用。 */
const ENTRY_DIR = dirname(fileURLToPath(import.meta.url))

/** 包的根目录：后端入口在 <包>/backend/...，往上找名为 backend 的那一层，取它的上一级。 */
function packageRoot(): string {
  let dir = ENTRY_DIR
  for (let i = 0; i < 6; i++) {
    if (basename(dir) === 'backend') return dirname(dir)
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return dirname(ENTRY_DIR)
}

export type Layout = { name: 'public-bin' | 'backend-files'; dir: string }

/** 按顺序查找的位置。换方案只改这里。 */
export const LAYOUTS: Layout[] = [
  { name: 'public-bin', dir: join(packageRoot(), 'web', 'bin') },
  { name: 'backend-files', dir: join(packageRoot(), 'backend', 'bin') },
]

export type Located = { path: string; layout: Layout['name'] }

/** 包里网页目录（工程 public/ 构建后所在）下的一个文件的绝对路径。 */
export function webFile(rel: string): string {
  return join(packageRoot(), 'web', rel)
}

/** 找到一个随包程序的绝对路径；找不到或不可执行时抛错，错误里列出找过的位置。 */
export function locateBundled(program: string): Located {
  const tried: string[] = []
  for (const layout of LAYOUTS) {
    const path = join(layout.dir, program)
    tried.push(path)
    try {
      accessSync(path, constants.X_OK)
      return { path, layout: layout.name }
    } catch {
      // 继续找下一个位置
    }
  }
  throw new Error(`随包程序 ${program} 不存在或不可执行，找过：${tried.join('，')}`)
}
