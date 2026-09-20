# =============================================================================
# tools/sync-current.ps1 —— 把最新扩展同步到固定路径 release\current\extension
# -----------------------------------------------------------------------------
# 为什么需要固定路径:
#   真实事故:用户按"发布包目录"加载扩展(release\dsh-autoplay-v1.3\extension),
#   而下一次升版本时旧目录被删除 → Chrome 里的扩展指向不存在的路径 →
#   **content script 完全不注入**,表现为"程序不运行、面板消失"。
#   排查了很久才想到是"加载路径被删了"。
#
#   解决办法:提供一个**路径永远不变**的目录 release\current\extension,
#   用户加载它,升级时只更新内容、不改路径,因此永远不会失效。
#
# 用法(在项目根目录):
#   powershell -ExecutionPolicy Bypass -File tools/sync-current.ps1
# =============================================================================

$ErrorActionPreference = 'Stop'
$src = 'apps\extension'
$dst = 'release\current\extension'

Write-Host '=== 同步到固定路径 release\current\extension ===' -ForegroundColor Cyan

if (-not (Test-Path "$src\manifest.json")) {
  Write-Host "✗ 找不到 $src\manifest.json" -ForegroundColor Red
  exit 1
}

# 只清理并重建 extension 子目录,保留 current 目录本身
if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
New-Item -ItemType Directory -Force -Path "$dst\icons" | Out-Null

Copy-Item "$src\manifest.json" "$dst\" -Force
Copy-Item "$src\background.js" "$dst\" -Force
Copy-Item "$src\content.js"    "$dst\" -Force
Copy-Item "$src\popup.html"    "$dst\" -Force
Copy-Item "$src\icons\*.png"   "$dst\icons\" -Force

# 版本号核对,避免同步出错版本
$mf = Get-Content "$dst\manifest.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$cj = Get-Content "$dst\content.js" -Raw -Encoding UTF8
$codeVer = [regex]::Match($cj, "EXT_VERSION\s*=\s*'v([\d.]+)'").Groups[1].Value
Write-Host "  manifest = $($mf.version)" -ForegroundColor Green
Write-Host "  content.js = v$codeVer" -ForegroundColor Green

# 放一份简短说明,免得以后忘记该加载哪个目录
$readme = @"
# 这个目录的扩展是"固定加载路径"

在 chrome://extensions 里加载本目录下的 extension 文件夹:

    $(Resolve-Path $dst)

## 为什么用这个目录

它的**路径永远不变**。升级时只替换里面的文件,路径不动 ——
因此浏览器里的扩展不会因为"目录被删除"而失效。

## 不要加载这些目录

    apps\extension                       开发用,随时会被改动
    release\dsh-autoplay-vX.X\extension  打包中间产物,升版本时会被删除
    release\dsh-autoplay-vX.X.zip         分发给别人的压缩包

## 升级步骤

1. 重新运行:  powershell -ExecutionPolicy Bypass -File tools/sync-current.ps1
2. chrome://extensions → 点扩展的 ↻ 重新加载
3. 关掉所有学习通标签页,重新打开

当前版本:manifest $($mf.version) / content.js v$codeVer
"@
[System.IO.File]::WriteAllText('release\current\README-先看这个.md', $readme, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ''
Write-Host '完成。请在 chrome://extensions 加载:' -ForegroundColor Cyan
Write-Host ('  ' + (Resolve-Path $dst)) -ForegroundColor Yellow
