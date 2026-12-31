param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Zip,[Parameter(Mandatory=$true)][string]$Sha256,[int]$ParentPid=0,[Parameter(Mandatory=$true)][string]$HealthId,[Parameter(Mandatory=$true)][string]$Version,[switch]$NoLaunch,[int]$TestFailureAfterFiles=0)
$ErrorActionPreference='Stop'
$Root=[IO.Path]::GetFullPath($Root)
$job=$PSScriptRoot
$stage=Join-Path $job 'payload'
$backup=Join-Path $job 'backup'
$resultFile=Join-Path (Split-Path $job -Parent) 'update-result.json'
$applied=New-Object 'System.Collections.Generic.List[object]'
function Write-Result([string]$state,[string]$message){
 @{state=$state;version=$Version;message=$message;time=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json | Set-Content -LiteralPath $resultFile -Encoding UTF8
}
function Assert-PlainPath([string]$file){
 $current=$file
 while($current){
  if(Test-Path -LiteralPath $current){if((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Update paths must not contain links'}}
  $next=Split-Path $current -Parent;if($next -eq $current){break};$current=$next
 }
}
function Launch-Version([bool]$verify){
 $exe=Join-Path $Root 'node_modules\electron\dist\electron.exe'
 $arguments=@(('"'+(Join-Path $Root 'desktop')+'"'))
 if($verify){$arguments+=@('--update-health-id',$HealthId)}
 $env:ELECTRON_RUN_AS_NODE=$null
 $env:ARENA_NODE_EXE=Join-Path $Root 'runtime\node.exe'
 return Start-Process -FilePath $exe -ArgumentList $arguments -WorkingDirectory $Root -PassThru -WindowStyle Hidden
}
try{
 if($HealthId -notmatch '^[a-f0-9-]{36}$' -or $Version -notmatch '^\d+\.\d+\.\d+$'){throw 'Invalid update identity'}
 Assert-PlainPath $Root;Assert-PlainPath $Zip;Assert-PlainPath $job
 if(-not(Test-Path -LiteralPath (Join-Path $Root 'desktop\main.cjs'))){throw 'Invalid Arena Worker installation'}
 $hashStream=[IO.File]::OpenRead($Zip);$algorithm=[Security.Cryptography.SHA256]::Create()
 try{$actualHash=([BitConverter]::ToString($algorithm.ComputeHash($hashStream))).Replace('-','')}finally{$algorithm.Dispose();$hashStream.Dispose()}
 if($actualHash -ine $Sha256){throw 'Update ZIP checksum mismatch'}
 Add-Type -AssemblyName System.IO.Compression.FileSystem
 $archive=[IO.Compression.ZipFile]::OpenRead($Zip)
 $files=New-Object 'System.Collections.Generic.List[string]'
 $seen=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
 $total=[long]0
 try{
  foreach($entry in $archive.Entries){
   $name=$entry.FullName.Replace('\','/')
   if(-not $name.StartsWith('ArenaWorker/') -or $name.Contains(':') -or $name -match '(^|/)\.\.?(/|$)' -or $name -match '(^|/)(\.arena-gui|\.env)(/|$)' -or (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000){throw 'Unsafe path in update ZIP'}
   $relative=$name.Substring(12);if(-not $relative -or $name.EndsWith('/')){continue}
   if(-not $seen.Add($relative)){throw 'Duplicate path in update ZIP'}
   $total+=$entry.Length;if($total -gt 3GB -or $files.Count -gt 20000){throw 'Update payload exceeds limits'}
   $destination=[IO.Path]::GetFullPath((Join-Path $stage $relative))
   if(-not $destination.StartsWith($stage+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){throw 'Unsafe extraction path'}
   New-Item -ItemType Directory -Force (Split-Path $destination) | Out-Null
   $input=$entry.Open();$output=[IO.File]::Create($destination)
   try{$input.CopyTo($output)}finally{$output.Dispose();$input.Dispose()}
   $files.Add($relative)
  }
 }finally{$archive.Dispose()}
 $payloadVersion=(Get-Content -LiteralPath (Join-Path $stage 'desktop\package.json') -Raw | ConvertFrom-Json).version
 if($payloadVersion -ne $Version){throw 'Update payload version mismatch'}
 foreach($required in @('desktop/main.cjs','desktop/package.json','runtime/node.exe','node_modules/electron/dist/electron.exe')){if(-not $seen.Contains($required)){throw "Missing update file $required"}}
 if($ParentPid -gt 0){$parent=Get-Process -Id $ParentPid -ErrorAction SilentlyContinue;if($parent -and -not $parent.WaitForExit(90000)){throw 'Arena Worker did not exit; update cancelled'}}
 New-Item -ItemType Directory -Force $backup | Out-Null
 foreach($relative in $files){
  $target=Join-Path $Root $relative;Assert-PlainPath $target
  $old=Test-Path -LiteralPath $target
  if($old){$saved=Join-Path $backup $relative;New-Item -ItemType Directory -Force (Split-Path $saved) | Out-Null;Copy-Item -LiteralPath $target -Destination $saved}
  $applied.Add(@{relative=$relative;existed=$old})
  New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
  Copy-Item -LiteralPath (Join-Path $stage $relative) -Destination $target -Force
  if($TestFailureAfterFiles -gt 0 -and $applied.Count -ge $TestFailureAfterFiles){throw 'Simulated update write failure'}
 }
 if(-not $NoLaunch){
  $started=Launch-Version $true
  $health=Join-Path (Split-Path $job -Parent) ('health-'+$HealthId+'.json')
  $healthy=$false
  for($i=0;$i -lt 60;$i++){
   if(Test-Path -LiteralPath $health){$h=Get-Content -LiteralPath $health -Raw | ConvertFrom-Json;if($h.version -eq $Version -and $h.ok){$healthy=$true;break}}
   if($started.HasExited){break};Start-Sleep -Seconds 1
  }
  if(-not $healthy){if(-not $started.HasExited){& (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID $started.Id /T /F | Out-Null};throw 'Updated app did not confirm healthy startup'}
 }
 Write-Result 'updated' 'Update installed and verified';exit 0
}catch{
 $failure=$_.Exception.Message
 try{
  for($i=$applied.Count-1;$i -ge 0;$i--){$item=$applied[$i];$target=Join-Path $Root $item.relative
   if($item.existed){Copy-Item -LiteralPath (Join-Path $backup $item.relative) -Destination $target -Force}
   elseif(Test-Path -LiteralPath $target){$discard=Join-Path $job ('discard\'+$item.relative);New-Item -ItemType Directory -Force (Split-Path $discard) | Out-Null;Move-Item -LiteralPath $target -Destination $discard}
  }
  Write-Result 'rolled-back' $failure
  if(-not $NoLaunch -and $applied.Count){Launch-Version $false | Out-Null}
 }catch{Write-Result 'recovery-required' ($failure+'; rollback: '+$_.Exception.Message)}
 exit 1
}
