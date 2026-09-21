# =============================================================================
# tools/make-release.ps1 —— 生成发布包校验清单 + 打包
# -----------------------------------------------------------------------------
# 为什么要有这个脚本:
#   发布包是手工同步出来的,最容易出的错是"改了源版本忘了同步发布包",
#   或者"改了文件忘了更新校验清单"。手工做这些事迟早会漏。
#   把这个流程固定成脚本,每次发布只跑一条命令。
#
# 用法(在项目根目录):
#   pwsh tools/make-release.ps1 -Version 1.2
#
# 它会做五件事:
#   1. 校验版本号在 manifest / content.js / 目录名之间一致;
#   2. 重新生成 SHA256 校验清单;
#   3. 重新打包 zip;
#   4. 解压到临时目录并运行 verify.mjs 自检。
# =============================================================================

param(
  [Parameter(Mandatory = $true)]
  [string]$Version
)

$ErrorActionPreference = 'Stop'
$root = "release\dsh-autoplay-v$Version"
$zip = "release\dsh-autoplay-v$Version.zip"

Write-Host "=== 发布包:$root ===" -ForegroundColor Cyan

# ---------- 0. 先把源码同步进发布包(必须有这一步) ----------
# 真实踩坑(v2.8):脚本原来只做"校验 + 打包",扩展文件靠手工复制。
# 于是"改完源码又改了一次,但忘了重新复制"时,打出来的包里是**旧代码** ——
# 而版本号检查照样通过(manifest 没变),只有 test-release.mjs 的长度比对才抓得到。
# 这类"改了源忘了同步发布包"正是本项目文档里反复强调的老问题,
# 因此把复制本身交给脚本:只要跑这一条命令,包里的代码必然是最新的。
$srcExt = 'apps\extension'
if (-not (Test-Path "$srcExt\manifest.json")) {
  Write-Host "✗ 找不到 $srcExt\manifest.json —— 请确认在项目根目录运行" -ForegroundColor Red
  exit 1
}
New-Item -ItemType Directory -Force -Path "$root\extension\icons" | Out-Null
Copy-Item "$srcExt\manifest.json" "$root\extension\" -Force
Copy-Item "$srcExt\background.js" "$root\extension\" -Force
Copy-Item "$srcExt\content.js"    "$root\extension\" -Force
Copy-Item "$srcExt\popup.html"    "$root\extension\" -Force
Copy-Item "$srcExt\icons\*.png"   "$root\extension\icons\" -Force

# 顺带刷新"固定加载路径" release\current\extension。
# 为什么在这里做:那是**浏览器实际加载的目录**,它要是落后一个版本,
# 用户在 chrome://extensions 里点重新加载也只会拿到旧代码 ——
# 文档 10.4.1 记录过一次这样的事故(表现为"扩展完全不生效",而且不报错)。
# 统一由这条命令刷新,就不会出现"版本化包是新的、加载路径是旧的"。
$cur = 'release\current\extension'
New-Item -ItemType Directory -Force -Path "$cur\icons" | Out-Null
Copy-Item "$srcExt\manifest.json" "$cur\" -Force
Copy-Item "$srcExt\background.js" "$cur\" -Force
Copy-Item "$srcExt\content.js"    "$cur\" -Force
Copy-Item "$srcExt\popup.html"    "$cur\" -Force
Copy-Item "$srcExt\icons\*.png"   "$cur\icons\" -Force

$newest = (Get-Item "$srcExt\content.js").LastWriteTime
Write-Host ("  ✓ 已同步扩展文件(源码 content.js 修改时间 {0:yyyy-MM-dd HH:mm:ss})" -f $newest) -ForegroundColor Green
Write-Host "  ✓ 已同时刷新固定加载路径 release\current\extension" -ForegroundColor Green

# ---------- 1. 版本号一致性 ----------
Write-Host "`n[1/5] 校验版本号一致性" -ForegroundColor Cyan
$mf = Get-Content "$root\extension\manifest.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$cj = Get-Content "$root\extension\content.js" -Raw -Encoding UTF8
$codeVer = [regex]::Match($cj, "EXT_VERSION\s*=\s*'v([\d.]+)'").Groups[1].Value

$manifestShort = ($mf.version -split '\.')[0..1] -join '.'
$ok = $true
if ($manifestShort -ne $Version) { Write-Host "  ✗ manifest 版本 $($mf.version) 与目标 $Version 不符" -ForegroundColor Red; $ok = $false }
else { Write-Host "  ✓ manifest = $($mf.version)" -ForegroundColor Green }
if ($codeVer -ne $Version) { Write-Host "  ✗ content.js 版本 v$codeVer 与目标 $Version 不符" -ForegroundColor Red; $ok = $false }
else { Write-Host "  ✓ content.js = v$codeVer" -ForegroundColor Green }
if (-not $ok) { Write-Host "`n版本号不一致,已中止。" -ForegroundColor Red; exit 1 }

