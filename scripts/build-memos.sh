#!/bin/sh
# 从 upstream/（memos 子模块，固定在发布标签）构建随包产物，写进 public/：
#   public/bin/memos          Linux x86_64 静态二进制（参数照抄上游 .github/workflows/release.yml）
#   public/assets/ 等          前端产物（运行时只执行包内本地文件里的 JS 模块，所以前端必须随包）
#   public/memos-shell.html   前端入口页，后端对所有页面路由返回它；末尾注入 /dopame/bridge.js
#
# CI 不拉子模块、不编译；这个脚本在开发机上跑，产物提交进仓库。
# 需要：git、rsync、Go（版本见 upstream/go.mod）、Node.js 24+、pnpm 11。
# 用法：scripts/build-memos.sh           前端 + 二进制
#       SKIP_GO=1 scripts/build-memos.sh 只重建前端（二进制不变）
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
UPSTREAM=$ROOT/upstream
WORK=$ROOT/.build/memos-src
VERSION=26.11.3

[ -f "$UPSTREAM/go.mod" ] || git -C "$ROOT" submodule update --init --depth 1 upstream
COMMIT=$(git -C "$UPSTREAM" rev-parse HEAD)
TAG=$(git -C "$UPSTREAM" describe --tags --exact-match 2>/dev/null || echo "?")
[ "$TAG" = "$VERSION" ] || { echo "upstream 不在 $VERSION（现在是 $TAG $COMMIT）" >&2; exit 1; }

echo "==> 同步 upstream $VERSION ($COMMIT) 到 $WORK"
mkdir -p "$WORK"
# --delete 让上次打过补丁的文件恢复原样；node_modules 和 Go 缓存保留以加快重建
rsync -a --delete --exclude .git --exclude web/node_modules --exclude 'server/frontend/dist/*' "$UPSTREAM/" "$WORK/"
cp "$UPSTREAM/server/frontend/dist/index.html" "$WORK/server/frontend/dist/index.html"

for p in "$ROOT"/patches/*.patch; do
  [ -e "$p" ] || continue
  echo "==> 打补丁 $(basename "$p")"
  (cd "$WORK" && git apply --whitespace=nowarn "$p")
done

echo "==> 前端"
(cd "$WORK/web" && pnpm install --frozen-lockfile && NODE_OPTIONS=--max-old-space-size=2048 pnpm release)

if [ "${SKIP_GO:-0}" != 1 ]; then
  echo "==> Go（linux/amd64，静态）"
  mkdir -p "$ROOT/public/bin"
  (cd "$WORK" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath \
    -ldflags="-s -w -X github.com/usememos/memos/internal/version.Version=$VERSION -X github.com/usememos/memos/internal/version.Commit=$COMMIT -extldflags '-static'" \
    -tags netgo,osusergo -o "$ROOT/public/bin/memos" ./cmd/memos)
  chmod 755 "$ROOT/public/bin/memos"
fi

echo "==> 拷贝前端产物到 public/"
DIST=$WORK/server/frontend/dist
rm -rf "$ROOT/public/assets"
rsync -a --exclude index.html "$DIST/" "$ROOT/public/"
# 入口页：原样加一行桥接脚本（总管调用的处理函数、打开外链的入口）
sed 's#</head>#  <script type="module" src="/dopame/bridge.js"></script>\n  </head>#' "$DIST/index.html" > "$ROOT/public/memos-shell.html"
grep -q '/dopame/bridge.js' "$ROOT/public/memos-shell.html"

echo "==> 完成"
ls -l "$ROOT/public/bin/memos" 2>/dev/null || true
du -sh "$ROOT/public/assets"
