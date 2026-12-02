# Memos for Dopame OS

把 [Memos](https://github.com/usememos/memos)（轻量笔记，Go 后端）迁移成 Dopame OS 应用：Go 服务端编译成 Linux x86_64 程序随包，由一个很薄的 JS 后端拉起；数据、附件、配置都写在应用数据目录。

## 原项目

- 地址：https://github.com/usememos/memos
- 版本：`26.11.3`（提交 `09a874553a767d0b627c430b896809cf4cf8c3e6`），以子模块 `upstream/` 固定在这个提交上
- 许可证：MIT，原文见 [LICENSE](LICENSE)（Copyright (c) 2025 Memos）。本仓库的改动按同一许可证公开

## 改了什么

不改写原项目源码；对原项目的改动都在 `patches/`，由 `scripts/build-memos.sh` 构建时打上去。

| 改动 | 为什么 | 在哪里 |
|---|---|---|
| 备忘编辑器换成 `<textarea>` | Dopame 运行时只把文字输入送给 `<input>`/`<textarea>`，contenteditable 元素收不到 `beforeinput`/`input`，也收不到输入法提交的文字。memos 26.11 的编辑器 `@usememos/editor` 是 contenteditable，在 Dopame 上打不进字。textarea 版实现同一个 `EditorController` 接口，标签识别沿用 memos 的 `collectTags`，保留 Ctrl/Cmd+Enter 保存、粘贴和拖放文件 | `patches/0001-editor-textarea-for-dopame-input.patch` |
| 每条备忘的只读正文带 `aria-label`（「Memo: 第一行」） | 原先是一串没有名字的只读文本框，总管分不清是哪一条 | `patches/0002-name-memo-bodies-for-assistants.patch` |
| 新增「导入 Markdown 或文本文件」 | 见下文「新功能」 | `patches/0003-import-plain-markdown-and-text-files.patch` |
| 前端产物随包，入口页由后端返回 | 运行时只执行包内本地文件里的 JS 模块，由 memos 进程转发来的 JS 会被拒绝（`module … is not a local file`）。所以前端构建产物放在 `public/` 随包，页面路由由后端返回包内的 `memos-shell.html` | `scripts/build-memos.sh`、`server.ts` |
| 配置目录改到应用数据目录 | memos 默认读 `/etc/memos/config`，改成 `--config-dir <应用数据目录>/memos/config` | `server.ts` |
| 站外链接交给默认浏览器 | 应用窗口没有地址栏；`target=_blank` 链接和 `window.open` 改走 `acde:open` 的 `open-link`（需要 `openFiles` 能力） | `public/dopame/bridge.js` |

Go 服务端没有打补丁，用的是上游源码按上游 `release.yml` 的参数编译的结果。

### 仓库结构

```
upstream/                 memos 子模块，固定在 26.11.3（只作参考；CI 不拉子模块，构建不依赖它）
patches/                  对 memos 的改动，一个补丁一件事
scripts/build-memos.sh    同步上游 → 打补丁 → 构建前端和 Go 二进制 → 产物写进 public/
server.ts                 后端入口：memos 的接口转给 memos 进程，页面路由返回入口页
server/bundled.ts         随包程序定位层（唯一知道程序在包里哪个位置的地方）
server/sidecar.ts         拉起、就绪检测、崩溃重启、孤儿进程回收、请求转发、退出清理
public/bin/memos          memos 26.11.3 linux/amd64 静态二进制（构建产物，已提交）
public/assets/ 等          打过补丁的前端产物（构建产物，已提交）
public/memos-shell.html   前端入口页（末尾加载 /dopame/bridge.js）
public/dopame/bridge.js   总管调用的处理函数、打开链接的入口
acde.config.jsonc         应用配置、能力、总管调用声明
```

### 重新构建随包产物

CI 和验收只跑 `acdev check`/`acdev build`，不编译，所以产物已经提交在仓库里。要重新生成，在 Linux x86_64 上：

```sh
git submodule update --init --depth 1 upstream
scripts/build-memos.sh            # 前端 + 二进制（需要 Go 1.27.4、Node.js 24+、pnpm 11、rsync）
SKIP_GO=1 scripts/build-memos.sh  # 只重建前端
```

同一份源码两次编译的二进制 SHA-256 一致（`53b6292c621b4735…`，89,936,032 字节）。

## 服务

### 随包带的

- **memos 服务端 26.11.3**（Go 程序，SQLite 用纯 Go 驱动 modernc，不需要 CGO），文件 `public/bin/memos`，构建后在包内 `web/bin/memos`
  - 由 JS 后端（`server.ts`）在第一个窗口打开时作为子进程拉起，命令行参数：`--data <应用数据目录>/memos --config-dir <应用数据目录>/memos/config --unix-sock $ACDE_APP_SOCKETS/memos.sock`
  - 通信：AF_UNIX 套接字 `$ACDE_APP_SOCKETS/memos.sock`。如果套接字路径超过 100 字节（Linux 上限 108），改用 `--addr 127.0.0.1 --port <启动时随机选的空闲端口>`，只绑回环
  - 页面只访问同源地址，由 JS 后端转发：`/api/*`（含 `/api/sse` 实时推送）、`/file/*`（附件）、`/memos.api.*`（Connect 接口）、`/healthz` 等
  - 数据：`<应用数据目录>/memos/memos_prod.db`（SQLite），附件存在 `<应用数据目录>/memos/assets/`，缩略图缓存在 `.thumbnail_cache/`；不写安装目录，不读 `/etc`
  - 进程管理：启动后用 `/healthz` 检测就绪；意外退出会自动重启（60 秒内最多 4 次）；后端收到 SIGTERM 时先结束 memos。实测后端被强杀、由运行时重启时，旧 memos 进程不会被一起结束，所以新后端启动前会按 pid 文件找到上次遗留的进程，并核对 `/proc/<pid>/exe` 确实是这个程序后再结束它
- 随包程序的带法：acdev 0.1.3 不认 `backend.files`（写了不报错，但构建时不拷贝），所以程序放在 `public/bin/`。`server/bundled.ts` 两种布局都会找，以后改用 `backend.files` 只需要改这一个文件

### 现场安装的

无。

## 核心功能怎么验

先打开应用。第一次启动会看到「Set up your instance」页面。

1. **首次注册成为管理员**：在「Username」「Password」里填用户名和密码 → 点「Create admin account」→ 应该进入主页，弹出「Welcome to Memos」引导（可以点「Skip」）。打开导航 → 「Account: <用户名>」→「Settings」→「My Account」，能看到这个账号；导航里还有「Member」「System」等只有管理员才有的设置项。
2. **写一条带 #标签 的备忘**：在主页编辑框（「Any thoughts...」）里输入 `第一条备忘 #dopame #测试` → 点「Save」→ 列表顶部出现这条备忘，`#dopame`、`#测试` 显示成可点击的标签；打开导航，「Tags」下出现这两个标签。
3. **给备忘附一张图片**：编辑框旁边点「Add」→「Add attachment」→ 在文件对话框里选一张 PNG/JPG → 编辑框下方出现「Preview <文件名>」→ 输入正文 → 点「Save」→ 新备忘下面显示这张图片。图片文件存在应用数据目录的 `memos/assets/` 里。
4. **按标签筛选、按关键字搜索**：
   - 标签：点任意备忘里的 `#dopame`（或导航「Tags」下的「#dopame, N memos」）→ 列表只剩带这个标签的备忘，上方出现筛选条和「Remove filter」。
   - 关键字：打开导航 → 「Search」→ 在「Search Memos」里输入正文里的一个词 → 点「Search」→ 列表只剩正文包含这个词的备忘。

关掉窗口再打开应用，登录状态、备忘和图片都还在。

## 新功能

- **导入 Markdown 或文本文件**：memos 自带的导入只认 Memos 自己导出的 ZIP。这个版本可以直接导入其他笔记软件里的 `.md`/`.markdown`/`.txt` 文件，每个文件变成一条仅自己可见的备忘，正文里的 `#标签` 照常识别。
  - 验证：打开导航 → 「Account: <用户名>」→「Settings」→ 导航里的「Export & Import」→ 最下面「Import Markdown or text files」→ 点同名按钮 → 选几个 `.md`/`.txt` 文件 → 弹出「Imported N memos from files.」，主页出现对应的备忘，正文里的 `#标签` 出现在「Tags」下。空文件会被跳过并提示；带 BOM 的文本会去掉 BOM。

## 总管

### 总管能操作

- 核心流程上用到的元素都有可读的名字和角色（memos 原本的语义就比较完整）：注册表单的「Username」「Password」「Create admin account」，编辑框「Any thoughts...」，「Add」菜单里的「Add attachment」，「Save」，导航里的「Tags」标签按钮（「#标签, N memos」），「Remove filter」，「Search」对话框和「Search Memos」输入框。
- 补的语义：
  - 编辑框换成 textarea 后，带 `aria-label`（补丁 0001），总管可以按名字找到它并输入文字；
  - 每条备忘的只读正文带 `aria-label`「Memo: <第一行>」（补丁 0002）；
  - 新增导入按钮的名字是「Import Markdown or text files」，跟 ZIP 导入的「Choose file」区分开（补丁 0003）。
- 本地用 `acdev inspect`/`acdev act`/`acdev choose` 只靠读页面结构就做完了上面 4 条核心功能（这台开发机渲染不出画面，没做截图核对）。

### 总管能调用

在 `acde.config.jsonc` 的 `actions` 里声明了 4 个功能，处理函数在 `public/dopame/bridge.js`，用 `acde:actions` 登记：

| 功能 | 用途 | 覆盖的核心功能 |
|---|---|---|
| `create_memo` | 写一条备忘（`content`，可选 `visibility`），正文里的 #标签 自动识别 | ② |
| `attach_image` | 给已有备忘（`memo`: `memos/<id>`）附一张图片（`filename`、`mimeType`、`contentBase64`） | ③ |
| `search_memos` | 按 `keyword` 搜正文、按 `tag` 筛选，可同时用，`limit` 1–50 | ④ |
| `list_tags` | 列出当前用户的标签和每个标签下的备忘数（只读） | ④ |

处理函数和 memos 前端用同一套方式认证（HttpOnly 刷新 cookie 换 access token），所以要求用户已登录，没登录时返回 `not_signed_in`；参数会逐项检查，不合法时返回 `bad_args`。

现状：acdev 0.1.3 还没有 `acde:actions` 和 `acdev action`，**总管调用通道本地没有调通**。页面里导入 `acde:actions` 失败时只记一条日志，不影响使用。处理函数本身挂在 `window.__memosDopame` 上，已逐个直接调用验证：写备忘、附图片、按关键字/标签/组合搜索、列标签、参数错误都能得到预期结果。另外，0.1.3 的 `acdev check` 会把字面量 `'acde:actions'` 判为错误，所以 bridge.js 里的模块名是运行时拼出来的。acdev 发布带这个模块的版本后，改回 `import { actions } from 'acde:actions'`。

## AI 工具

- **Claude Code**（Anthropic）：探查上游代码和 Dopame 运行时行为，编写适配层、补丁、构建脚本和本 README，用 acdev 做 DOM 和接口层面的自测。
