#!/usr/bin/env bash
# carryIn 预检八方向复跑（`docs/26` §十五 / §十六）。
#
# 为什么要有它：carryIn 的判定分散在四个入口（自检 CLI、卡片预检、发车预检、落地
# 入口），单测守得住函数，守不住「真实仓库 + 真实 git 基线」上的结论。2026-12-09 那次
# 752 MB 白建检出就是「预检全绿、发车才炸」；这条脚本把八个方向固定成一次可复跑的
# 检查，任何一条不符就退出 1。
#
# 用法：`bash scripts/verify-carryin.sh`（先 `pnpm run build`：脚本跑的是 lib/ 里的
# 产物，不是 src —— 改完 src 不重建，测的就是上一版）。
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="$ROOT/lib/cli/guard-card-lint.js"
if [ ! -f "$CLI" ]; then
  echo "缺少 $CLI：先 pnpm run build（这条脚本测的是产物）" >&2
  exit 2
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/carryin-verify.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
SRC="$TMP/src"; REPO="$TMP/repo"; NOGIT="$TMP/nogit"; CARDS="$TMP/cards"
mkdir -p "$SRC" "$REPO/scripts" "$NOGIT" "$CARDS"

# The spelling-mismatch case only exists on a case-insensitive filesystem; on a
# case-sensitive Linux runner `verify-web.mjs` and `Verify-Web.mjs` are two files.
CASE_INSENSITIVE=0
: > "$REPO/.case-probe"
if [ -e "$REPO/.CASE-PROBE" ]; then CASE_INSENSITIVE=1; fi
rm -f "$REPO/.case-probe"

# ── 夹具：基线仓（main + release 两个分支）、来源目录、非 git 目录 ──
printf 'console.log("different")\n' > "$SRC/diff.mjs"
printf 'console.log("same")\n' > "$SRC/same.mjs"
printf '#!/usr/bin/env node\nconsole.log("probe ok")\n' > "$SRC/probe.mjs"

printf 'console.log("baseline")\n' > "$REPO/scripts/baseline.mjs"
printf 'console.log("same")\n' > "$REPO/scripts/same.mjs"
printf 'console.log("verify baseline")\n' > "$REPO/scripts/Verify-Web.mjs"
git -C "$REPO" init -q -b main
git -C "$REPO" config user.email verify@example.invalid
git -C "$REPO" config user.name verify
git -C "$REPO" add -A
git -C "$REPO" commit -qm base
git -C "$REPO" checkout -q -b release
printf 'console.log("branch only")\n' > "$REPO/scripts/branch-only.mjs"
git -C "$REPO" add -A
git -C "$REPO" commit -qm 'release adds branch-only'
git -C "$REPO" checkout -q main
cp -R "$REPO/scripts" "$NOGIT/scripts"

