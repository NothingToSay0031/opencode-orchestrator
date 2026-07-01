[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$TargetDir = (Join-Path $HOME ".config\opencode"),
  [switch]$Force,
  [switch]$SetUserEnv
)

# Install is merge-based and non-destructive: existing target config is never
# blown away. -Force is accepted for backward compatibility but is no longer
# required, because every modification is backed up first and then merged.
# Re-running is idempotent: items whose merged content equals the existing
# content are left untouched (no backup, no write).
$ErrorActionPreference = "Stop"

$SourceDir = $PSScriptRoot

function ConvertFrom-JsonC {
  param([Parameter(Mandatory)][string]$Text)
  # Match strings (so // and /* inside them are preserved), block comments,
  # line comments, and trailing commas. Everything except strings is dropped.
  $pattern = '"(?:\\.|[^"\\])*"|/\*[\s\S]*?\*/|//.*|,\s*(?=[}\]])'
  $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{
    param($m)
    $v = $m.Value
    if ($v.StartsWith('"')) { return $v }
    return ''
  }
  $cleaned = [regex]::Replace($Text, $pattern, $evaluator)
  try {
    return $cleaned | ConvertFrom-Json -ErrorAction Stop
  } catch {
    throw "Failed to parse JSON/JSONC: $($_.Exception.Message)"
  }
}

function Merge-JsonObject {
  param($Target, $Source)
  foreach ($prop in $Source.PSObject.Properties) {
    $key = $prop.Name
    $srcVal = $prop.Value
    if (@($Target.PSObject.Properties.Name) -notcontains $key) {
      $Target | Add-Member -MemberType NoteProperty -Name $key -Value $srcVal
      continue
    }
    $tgtVal = $Target.$key
    $srcIsArray = $srcVal -is [System.Collections.IList]
    $tgtIsArray = $tgtVal -is [System.Collections.IList]
    if ($srcIsArray -and $tgtIsArray) {
      $Target.$key = Merge-JsonArray -Target $tgtVal -Source $srcVal
    } elseif (($srcVal -is [System.Management.Automation.PSCustomObject]) -and ($tgtVal -is [System.Management.Automation.PSCustomObject])) {
      $null = Merge-JsonObject -Target $tgtVal -Source $srcVal
    } else {
      $Target.$key = $srcVal
    }
  }
  return $Target
}

function Merge-JsonArray {
  param([object[]]$Target, [object[]]$Source)
  $result = [System.Collections.Generic.List[object]]::new()
  $seen = [System.Collections.Generic.HashSet[string]]::new()
  foreach ($item in $Source) {
    $k = if ($null -eq $item) { 'null' } else { ConvertTo-Json -InputObject $item -Depth 100 -Compress }
    if ($seen.Add($k)) { $null = $result.Add($item) }
  }
  foreach ($item in $Target) {
    $k = if ($null -eq $item) { 'null' } else { ConvertTo-Json -InputObject $item -Depth 100 -Compress }
    if ($seen.Add($k)) { $null = $result.Add($item) }
  }
  return ,$result.ToArray()
}

function Write-FileUtf8 {
  param([string]$Path, [string]$Content)
  $enc = [System.Text.UTF8Encoding]::new($false)
  [System.IO.File]::WriteAllText($Path, $Content, $enc)
}

function Read-TextNorm {
  param([string]$Path)
  return ([System.IO.File]::ReadAllText($Path)) -replace "`r`n", "`n"
}

function Get-ExistingAgentPath {
  param([string]$Directory, [string]$FileName)
  if (-not (Test-Path -LiteralPath $Directory)) { return $null }
  $match = Get-ChildItem -LiteralPath $Directory -File | Where-Object {
    [string]::Equals($_.Name, $FileName, [System.StringComparison]::OrdinalIgnoreCase)
  } | Select-Object -First 1
  if ($null -eq $match) { return $null }
  return $match.FullName
}

function Rename-FileCaseExact {
  param([string]$ExistingPath, [string]$DesiredPath)
  $desiredName = Split-Path -Leaf $DesiredPath
  if ((Split-Path -Leaf $ExistingPath) -ceq $desiredName) { return }
  $dir = Split-Path -Parent $ExistingPath
  $tmpName = "__opencode_orchestrator_case_rename_$([guid]::NewGuid().ToString('N')).tmp"
  Rename-Item -LiteralPath $ExistingPath -NewName $tmpName
  Rename-Item -LiteralPath (Join-Path $dir $tmpName) -NewName $desiredName
}

