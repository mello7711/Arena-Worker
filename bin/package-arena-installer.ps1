param([string]$Version='1.1.1',[string]$PayloadZip='',[string]$OutExe='')
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
if(!$PayloadZip){$PayloadZip=Join-Path $root "dist\Arena-Worker-$Version-win-x64.zip"}
if(!$OutExe){$OutExe=Join-Path $root "dist\Arena-Worker-$Version-Setup.exe"}
$expected=((Get-Content "$PayloadZip.sha256" -Raw) -split '\s+')[0]
if((Get-FileHash $PayloadZip).Hash -ne $expected){throw 'Package checksum mismatch'}
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll "/win32icon:$root\desktop\app.ico" "/resource:$PayloadZip,payload" "/out:$OutExe" "$PSScriptRoot\Setup.cs"
if($LASTEXITCODE){throw 'Build failed'}
$hash=(Get-FileHash $OutExe).Hash.ToLower()
"$hash  $(Split-Path $OutExe -Leaf)" | Set-Content "$OutExe.sha256" -Encoding ascii
