# Arena Worker clean packaging script (new, independent of bin/package-portable.mjs).
# Whitelist-only staging assembly + desensitization scan + manifest + portable zip.
# Never copies .arena-gui (except the mihomo.exe binary into bundled\), mcp cache,
# *.bak*, screenshots, tmp/patch scripts, test/, or dev node_modules.
param(
  [string]$OutputDir = '',
  [string]$SourceRoot = '',
  [string]$CodeRoot = '',
  [string]$NodeExe = 'C:\Program Files\nodejs\node.exe',
  [string]$MihomoExe = '',
  [switch]$ScanOnly,
  [switch]$AllowScanWarnings,
  [switch]$SkipZip
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Get-ArenaFileSha256([string]$File) {
  $stream=[IO.File]::OpenRead([IO.Path]::GetFullPath($File))
  $sha=[Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-','').ToLowerInvariant() }
  finally { $sha.Dispose(); $stream.Dispose() }
}
$Root = if ($SourceRoot) { [IO.Path]::GetFullPath($SourceRoot) } else { Split-Path $PSScriptRoot -Parent }
if (-not $CodeRoot) { $CodeRoot = $Root }
$CodeRoot = [IO.Path]::GetFullPath($CodeRoot)
if (-not $OutputDir) { $OutputDir = Join-Path $Root 'dist' }
$OutputDir = [IO.Path]::GetFullPath($OutputDir)
if (-not $MihomoExe) { $MihomoExe = Join-Path $Root '.arena-gui\tools\mihomo.exe' }
$pkg = Get-Content (Join-Path $CodeRoot 'package.json') -Raw | ConvertFrom-Json
$Version = $pkg.version
$StageParent = Join-Path $OutputDir "staging-$Version"
$Stage = Join-Path $StageParent 'ArenaWorker'
$ZipPath = Join-Path $OutputDir "Arena-Worker-$Version-win-x64.zip"
$ReportPath = Join-Path $OutputDir 'package-report.txt'
$ScanPath = Join-Path $OutputDir 'desensitize-scan.txt'
$log = New-Object System.Collections.Generic.List[string]
function Log($m) { $log.Add($m); Write-Output $m }

# ---------- whitelist ----------
$DesktopFiles = @(
  'guide.html','ai-cursor.py','app.ico','arena-icon.ico','app-mark.png','arena-fab-a.png','arena-preload.cjs',
  'control-box.html','control-glow.html','control-session.cjs','controls-preload.cjs','controls.html',
  'divider-preload.cjs','divider.html',
  'mail.mjs','main.cjs','mcp-manager.cjs','rotating-log.cjs','windows-control-visual.py','windows-mcp-service.cjs','package.json',
  'preload.cjs','proxy-pool.cjs','proxy-runtime.cjs','powershell-jobs.cjs',
  'agent-workspace.cjs','agent-workspace-preload.cjs','agent-workspace.css','app-updater.cjs','apply-update.ps1',
  'relay-agents.cjs','renderer.js','shell.css','shell.html','sidebar-preload.cjs',
  'sidebar.html','mcp-experience.js','toast-preload.cjs','toast.html','windowdots-preload.cjs',
  'windowdots.html','workspace-preload.cjs','workspace.html','workspace.js'
)
$TreeDirs = @('使用说明','src','assets','鹈鹕测试\参考','prompts','desktop\modules','desktop\mcp-runtime\extension')
$ProdModules = @('js-yaml','argparse','playwright','playwright-core','lmfpd-sdk')
$RootFiles = @('package.json','LICENSE','.env.example')

function Test-Excluded($name) {
  return ($name -match '\.bak' -or $name -eq '__pycache__' -or $name -match '\.pyc$')
}
function Copy-Tree($srcRel, $dstRel) {
  $treeRoot = if ($TreeDirs -contains $srcRel) { $CodeRoot } else { $Root }
  $src = Join-Path $treeRoot $srcRel; $dst = Join-Path $Stage $dstRel
  if (-not (Test-Path $src)) { throw "missing source dir: $srcRel" }
  $files = Get-ChildItem $src -Recurse -File -Force | Where-Object {
    -not (Test-Excluded $_.Name) -and $_.FullName -notmatch '\\__pycache__\\'
  }
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($src.Length).TrimStart('\')
    $target = Join-Path $dst $rel
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
    Copy-Item $f.FullName $target -Force
  }
  Log "tree $srcRel -> $dstRel files=$($files.Count)"
}
function Copy-One($srcAbs, $dstRel, $label) {
  if (-not (Test-Path $srcAbs)) { throw "missing $label : $srcAbs" }
  $target = Join-Path $Stage $dstRel
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
  Copy-Item $srcAbs $target -Force
  Log "file $label -> $dstRel bytes=$((Get-Item $target).Length)"
}

# ---------- assemble ----------
if (Test-Path $StageParent) { throw 'Staging directory already exists. Choose a new OutputDir; existing files will not be deleted.' }
[IO.Directory]::CreateDirectory($Stage) | Out-Null
Log "Arena Worker packaging version=$Version root=$Root stage=$Stage"
foreach ($f in $DesktopFiles) { Copy-One (Join-Path $CodeRoot "desktop\$f") "desktop\$f" "desktop/$f" }
foreach ($d in $TreeDirs) { Copy-Tree $d $d }
foreach ($m in $ProdModules) { Copy-Tree "node_modules\$m" "node_modules\$m" }
Copy-Tree 'node_modules\electron\dist' 'node_modules\electron\dist'
Copy-One (Join-Path $Root 'upstream-docs\NOTICE.md') 'UPSTREAM-NOTICE.md' 'upstream license'
foreach ($f in $RootFiles) { Copy-One (Join-Path $CodeRoot $f) $f $f }
Copy-One $NodeExe 'runtime\node.exe' 'node runtime'
Copy-One (Join-Path $Root 'desktop\mcp-runtime\bin\cloudflared.exe') 'desktop\mcp-runtime\bin\cloudflared.exe' 'cloudflared'
foreach ($u in 'uv.exe','uvx.exe','uvw.exe') {
  Copy-One (Join-Path $Root "desktop\mcp-runtime\uv\$u") "desktop\mcp-runtime\uv\$u" $u
}
Copy-Tree 'desktop\mcp-runtime\python\cpython-3.14.11-windows-x86_64-none' 'desktop\mcp-runtime\python\cpython-3.14.11-windows-x86_64-none'
Copy-One $MihomoExe 'bundled\mihomo.exe' 'mihomo (binary only, from private tools dir)'

# ---------- generated files ----------
$utf8 = New-Object Text.UTF8Encoding($false)
function Write-Stage($rel, $text) {
  $target = Join-Path $Stage $rel
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
  $encoding = if ($rel.EndsWith('.ps1')) { [Text.UTF8Encoding]::new($true) } else { $utf8 }
  [IO.File]::WriteAllText($target, $text, $encoding)
  Log "generated $rel"
}
Write-Stage 'desktop\pelican-score.json' '{"apiKey":"","baseUrl":"http://127.0.0.1:8787/v1","model":"","protocol":"openai"}'
Write-Stage 'VERSION.txt' "Arena Worker $Version (win-x64)`r`nPackaged $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz')`r`n"
Write-Stage 'README.md' @'
# Arena Worker

Windows desktop workspace: embedded Arena web UI, local bridge API, local MCP
gateway (browser / Windows / PowerShell tools), proxy pool and tunnels.

## Run (portable)

Unzip anywhere (Chinese characters and spaces in the path are OK), then run
`Arena Worker.bat`. First run seeds `.arena-gui\tools\mihomo.exe` from
`bundled\` and creates the Python junction under `desktop\mcp-runtime\python\`.
All account data, cookies, tokens and logs live in `.arena-gui\` next to the
program; nothing private is shipped in this package.

## Install

Run `powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1`
(optionally `-InstallDir <path>`). It copies the program, seeds first-run
files, and creates Desktop + Start Menu shortcuts. `uninstall.ps1` removes
the program and shortcuts; your `.arena-gui` data is kept unless you pass
`-RemoveData`.

## Requirements

- Windows 10/11 x64. No system Node.js needed (bundled `runtime\node.exe`).
- Workbench login uses bundled Chromium. Chrome or Edge is only required for external-browser extension control.
- Network access on first MCP use: uv downloads MCP tool packages into
  `desktop\mcp-runtime\cache` (not shipped, rebuilt locally).

## Layout

- `desktop\` Electron app + MCP runtime (extension, uv, Python, cloudflared)
- `src\` local bridge backend, started by the desktop app on 127.0.0.1:20140
- `runtime\node.exe` bundled Node.js; `bundled\mihomo.exe` proxy core seed
- `MANIFEST.sha256` SHA-256 + size for every shipped file
'@
Write-Stage 'NOTICE.md' @'
# Notices

Arena Worker itself is MIT licensed (see LICENSE). Bundled third-party
components keep their own licenses:

- Electron / Chromium: MIT / BSD-style, see
  `node_modules\electron\dist\LICENSE` and `LICENSES.chromium.html`.
- Node.js: MIT, https://github.com/nodejs/node/blob/main/LICENSE
- cloudflared: Apache-2.0, https://github.com/cloudflare/cloudflared
- uv: MIT OR Apache-2.0, https://github.com/astral-sh/uv
- CPython: PSF License, https://docs.python.org/3/license.html
- Mihomo: GPL-3.0, https://github.com/MetaCubeX/mihomo (binary in `bundled\`,
  copied to `.arena-gui\tools\` on first run; source at the link above)
- js-yaml, argparse, playwright, playwright-core, lmfpd-sdk: see each
  package's LICENSE under `node_modules\`.
'@
Write-Stage 'SECURITY.md' @'
# Security

- The bridge API and MCP gateway bind to 127.0.0.1 by default. Do not expose
  them to a LAN or the internet without understanding the authorization model:
  MCP tools can drive your browser, files and PowerShell within the scopes
  you grant in the app.
- Tunnels (Cloudflare quick tunnel / Tailscale / direct server) publish the
  MCP gateway under a token-protected URL. Anyone with the full URL + token
  can call tools within your granted scopes. Revoke tokens you no longer use.
- `.arena-gui\` holds account sessions, cookies, proxy subscriptions and
  tokens. Never share or upload that folder. This package ships without it.
- Report issues to the maintainer through the channel you got this build from.
'@
Write-Stage 'launch.ps1' @'
# Arena Worker launcher: seed first-run files, set bundled Node, start Electron.
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$env:ARENA_NODE_PATH = Join-Path $Root 'runtime\node.exe'
$mihomoDst = Join-Path $Root '.arena-gui\tools\mihomo.exe'
if (-not (Test-Path $mihomoDst)) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($mihomoDst)) | Out-Null
  Copy-Item (Join-Path $Root 'bundled\mihomo.exe') $mihomoDst -Force
}
$pyLink = Join-Path $Root 'desktop\mcp-runtime\python\cpython-3.14-windows-x86_64-none'
$pyReal = Join-Path $Root 'desktop\mcp-runtime\python\cpython-3.14.11-windows-x86_64-none'
if (-not (Test-Path $pyLink)) {
  New-Item -ItemType Junction -Path $pyLink -Target $pyReal | Out-Null
}
$envFile = Join-Path $Root '.arena-gui\.env'
if (-not (Test-Path $envFile)) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($envFile)) | Out-Null
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $buf = New-Object byte[] 24; $rng.GetBytes($buf)
  $key = -join ($buf | ForEach-Object { $_.ToString('x2') })
  $buf2 = New-Object byte[] 32; $rng.GetBytes($buf2)
  $skey = -join ($buf2 | ForEach-Object { $_.ToString('x2') })
  [IO.File]::WriteAllText($envFile, "HOST=127.0.0.1`r`nPORT=20140`r`nARENA_AGENT_BRIDGE_KEY=$key`r`nSTORAGE_ENCRYPTION_KEY=$skey`r`n")
}
$electron = Join-Path $Root 'node_modules\electron\dist\electron.exe'
Start-Process $electron -ArgumentList ('"' + (Join-Path $Root 'desktop') + '"') -WorkingDirectory $Root
'@
Write-Stage 'Arena Worker.bat' "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0launch.ps1`"`r`n"
Write-Stage 'install.ps1' @'
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Arena Worker'),
  [switch]$NoShortcut
)
$ErrorActionPreference = 'Stop'
$Src = $PSScriptRoot
if (-not (Test-Path (Join-Path $Src 'VERSION.txt'))) { throw 'Run install.ps1 from the unzipped Arena Worker folder.' }
$InstallDir = [IO.Path]::GetFullPath($InstallDir)
if ($InstallDir.StartsWith($Src+'\',[StringComparison]::OrdinalIgnoreCase) -or ((Test-Path -LiteralPath $InstallDir) -and (Get-ChildItem -LiteralPath $InstallDir -Force | Select-Object -First 1))) { throw '请选择空目录，避免覆盖已有文件。' }
[IO.Directory]::CreateDirectory($InstallDir) | Out-Null
Get-ChildItem $Src -Force | Where-Object { $_.Name -ne '.arena-gui' } | ForEach-Object {
  Copy-Item $_.FullName (Join-Path $InstallDir $_.Name) -Recurse -Force
}
# first-run seeding (same as launch.ps1, done now so shortcuts work directly)
$mihomoDst = Join-Path $InstallDir '.arena-gui\tools\mihomo.exe'
if (-not (Test-Path $mihomoDst)) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($mihomoDst)) | Out-Null
  Copy-Item (Join-Path $InstallDir 'bundled\mihomo.exe') $mihomoDst -Force
}
$pyLink = Join-Path $InstallDir 'desktop\mcp-runtime\python\cpython-3.14-windows-x86_64-none'
$pyReal = Join-Path $InstallDir 'desktop\mcp-runtime\python\cpython-3.14.11-windows-x86_64-none'
if (-not (Test-Path $pyLink)) { New-Item -ItemType Junction -Path $pyLink -Target $pyReal | Out-Null }
$envFile = Join-Path $InstallDir '.arena-gui\.env'
if (-not (Test-Path $envFile)) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($envFile)) | Out-Null
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $buf = New-Object byte[] 24; $rng.GetBytes($buf)
  $key = -join ($buf | ForEach-Object { $_.ToString('x2') })
  $buf2 = New-Object byte[] 32; $rng.GetBytes($buf2)
  $skey = -join ($buf2 | ForEach-Object { $_.ToString('x2') })
  [IO.File]::WriteAllText($envFile, "HOST=127.0.0.1`r`nPORT=20140`r`nARENA_AGENT_BRIDGE_KEY=$key`r`nSTORAGE_ENCRYPTION_KEY=$skey`r`n")
}
if (-not $NoShortcut) {
  $shell = New-Object -ComObject WScript.Shell
  foreach ($lnk in @((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Arena Worker.lnk'),
                     (Join-Path ([Environment]::GetFolderPath('Programs')) 'Arena Worker.lnk'))) {
    $s = $shell.CreateShortcut($lnk)
    $s.TargetPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $s.Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $InstallDir 'launch.ps1') + '"'
    $s.WorkingDirectory = $InstallDir
    $s.IconLocation = (Join-Path $InstallDir 'desktop\arena-icon.ico') + ',0'
    $s.Save()
  }
}
Write-Output "Installed to $InstallDir"
'@
Write-Stage 'uninstall.ps1' @'
param(
  [string]$InstallDir = $PSScriptRoot,
  [switch]$RemoveData
)
$ErrorActionPreference = 'Stop'
if ($InstallDir -ne $PSScriptRoot -or (Get-Content (Join-Path $InstallDir 'VERSION.txt') -First 1) -notlike 'Arena Worker *') { throw "No Arena Worker install found at $InstallDir" }
foreach ($lnk in @((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Arena Worker.lnk'),
                   (Join-Path ([Environment]::GetFolderPath('Programs')) 'Arena Worker.lnk'))) {
  if (Test-Path $lnk) { Remove-Item $lnk -Force }
}
foreach ($item in (Get-ChildItem -LiteralPath $InstallDir -Force)) {
  if ($item.Name -in '.arena-gui','鹈鹕测试') { continue }
  if ($item.Name -in 'Arena Worker.bat','MANIFEST.sha256','SECURITY.md','src','assets','prompts','desktop','runtime','node_modules','bundled','install.ps1','launch.ps1','uninstall.ps1','VERSION.txt','NOTICE.md','README.md','package.json','LICENSE','.env.example') {
    Remove-Item -LiteralPath $item.FullName -Recurse -Force
  }
}
if ($RemoveData) { foreach ($name in '.arena-gui','鹈鹕测试') { $d=Join-Path $InstallDir $name; if(Test-Path -LiteralPath $d){Remove-Item -LiteralPath $d -Recurse -Force} } }
Write-Output "Uninstalled from $InstallDir (data kept: $(-not $RemoveData))"
'@

$judge = Get-Content (Join-Path $Stage 'desktop\pelican-score.json') -Raw | ConvertFrom-Json
if ($judge.apiKey -or $judge.baseUrl -ne 'http://127.0.0.1:8787/v1') { throw 'Private judge settings detected' }
if (Test-Path (Join-Path $Stage '.arena-gui')) { throw 'Personal data found' }
# ---------- desensitization scan (report file+type+count only, never values) ----------
$patterns = [ordered]@{
  'private-key'      = '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  'abs-user-path'    = '[A-Za-z]:\\Users\\'
  'bearer-token'     = 'Bearer\s+[A-Za-z0-9._\-]{16,}'
  'secret-assign'    = '(?i)(api[_-]?key|access[_-]?token|secret|password)[''"]?\s*[:=]\s*[''"][^''"]{8,}[''"]'
  'subscription-url' = 'https?://[^\s''"]*(token=|subscribe|/sub\?)[^\s''"]*'
  'cookie-header'    = '(?i)cookie\s*:\s*[A-Za-z0-9_\-]{2,}=[A-Za-z0-9._\-]{16,}'
  'email'            = '[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}'
}
$textExt = '.cjs','.mjs','.js','.html','.md','.json','.txt','.bat','.ps1','.css','.py','.example'
$scanLines = New-Object System.Collections.Generic.List[string]
$hardHits = 0; $warnHits = 0
$scanFiles = Get-ChildItem $Stage -Recurse -File | Where-Object { $textExt -contains $_.Extension -or $_.Name -eq '.env.example' }
$vendorHits = 0
foreach ($f in $scanFiles) {
  if ($f.Length -gt 2MB) { continue }
  $rel = $f.FullName.Substring($Stage.Length).TrimStart('\')
  $isVendor = ($rel -like 'node_modules\*') -or ($rel -like 'desktop\mcp-runtime\python\*')
  $text = [IO.File]::ReadAllText($f.FullName)
  foreach ($k in $patterns.Keys) {
    $n = [regex]::Matches($text, $patterns[$k]).Count
    if ($n -gt 0) {
      if ($isVendor) { $vendorHits += $n; $scanLines.Add("vendor-$k`tcount=$n`t$rel") }
      else {
        $scanLines.Add("$k`tcount=$n`t$rel")
        if ($k -in 'private-key','abs-user-path') { $hardHits += $n } else { $warnHits += $n }
      }
    }
  }
}
Log "scan vendorHits=$vendorHits (upstream python/node_modules, informational only)"
[IO.Directory]::CreateDirectory($OutputDir) | Out-Null
[IO.File]::WriteAllLines($ScanPath, $scanLines, $utf8)
Log "scan files=$($scanFiles.Count) hardHits=$hardHits warnHits=$warnHits report=$ScanPath"
$scanLines | ForEach-Object { Log "SCAN $_" }
if ($hardHits -gt 0) { throw 'desensitization scan hard hits (private-key/abs-user-path); see scan report' }
if ($ScanOnly) { Log 'ScanOnly: staging left in place, no manifest/zip.'; [IO.File]::WriteAllLines($ReportPath,$log,$utf8); exit 0 }
if ($warnHits -gt 0 -and -not $AllowScanWarnings) {
  throw 'desensitization scan warnings present; review scan report, rerun with -AllowScanWarnings if all are code/placeholders'
}

# ---------- manifest ----------
$all = Get-ChildItem $Stage -Recurse -File | Sort-Object FullName
$man = New-Object System.Collections.Generic.List[string]
$total = 0
foreach ($f in $all) {
  $h = Get-ArenaFileSha256 $f.FullName
  $rel = $f.FullName.Substring($Stage.Length).TrimStart('\') -replace '\\','/'
  $man.Add("$h  $($f.Length)  $rel"); $total += $f.Length
}
[IO.File]::WriteAllLines((Join-Path $Stage 'MANIFEST.sha256'), $man, $utf8)
Log "manifest files=$($all.Count) bytes=$total"

# ---------- zip ----------
if (-not $SkipZip) {
  if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
  $sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
  if (Test-Path $sevenZip) {
    & $sevenZip a -tzip -mx=5 $ZipPath (Join-Path $StageParent 'ArenaWorker') | Select-Object -Last 5 | ForEach-Object { Log "7z: $_" }
    if ($LASTEXITCODE -ne 0) { throw "7z failed exit=$LASTEXITCODE" }
  } else {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($Stage,$ZipPath,[IO.Compression.CompressionLevel]::Optimal,$true)
  }
  $zipHash = Get-ArenaFileSha256 $ZipPath
  [IO.File]::WriteAllText("$ZipPath.sha256", "$zipHash  $(Split-Path $ZipPath -Leaf)`r`n", $utf8)
  Log "zip $ZipPath bytes=$((Get-Item $ZipPath).Length) sha256=$zipHash"
}
[IO.File]::WriteAllLines($ReportPath, $log, $utf8)
Log "report=$ReportPath DONE"