# ── 卡：marker 必须在围栏之外（fencedAfter 取 marker 之后的下一个围栏）；carryIn 只写在
#     ```action-card 的 JSON 里；场景矩阵第三列必须是可执行命令。 ──
cat > "$TMP/gen.cjs" <<'GEN'
const fs = require('fs')
const tmp = process.argv[2]
const F = '```'
function card(tasks) {
  const details = {
    firstTask: '读计划并建任务清单', goal: '验证 carryIn 预检', acceptance: '探针退出 0', discipline: '证据真实；不扩范围',
    tasks, probes: tasks.map(t => ({ taskId: t.id, command: 'node ' + t.carryIn[0].path })),
  }
  return [
    '# 交接卡', '', '## 四个字段', '', F + 'text',
    '首条任务：读计划并建任务清单', '目标：验证 carryIn 预检', '验收标准：探针退出 0', '执行纪律：证据真实；不扩范围',
    F, '', '## 任务表', '', F + 'text', '任务ID | 标题 | 验收 | scope',
    tasks.map(t => t.id + ' | ' + t.title + ' | 探针退出 0 | ' + t.carryIn[0].path).join('\n'),
    F, '', '## 探针（任务ID | 命令）', '', F + 'text', '任务ID | 命令',
    tasks.map(t => t.id + ' | node ' + t.carryIn[0].path).join('\n'),
    F, '', '## 产品场景矩阵', '', F + 'text', '类别 | 场景 | 探针或命令',
    '正常 | 引入后探针可跑 | node scripts/new.mjs',
    '异常 | 来源缺失 | node scripts/new.mjs',
    '兼容 | 基线已有同名文件 | node scripts/new.mjs',
    '交互 | 重复点击 | node scripts/new.mjs',
    F, '', F + 'action-card',
    JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: 'carryIn 最小验证', brief: '引入一个脚本并跑它', details }),
    F, ''].join('\n')
}
const src = tmp + '/src'
const one = (from, path) => ({ id: 'T1', title: '引入并运行脚本', acceptance: ['探针退出 0'], scope: [path], carryIn: [{ from, path }] })
const cases = {
  a: [one(src + '/probe.mjs', 'scripts/new.mjs')],
  b: [one(src + '/diff.mjs', 'scripts/baseline.mjs')],
  c: [one(src + '/same.mjs', 'scripts/same.mjs')],
  d: [{ id: 'T1', title: '引入并运行脚本', acceptance: ['探针退出 0'], scope: ['scripts/new.mjs'],
        carryIn: [{ from: src + '/probe.mjs', path: 'scripts/new.mjs' }, { from: src + '/diff.mjs', path: 'scripts/new.mjs' }] }],
  e: [one(src + '/diff.mjs', 'scripts/branch-only.mjs')],
  f: [one(src + '/diff.mjs', 'scripts/verify-web.mjs')],
  g: [one(src + '/diff.mjs', 'scripts/baseline.mjs')],
  h: [one(src + '/does-not-exist.mjs', 'scripts/new.mjs')],
}
for (const [name, tasks] of Object.entries(cases)) {
  fs.writeFileSync(tmp + '/cards/card-' + name + '.md', card(tasks))
}
// e0 与 e 同一张卡：只差 --base，用来证明「基线引用问错了对象」就是预检绿、发车红。
fs.copyFileSync(tmp + '/cards/card-e.md', tmp + '/cards/card-e0.md')
GEN
node "$TMP/gen.cjs" "$TMP"

pass=0; fail=0; rows=''
check() { # name want-exit want-substring root base
  local name=$1 want=$2 needle=$3 root=$4 base=$5 out code verdict
  out="$TMP/out-$name.json"
  if [ -n "$base" ]; then
    node "$CLI" --card "$CARDS/card-$name.md" --json --root "$root" --base "$base" > "$out" 2>&1
  else
    node "$CLI" --card "$CARDS/card-$name.md" --json --root "$root" > "$out" 2>&1
  fi
  code=$?
  verdict='ok'
  if [ "$code" != "$want" ]; then verdict="退出码 $code，期望 $want"; fi
  if [ "$verdict" = 'ok' ] && [ -n "$needle" ] && ! grep -qF "$needle" "$out"; then verdict="输出里没有「$needle」"; fi
  if [ "$verdict" = 'ok' ]; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
  printf '%-4s exit=%-2s %-6s %s\n' "$name" "$code" "$verdict" "${needle:-（不校验文案）}"
}

echo '── carryIn 预检八方向（真实 git 仓，跑 lib/ 产物）──'
check a  0 '发车后由 T1 引入'        "$REPO"  ''
check b  1 '在基线里已存在且内容不同' "$REPO"  ''
check c  0 ''                        "$REPO"  ''
check d  1 '引入两次'                "$REPO"  ''
check e  1 '在基线里已存在且内容不同' "$REPO"  'release'
check e0 0 ''                        "$REPO"  ''
if [ "$CASE_INSENSITIVE" -eq 1 ]; then
  check f  1 '基线里的拼写是'        "$REPO"  ''
else
  check f  0 ''                      "$REPO"  ''
fi
check g  1 '在基线里已存在且内容不同' "$NOGIT" ''
check h  1 '不存在或不可读'          "$REPO"  ''

echo
if [ "$fail" -ne 0 ]; then
  echo "✗ $fail 条不符（通过 $pass 条）" >&2
  exit 1
fi
echo "✓ $pass/9 全部符合判定表"