# ---------- 2. 生成校验清单 ----------
Write-Host "`n[2/5] 生成 SHA256 校验清单" -ForegroundColor Cyan
$L = @()
$L += "网课自动播放(超星)· 发布包 v$Version —— 文件校验信息"
$L += ''
$L += '用途:确认文件在传输过程中没有被损坏或被篡改。'
$L += ''
$L += '校验方法一(推荐,需要 Node.js):'
$L += '    在本目录下运行:  node verify.mjs'
$L += '    输出「验证通过」即说明所有文件与作者发布时完全一致。'
$L += ''
$L += '校验方法二(不用装任何东西):'
$L += '    Windows PowerShell:  Get-FileHash <文件路径> -Algorithm SHA256'
$L += '    把结果与下方对应行对照,一致即说明文件完好。'
$L += ''
$L += ('=' * 78); $L += ''; $L += 'SHA256 校验值:'; $L += ''
Get-ChildItem -Recurse -File $root |
  Where-Object { $_.Name -ne '校验信息.txt' } |
  Sort-Object FullName |
  ForEach-Object {
    $rel = $_.FullName.Replace((Resolve-Path $root).Path + '\', '')
    $hash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
    $L += ('{0}  {1}' -f $hash, $rel)
  }
$L += ''; $L += ('=' * 78); $L += ''
$L += '关于各文件的作用(供有技术背景的人核对):'; $L += ''
$L += '  manifest.json  —— 扩展配置清单:声明权限、注入范围、名称版本。'
$L += '                    仅申请 storage / alarms / notifications / tabs,'
$L += '                    以及 chaoxing.com 的访问权限,没有其它任何权限。'
$L += '  content.js     —— 全部业务逻辑:找视频、设倍速、可选静音、切下一节、处理任务点弹窗。'
$L += '                    不含任何网络请求代码。'
$L += '  background.js  —— 后台协调:转发开关指令、发起系统通知。同样无网络请求。'
$L += '  popup.html     —— 点击扩展图标弹出的小面板(纯本地界面)。'
$L += ''
$L += '自行确认"不上传数据"的方法:'
$L += '  用记事本打开 content.js 与 background.js,搜索:'
$L += '      fetch(        XMLHttpRequest        sendBeacon        axios'
$L += '  正常情况下应当一处都搜不到 —— 即代码不会向任何服务器发送数据。'
[System.IO.File]::WriteAllText("$root\校验信息.txt", ($L -join "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
Write-Host "  ✓ 已写入 校验信息.txt" -ForegroundColor Green

# ---------- 3. 打包 ----------
Write-Host "`n[3/5] 打包" -ForegroundColor Cyan
Remove-Item $zip -ErrorAction SilentlyContinue
Compress-Archive -Path $root -DestinationPath $zip -CompressionLevel Optimal
$z = Get-Item $zip
Write-Host ("  ✓ {0}  ({1:N0} 字节)" -f $z.Name, $z.Length) -ForegroundColor Green

# ---------- 3.5 生成压缩包自身的校验值 ----------
# 为什么需要这一步:包内的 `校验信息.txt` 只有**解压之后**才能用。
# 接收方拿到的是一个 zip,得先能确认"这个 zip 本身没坏、没被人替换过",
# 否则后面所有校验都建立在不可信的输入上。
Write-Host "`n[4/5] 生成压缩包校验文件" -ForegroundColor Cyan
$zipHash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
$zipName = Split-Path $zip -Leaf
# 放在 zip **旁边**(release 目录里),而不是当前工作目录 ——
# 接收方拿到的就是这两个文件,不该散落在工程根目录
$hashFile = "$zip.sha256.txt"
[System.IO.File]::WriteAllText($hashFile, ("$zipHash  $zipName`r`n"), (New-Object System.Text.UTF8Encoding($false)))
Write-Host "  ✓ $zipName.sha256.txt" -ForegroundColor Green
Write-Host "    $zipHash" -ForegroundColor Gray

# ---------- 4. 解压自检 ----------
Write-Host "`n[5/5] 解压并运行校验工具自检" -ForegroundColor Cyan
$tmp = Join-Path $env:TEMP ("dsh-release-check-" + (Get-Random))
Expand-Archive -Path $zip -DestinationPath $tmp -Force
$r = & node "$tmp\dsh-autoplay-v$Version\verify.mjs" "$tmp\dsh-autoplay-v$Version" 2>&1
$r | Select-Object -Last 5 | ForEach-Object { "  $_" }
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue

if ($r -match '验证通过') {
  Write-Host "`n发布包已就绪:$zip" -ForegroundColor Green
} else {
  Write-Host "`n⚠ 自检未通过,请检查上面的输出" -ForegroundColor Red
  exit 1
}