# --- Validate source ---
$SourceItems = @("opencode.jsonc", "AGENTS.md", "agent", "plugins")
foreach ($Item in $SourceItems) {
  $p = Join-Path $SourceDir $Item
  if (-not (Test-Path -LiteralPath $p)) { throw "Missing source item: $p" }
}

$SourceAgentDir = Join-Path $SourceDir "agent"
$SourceAgentFiles = Get-ChildItem -LiteralPath $SourceAgentDir -File
$SourcePluginDir = Join-Path $SourceDir "plugins"
$SourcePluginFiles = Get-ChildItem -LiteralPath $SourcePluginDir -File
$SourceJsoncPath = Join-Path $SourceDir "opencode.jsonc"
$SourceAgentsPath = Join-Path $SourceDir "AGENTS.md"

# --- Target paths ---
$TargetJsoncPath = Join-Path $TargetDir "opencode.jsonc"
$TargetAgentsPath = Join-Path $TargetDir "AGENTS.md"
$TargetAgentDir = Join-Path $TargetDir "agent"
$TargetPluginDir = Join-Path $TargetDir "plugins"

# --- Compute merged opencode.jsonc BEFORE any writes (parse errors abort cleanly) ---
$sourceJson = ConvertFrom-JsonC -Text ([System.IO.File]::ReadAllText($SourceJsoncPath))

$targetJsonExisted = Test-Path -LiteralPath $TargetJsoncPath
$jsoncUnchanged = $false
if ($targetJsonExisted) {
  try {
    $targetJson = ConvertFrom-JsonC -Text ([System.IO.File]::ReadAllText($TargetJsoncPath))
  } catch {
    throw "Could not parse existing target opencode.jsonc at '$TargetJsoncPath'. The file was NOT modified. Resolve it manually and re-run. Parse error: $($_.Exception.Message)"
  }
  # Capture target's serialized form BEFORE mutating it, so we can detect a no-op merge.
  $targetSerialized = ($targetJson | ConvertTo-Json -Depth 100) + "`n"
  $mergedObj = Merge-JsonObject -Target $targetJson -Source $sourceJson
  $mergedJsonText = ($mergedObj | ConvertTo-Json -Depth 100) + "`n"
  $jsoncUnchanged = ($mergedJsonText -eq $targetSerialized)
} else {
  $mergedObj = $sourceJson
  $mergedJsonText = ($mergedObj | ConvertTo-Json -Depth 100) + "`n"
}

# --- Compute AGENTS.md action (copy / prepend / none) ---
$sourceAgentsNorm = Read-TextNorm -Path $SourceAgentsPath
$targetAgentsExisted = Test-Path -LiteralPath $TargetAgentsPath
if (-not $targetAgentsExisted) {
  $agentsAction = "copy"
  $mergedAgentsText = $sourceAgentsNorm
} else {
  $targetAgentsNorm = Read-TextNorm -Path $TargetAgentsPath
  if ($targetAgentsNorm.StartsWith($sourceAgentsNorm)) {
    $agentsAction = "none"
    $mergedAgentsText = $null
  } else {
    $agentsAction = "prepend"
    $mergedAgentsText = $sourceAgentsNorm + "`n`n---`n`n" + $targetAgentsNorm
  }
}

# --- Compute per-agent actions (copy / update / skip) ---
$AgentActions = [System.Collections.Generic.List[object]]::new()
foreach ($f in $SourceAgentFiles) {
  $tp = Join-Path $TargetAgentDir $f.Name
  $existingPath = Get-ExistingAgentPath -Directory $TargetAgentDir -FileName $f.Name
  if ($null -eq $existingPath) {
    $null = $AgentActions.Add([pscustomobject]@{ Name = $f.Name; Action = "copy"; SourcePath = $f.FullName; TargetPath = $tp; ExistingPath = $null })
  } elseif ((Read-TextNorm -Path $existingPath) -eq (Read-TextNorm -Path $f.FullName)) {
    $action = if ((Split-Path -Leaf $existingPath) -ceq $f.Name) { "skip" } else { "rename" }
    $null = $AgentActions.Add([pscustomobject]@{ Name = $f.Name; Action = $action; SourcePath = $f.FullName; TargetPath = $tp; ExistingPath = $existingPath })
  } else {
    $null = $AgentActions.Add([pscustomobject]@{ Name = $f.Name; Action = "update"; SourcePath = $f.FullName; TargetPath = $tp; ExistingPath = $existingPath })
  }
}
$agentsToUpdate = @($AgentActions | Where-Object { $_.Action -eq "update" })
$agentsToRename = @($AgentActions | Where-Object { $_.Action -eq "rename" })
$agentsToBackup = @($AgentActions | Where-Object { $_.Action -eq "update" -or $_.Action -eq "rename" })

