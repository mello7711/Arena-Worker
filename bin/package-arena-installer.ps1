param([string]$Version='1.1.1',[string]$PayloadZip='',[string]$OutExe='')
$ErrorActionPreference='Stop'
function Get-ArenaFileSha256([string]$File) {
  $stream=[IO.File]::OpenRead([IO.Path]::GetFullPath($File))
  $sha=[Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-','').ToLowerInvariant() }
  finally { $sha.Dispose(); $stream.Dispose() }
}
$root=Split-Path $PSScriptRoot -Parent
if(!$PayloadZip){$PayloadZip=Join-Path $root "dist\Arena-Worker-$Version-win-x64.zip"}
if(!$OutExe){$OutExe=Join-Path $root "dist\Arena-Worker-$Version-Setup.exe"}
$expected=((Get-Content "$PayloadZip.sha256" -Raw) -split '\s+')[0]
if((Get-ArenaFileSha256 $PayloadZip) -ne $expected){throw 'Package checksum mismatch'}
# Reject UI-only/incomplete payloads before producing a clickable installer.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $PayloadZip).Path)
try {
  $entries = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($entry in $archive.Entries) { [void]$entries.Add($entry.FullName.Replace('\','/')) }
  foreach ($file in @('VERSION.txt','launch.ps1','desktop/main.cjs','desktop/package.json','desktop/guide.html','runtime/node.exe','node_modules/electron/dist/electron.exe','desktop/mcp-runtime/bin/cloudflared.exe','bundled/mihomo.exe')) {
    if (-not $entries.Contains('ArenaWorker/' + $file)) { throw "Incomplete installer payload: missing $file" }
  }
} finally { $archive.Dispose() }
# 版本号从 $Version 注入（不再写死 1.1.1.0）：取前 4 段数字补齐为 a.b.c.d
$parts=@()
foreach($p in ($Version -split '[^0-9]+')){ if($p -match '^\d+$' -and $parts.Count -lt 4){ $parts += [int]$p } }
while($parts.Count -lt 4){ $parts += 0 }
$asmVer=($parts -join '.')
$verCs=Join-Path $env:TEMP ("ArenaSetupVer-"+[guid]::NewGuid().ToString('N')+".cs")
try {
  $src="[assembly: System.Reflection.AssemblyFileVersion(""$asmVer"")]`r`n[assembly: System.Reflection.AssemblyInformationalVersion(""$Version"")]`r`n[assembly: System.Reflection.AssemblyVersion(""$asmVer"")]"
  [IO.File]::WriteAllText($verCs,$src,[Text.Encoding]::ASCII)
  & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll "/win32icon:$root\desktop\app.ico" "/win32manifest:$PSScriptRoot\Setup.manifest" "/resource:$PayloadZip,payload" "/out:$OutExe" "$PSScriptRoot\Setup.cs" "$verCs"
  if($LASTEXITCODE){throw 'Build failed'}
} finally { Remove-Item -LiteralPath $verCs -Force -ErrorAction SilentlyContinue }
$hash=Get-ArenaFileSha256 $OutExe
"$hash  $(Split-Path $OutExe -Leaf)" | Set-Content "$OutExe.sha256" -Encoding ascii
