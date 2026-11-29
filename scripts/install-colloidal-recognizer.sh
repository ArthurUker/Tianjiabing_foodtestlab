#!/usr/bin/env bash
# 生成新的服务端识别运行目录（胶体金 v5），无端口、无数据库访问。
# 用法： bash scripts/install-colloidal-recognizer.sh /absolute/path/to/new-runtime
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${1:-}"
PY="${PYTHON_BIN:-python3}"
if [[ "$TARGET" != /* || -e "$TARGET" || -L "$TARGET" ]]; then
  echo '请指定尚不存在的绝对路径作为安装目录；不就地覆盖正在使用的运行时。' >&2
  exit 1
fi
if [[ ! -f "$ROOT/scripts/sync-colloidal-runtime.py" ]]; then
  echo '缺少运行时导出工具 scripts/sync-colloidal-runtime.py，请同步完整发布源码。' >&2
  exit 1
fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "==> 目标目录: $TARGET"
mkdir -p "$TARGET"/{core/lab,site-packages}

echo "==> 下载固定版本依赖（与浏览器版一致）"
# 版本在此固定；升级算法需同时更新 core.json 与这些版本，并重新验收。
fetch() {
  local name="$1" version="$2" flavor="$3"
  local url
  url="$("$PY" - "$name" "$version" "$flavor" <<'PY'
import json, sys, urllib.request
name, version, flavor = sys.argv[1:4]
data = json.load(urllib.request.urlopen(f"https://pypi.org/pypi/{name}/{version}/json", timeout=60))
for item in data["urls"]:
    f = item["filename"]
    if "manylinux" in f and "x86_64" in f and (flavor in f) and f.endswith(".whl"):
        print(item["url"]); break
PY
)"
  [ -n "$url" ] || { echo "找不到 $name $version 的 manylinux wheel"; exit 1; }
  curl -fsSL --retry 3 "$url" -o "$WORK/$name.whl"
  unzip -oq "$WORK/$name.whl" -d "$TARGET/site-packages"
  echo "    $name $version"
}

fetch numpy 2.2.5 cp310
fetch scipy 1.14.1 cp310
fetch pillow 11.3.0 cp310
fetch opencv-python-headless 4.11.0.86 abi3

echo "==> 展开固定提交的识别核心"
"$PY" "$ROOT/scripts/sync-colloidal-runtime.py" --target "$TARGET"

if [[ "$EUID" -eq 0 ]] && id foodsentinel >/dev/null 2>&1; then
  chown -R foodsentinel:foodsentinel "$TARGET"
fi
chmod -R a+rX "$TARGET"

echo "==> 冒烟测试"
echo '{"id":"install-smoke","op":"ping"}' | COLLOIDAL_RECOGNIZER_HOME="$TARGET" NODE_ENV=production "$PY" -s -B "$TARGET/worker.py" |
  "$PY" -c 'import json, sys
rows = [json.loads(line) for line in sys.stdin if line.strip()]
if not any(row.get("ready") is True for row in rows) or not any(row.get("id") == "install-smoke" and row.get("pong") is True for row in rows):
    sys.exit("Worker 未通过 ready/pong 验证")
print(json.dumps(rows, ensure_ascii=False))'
echo "==> 完成。服务端环境变量：COLLOIDAL_RECOGNIZER_HOME=$TARGET"
