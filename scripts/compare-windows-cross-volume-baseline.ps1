[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$baselineSha = "dc775f91b5725176d71a203ffa78885adfcf6e35"
$repositoryUrl = "https://github.com/danielbyon/gpt-repo-mcp.git"
$candidateRoot = (Resolve-Path -LiteralPath $env:GITHUB_WORKSPACE).Path
$runId = [Guid]::NewGuid().ToString("N")
$baselineRoot = Join-Path $env:RUNNER_TEMP "windows-cross-volume-baseline-$runId"
$evidenceRoot = Join-Path $env:RUNNER_TEMP "windows-cross-volume-baseline-$runId-evidence"
$qualificationEvidenceRoot = Join-Path $evidenceRoot "native-qualification"
$npmCacheRoot = Join-Path $env:RUNNER_TEMP "windows-cross-volume-baseline-$runId-npm-cache"
$baselineTestPath = Join-Path $baselineRoot "tests/windows-cross-volume-containment.test.ts"
$candidateTestPath = Join-Path $candidateRoot "tests/windows-cross-volume-containment.test.ts"
$testHash = (Get-FileHash -LiteralPath $candidateTestPath -Algorithm SHA256).Hash.ToLowerInvariant()

function Invoke-LoggedCommand([string]$FilePath, [string[]]$Arguments, [string]$LogPath, [string]$WorkingDirectory) {
  Push-Location $WorkingDirectory
  try {
    & $FilePath @Arguments 2>&1 | Tee-Object -FilePath $LogPath
    if ($LASTEXITCODE -ne 0) {
      throw "$FilePath returned exit code $LASTEXITCODE. See $LogPath."
    }
  } finally {
    Pop-Location
  }
}

function Remove-TaskDirectory([string]$Path) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
    return
  }

  $entry = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  if ($entry.PSIsContainer -and ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
    foreach ($child in Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop) {
      Remove-TaskDirectory $child.FullName
    }
  }
  Remove-Item -LiteralPath $Path -Force -ErrorAction Stop
  if (Test-Path -LiteralPath $Path) {
    throw "Task-owned temporary path remains after cleanup: $Path"
  }
}

try {
  New-Item -ItemType Directory -Path $evidenceRoot | Out-Null
  $candidateSha = (& git.exe -C $candidateRoot rev-parse HEAD).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "Could not identify the candidate checkout commit."
  }

  Invoke-LoggedCommand "git.exe" @("clone", "--no-checkout", "--depth=1", $repositoryUrl, $baselineRoot) (Join-Path $evidenceRoot "clone.log") $env:RUNNER_TEMP
  Invoke-LoggedCommand "git.exe" @("fetch", "--depth=1", "origin", $baselineSha) (Join-Path $evidenceRoot "fetch.log") $baselineRoot
  Invoke-LoggedCommand "git.exe" @("checkout", "--detach", $baselineSha) (Join-Path $evidenceRoot "checkout.log") $baselineRoot

  $actualBaselineSha = (& git.exe -C $baselineRoot rev-parse HEAD).Trim()
  if ($LASTEXITCODE -ne 0 -or $actualBaselineSha -ne $baselineSha) {
    throw "The independent baseline checkout did not resolve to the approved commit."
  }
  if (Test-Path -LiteralPath $baselineTestPath) {
    throw "The baseline checkout unexpectedly already contains the candidate qualification test."
  }
  Copy-Item -LiteralPath $candidateTestPath -Destination $baselineTestPath
  $copiedTestHash = (Get-FileHash -LiteralPath $baselineTestPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($copiedTestHash -ne $testHash) {
    throw "The copied baseline qualification harness does not match the candidate harness."
  }

  $baselineNodeModules = Join-Path $baselineRoot "node_modules"
  $candidateNodeModules = Join-Path $candidateRoot "node_modules"
  if (([IO.Path]::GetFullPath($baselineNodeModules)) -eq ([IO.Path]::GetFullPath($candidateNodeModules))) {
    throw "Baseline and candidate dependency directories are not independent."
  }
  $npmPath = (Get-Command npm.cmd -ErrorAction Stop).Source
  Invoke-LoggedCommand $npmPath @("ci", "--engine-strict", "--cache", $npmCacheRoot) (Join-Path $evidenceRoot "npm-ci.log") $baselineRoot
  $baselineDependencyRoot = (Resolve-Path -LiteralPath $baselineNodeModules).Path
  $candidateDependencyRoot = (Resolve-Path -LiteralPath $candidateNodeModules).Path
  if ($baselineDependencyRoot -eq $candidateDependencyRoot) {
    throw "Baseline and candidate resolved to the same node_modules directory."
  }
  foreach ($dependencyRoot in @($baselineDependencyRoot, $candidateDependencyRoot)) {
    $item = Get-Item -LiteralPath $dependencyRoot -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "A qualification dependency directory resolves through a reparse point: $dependencyRoot"
    }
  }
  $baselineLockHash = (Get-FileHash -LiteralPath (Join-Path $baselineRoot "package-lock.json") -Algorithm SHA256).Hash.ToLowerInvariant()
  $candidateLockHash = (Get-FileHash -LiteralPath (Join-Path $candidateRoot "package-lock.json") -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($baselineLockHash -ne $candidateLockHash) {
    throw "Baseline and candidate dependency locks differ; the historical comparison would not isolate source behavior."
  }

  $comparison = [ordered]@{
    baselineSha = $baselineSha
    actualBaselineSha = $actualBaselineSha
    baselineRoot = $baselineRoot
    candidateRoot = $candidateRoot
    candidateSha = $candidateSha
    qualificationTestSha256 = $testHash
    baselineTestSha256 = $copiedTestHash
    baselinePackageLockSha256 = $baselineLockHash
    candidatePackageLockSha256 = $candidateLockHash
    baselineNodeModules = $baselineDependencyRoot
    candidateNodeModules = $candidateDependencyRoot
    dependenciesInstalledSeparately = $true
    sharedNodePath = $false
    sourceResolution = "static relative imports are anchored to each test file inside its SHA-verified checkout"
    candidateQualificationFollowsBaseline = $true
  }
  $comparison | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $evidenceRoot "baseline-comparison.json") -Encoding utf8

  $env:GPT_REPO_NATIVE_QUALIFICATION_EVIDENCE_ROOT = $qualificationEvidenceRoot
  & (Join-Path $PSScriptRoot "qualify-windows-cross-volume-containment.ps1") `
    -SourceRoot $baselineRoot `
    -ExpectedSha $baselineSha `
    -ExpectBaselineFailure
  Remove-Item Env:GPT_REPO_NATIVE_QUALIFICATION_EVIDENCE_ROOT -ErrorAction SilentlyContinue
  Write-Output "Approved baseline reachability evidence: $evidenceRoot"
} finally {
  Remove-Item Env:GPT_REPO_NATIVE_QUALIFICATION_EVIDENCE_ROOT -ErrorAction SilentlyContinue
  $cleanupFailures = @()
  foreach ($temporaryPath in @($baselineRoot, $npmCacheRoot)) {
    try {
      Remove-TaskDirectory $temporaryPath
    } catch {
      $cleanupFailures += "$temporaryPath`: $($_.Exception.Message)"
    }
  }
  if ($cleanupFailures.Count -gt 0) {
    throw "Baseline comparison cleanup failed: $($cleanupFailures -join '; ')."
  }
}