# --- Compute per-plugin actions (copy / update / skip) ---
$PluginActions = [System.Collections.Generic.List[object]]::new()
foreach ($f in $SourcePluginFiles) {
  $tp = Join-Path $TargetPluginDir $f.Name
  if (-not (Test-Path -LiteralPath $tp)) {
    $null = $PluginActions.Add([pscustomobject]@{ Name = $f.Name; Action = "copy"; SourcePath = $f.FullName; TargetPath = $tp })
  } elseif ((Read-TextNorm -Path $tp) -eq (Read-TextNorm -Path $f.FullName)) {
    $null = $PluginActions.Add([pscustomobject]@{ Name = $f.Name; Action = "skip"; SourcePath = $f.FullName; TargetPath = $tp })
  } else {
    $null = $PluginActions.Add([pscustomobject]@{ Name = $f.Name; Action = "update"; SourcePath = $f.FullName; TargetPath = $tp })
  }
}
$pluginsToBackup = @($PluginActions | Where-Object { $_.Action -eq "update" })

# --- Determine what needs backing up ---
$BackupDir = Join-Path (Join-Path $TargetDir ".backup") ("opencode-orchestrator-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
$BackupItems = [System.Collections.Generic.List[string]]::new()
if ($targetJsonExisted -and -not $jsoncUnchanged) { $null = $BackupItems.Add("opencode.jsonc") }
if ($targetAgentsExisted -and $agentsAction -eq "prepend") { $null = $BackupItems.Add("AGENTS.md") }

# --- Execute (every mutation gated by ShouldProcess so -WhatIf writes nothing) ---
$anyWritten = $false

if ($PSCmdlet.ShouldProcess($TargetDir, "Create target directory")) {
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

if ($BackupItems.Count -gt 0 -or $agentsToBackup.Count -gt 0 -or $pluginsToBackup.Count -gt 0) {
  if ($PSCmdlet.ShouldProcess($BackupDir, "Create backup directory")) {
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    $anyWritten = $true
  }
  foreach ($item in $BackupItems) {
    $src = Join-Path $TargetDir $item
    $dst = Join-Path $BackupDir $item
    if ($PSCmdlet.ShouldProcess($src, "Backup (copy) to $dst")) {
      $dstParent = Split-Path -Parent $dst
      if (-not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }
      Copy-Item -LiteralPath $src -Destination $dst -Force
      $anyWritten = $true
    }
  }
  foreach ($a in $agentsToBackup) {
    $dst = Join-Path $BackupDir (Join-Path "agent" $a.Name)
    if ($PSCmdlet.ShouldProcess($a.ExistingPath, "Backup (copy) to $dst")) {
      $dstParent = Split-Path -Parent $dst
      if (-not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }
      Copy-Item -LiteralPath $a.ExistingPath -Destination $dst -Force
      $anyWritten = $true
    }
  }
  foreach ($p in $pluginsToBackup) {
    $dst = Join-Path $BackupDir (Join-Path "plugins" $p.Name)
    if ($PSCmdlet.ShouldProcess($p.TargetPath, "Backup (copy) to $dst")) {
      $dstParent = Split-Path -Parent $dst
      if (-not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }
      Copy-Item -LiteralPath $p.TargetPath -Destination $dst -Force
      $anyWritten = $true
    }
  }
}

if (-not $jsoncUnchanged) {
  if ($PSCmdlet.ShouldProcess($TargetJsoncPath, "Write merged opencode.jsonc")) {
    Write-FileUtf8 -Path $TargetJsoncPath -Content $mergedJsonText
    $anyWritten = $true
  }
}

if ($agentsAction -eq "copy") {
  if ($PSCmdlet.ShouldProcess($TargetAgentsPath, "Copy AGENTS.md")) {
    Write-FileUtf8 -Path $TargetAgentsPath -Content $mergedAgentsText
    $anyWritten = $true
  }
} elseif ($agentsAction -eq "prepend") {
  if ($PSCmdlet.ShouldProcess($TargetAgentsPath, "Prepend source AGENTS.md")) {
    Write-FileUtf8 -Path $TargetAgentsPath -Content $mergedAgentsText
    $anyWritten = $true
  }
}

if ($PSCmdlet.ShouldProcess($TargetAgentDir, "Create agent directory")) {
  New-Item -ItemType Directory -Path $TargetAgentDir -Force | Out-Null
}
foreach ($a in $AgentActions) {
  if ($a.Action -eq "skip") { continue }
  $verb = switch ($a.Action) {
    "update" { "Update agent file" }
    "rename" { "Normalize agent filename case" }
    default { "Install agent file" }
  }
  if ($PSCmdlet.ShouldProcess($a.TargetPath, "$verb $($a.Name)")) {
    if ($a.Action -eq "rename") {
      Rename-FileCaseExact -ExistingPath $a.ExistingPath -DesiredPath $a.TargetPath
    } else {
      Copy-Item -LiteralPath $a.SourcePath -Destination $a.TargetPath -Force
      $actualPath = Get-ExistingAgentPath -Directory $TargetAgentDir -FileName $a.Name
      if ($null -ne $actualPath) {
        Rename-FileCaseExact -ExistingPath $actualPath -DesiredPath $a.TargetPath
      }
    }
    $anyWritten = $true
  }
}

if ($PSCmdlet.ShouldProcess($TargetPluginDir, "Create plugins directory")) {
  New-Item -ItemType Directory -Path $TargetPluginDir -Force | Out-Null
}
foreach ($p in $PluginActions) {
  if ($p.Action -eq "skip") { continue }
  $verb = if ($p.Action -eq "update") { "Update plugins file" } else { "Install plugins file" }
  if ($PSCmdlet.ShouldProcess($p.TargetPath, "$verb $($p.Name)")) {
    Copy-Item -LiteralPath $p.SourcePath -Destination $p.TargetPath -Force
    $anyWritten = $true
  }
}

if ($SetUserEnv) {
  if ($PSCmdlet.ShouldProcess("User environment", "Set OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true")) {
    [Environment]::SetEnvironmentVariable("OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS", "true", "User")
    $anyWritten = $true
  }
}

# --- Summary ---
if ($anyWritten) {
  Write-Host "Merged opencode-orchestrator into: $TargetDir"
} else {
  Write-Host "No files were changed (dry run or everything already up to date)."
}

if ($anyWritten -and ($BackupItems.Count -gt 0 -or $agentsToBackup.Count -gt 0 -or $pluginsToBackup.Count -gt 0)) {
  Write-Host "Backup written to: $BackupDir"
}

Write-Host ""
Write-Host "Merge summary:"
if ($jsoncUnchanged) {
  Write-Host "  - opencode.jsonc: already up to date (merge result identical to existing)"
} elseif ($targetJsonExisted) {
  Write-Host "  - opencode.jsonc: merged into existing (source wins on key conflicts, arrays deduped, provider/credentials preserved)"
} else {
  Write-Host "  - opencode.jsonc: installed from source (target did not exist)"
}
switch ($agentsAction) {
  "copy" { Write-Host "  - AGENTS.md: copied (target did not exist)" }
  "prepend" { Write-Host "  - AGENTS.md: source prepended to existing target" }
  "none" { Write-Host "  - AGENTS.md: already up to date (source already at top)" }
}
$copied = @($AgentActions | Where-Object { $_.Action -eq "copy" }).Count
$updated = @($AgentActions | Where-Object { $_.Action -eq "update" }).Count
$renamed = @($AgentActions | Where-Object { $_.Action -eq "rename" }).Count
$skipped = @($AgentActions | Where-Object { $_.Action -eq "skip" }).Count
Write-Host "  - agent/: $($SourceAgentFiles.Count) source file(s) -> $copied new, $updated updated (backed up first), $renamed renamed for exact casing, $skipped already up to date. Other existing target agent files preserved."
$pluginCopied = @($PluginActions | Where-Object { $_.Action -eq "copy" }).Count
$pluginUpdated = @($PluginActions | Where-Object { $_.Action -eq "update" }).Count
$pluginSkipped = @($PluginActions | Where-Object { $_.Action -eq "skip" }).Count
Write-Host "  - plugins/: $($SourcePluginFiles.Count) source file(s) -> $pluginCopied new, $pluginUpdated updated (backed up first), $pluginSkipped already up to date. Other existing target plugins files preserved."

Write-Host ""
Write-Host "This package does not include provider credentials or API keys. Existing provider/credential settings in your opencode.jsonc were preserved."
Write-Host ""

if ($SetUserEnv -and $anyWritten) {
  Write-Host "Set user environment variable OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true. Restart your shell before using background subagents."
} else {
  Write-Host "Enable background subagents for this session:"
  Write-Host '  $env:OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS="true"'
  Write-Host ""
  Write-Host "Or set it persistently:"
  Write-Host '  [Environment]::SetEnvironmentVariable("OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS", "true", "User")'
}

Write-Host ""
Write-Host "Verify with:"
Write-Host "  opencode agent list"
Write-Host "  opencode debug agent Orchestrator"
Write-Host "  opencode debug config"
