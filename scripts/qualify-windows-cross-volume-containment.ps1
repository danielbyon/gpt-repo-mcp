[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$SourceRoot,

  [Parameter(Mandatory = $true)]
  [string]$ExpectedSha
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$SourceRoot = (Resolve-Path -LiteralPath $SourceRoot).Path
$runId = [Guid]::NewGuid().ToString("N")
$runLabel = "windows-cross-volume-$runId"
$evidenceRoot = Join-Path $env:RUNNER_TEMP "windows-cross-volume-candidate-$runId-evidence"
$evidencePath = Join-Path $evidenceRoot "service-results.json"
$serviceOutputRoot = Join-Path $evidenceRoot "service-output"
$serviceEvidencePath = Join-Path $serviceOutputRoot "service-results.json"
$outputPath = Join-Path $evidenceRoot "service.stdout.log"
$errorPath = Join-Path $evidenceRoot "service.stderr.log"
$configPath = Join-Path $SourceRoot ".windows-cross-volume-config.json"
$serviceUser = "xvolsvc$($runId.Substring(0, 8))"
$serviceAccount = "$env:COMPUTERNAME\$serviceUser"
$serviceProcessOwnerVerified = $false
$passwordBytes = New-Object byte[] 48
$passwordGenerator = [Security.Cryptography.RandomNumberGenerator]::Create()
$passwordGenerator.GetBytes($passwordBytes)
$securePassword = ConvertTo-SecureString ([Convert]::ToBase64String($passwordBytes)) -AsPlainText -Force

$createdServiceUser = $false
$serviceUserSid = $null
$serviceAclCleanupVerified = $true
$serviceAclVerification = [Collections.Generic.List[object]]::new()
$serviceEvidenceDestinationOwned = $false
$createdEvidenceRoot = $false
$evidenceRootCreatedUtc = $null
$evidenceRootOwnerSid = $null
$createdServiceOutputRoot = $false
$serviceOutputRootRemoved = $false
$serviceOutputCleanupFailed = $false
$createdConfig = $false
$createdPrimaryRoot = $false
$createdExternalRoot = $false
$vhdxState = [pscustomobject]@{
  creationAttempted = $false
  fileCreatedUtc = $null
  attached = $null
  attachmentStateVerified = $false
  diskUniqueId = $null
  diskNumber = $null
}
$initialDiskUniqueIds = @{}
$primaryRoot = $null
$externalRoot = $null
$repositoryFixturesRoot = $null
$sameVolumeFixturesRoot = $null
$externalFixturesRoot = $null
$vhdxPath = $null
$externalDrive = $null
$serviceProcess = $null
$serviceProcessQuiescenceVerified = $true
$qualifiedRecord = $null
$integrityRecord = $null
$sourceTreeDigestBefore = $null
$dependencyTreeDigestBefore = $null
$configDigestBefore = $null

function Get-VolumeForPath([string]$Path) {
  $volumeRoot = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Path))
  if ($volumeRoot -notmatch "^([A-Za-z]):\\$") {
    throw "The fixture path is not on a local drive: $Path"
  }

  return Get-Volume -DriveLetter $Matches[1] -ErrorAction Stop
}

function Get-TaskServiceProcessIds([string]$Account) {
  # Match the temporary account; an inaccessible unrelated process has no owner value to block this check.
  $processes = @(Get-Process -IncludeUserName -ErrorAction Stop | Where-Object {
    $_.UserName -and [string]::Equals($_.UserName, $Account, [StringComparison]::OrdinalIgnoreCase)
  })
  return @($processes | ForEach-Object { [int]$_.Id })
}

# A Vitest parent can exit while a worker is still running. Check that the temporary service account has no processes before changing its writable fixture trees.
function Assert-TaskServiceIdentityQuiescent([string]$Account) {
  $processIds = @(Get-TaskServiceProcessIds $Account)
  if ($processIds.Count -gt 0) {
    throw "Processes still run under the task-created service identity: $($processIds -join ', ')."
  }

  $processIds = @(Get-TaskServiceProcessIds $Account)
  if ($processIds.Count -gt 0) {
    throw "Processes still run under the task-created service identity: $($processIds -join ', ')."
  }
}

function Add-PathPermission([string]$Path, [string]$Account, [string]$Rights) {
  # Set the grant on the root so descendants inherit it without traversing repository links.
  $entry = Get-Item -LiteralPath $Path -Force
  if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "The task fixture permission root cannot be a reparse point: $Path"
  }
  $inheritance = if ($entry.PSIsContainer) { "(OI)(CI)" } else { "" }
  $grant = "${Account}:$inheritance$Rights"
  & icacls.exe $Path /grant $grant /L /Q
  if ($LASTEXITCODE -ne 0) {
    throw "Could not grant $Rights access to the task fixture path: $Path"
  }
}

# Reject reparse points before recursive ACL commands so they cannot reach another directory.
function Assert-TaskPathContainsNoReparsePoints([string]$Path) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
    return
  }

  $root = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  if (($root.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Recursive ACL changes are not allowed on a reparse point: $Path"
  }
  if (-not $root.PSIsContainer) {
    return
  }

  $pendingDirectories = [Collections.Generic.Stack[string]]::new()
  $pendingDirectories.Push($root.FullName)
  while ($pendingDirectories.Count -gt 0) {
    $directory = $pendingDirectories.Pop()
    foreach ($entry in Get-ChildItem -LiteralPath $directory -Force -ErrorAction Stop) {
      if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Recursive ACL changes are not allowed when a reparse point exists beneath: $Path"
      }
      if ($entry.PSIsContainer) {
        $pendingDirectories.Push($entry.FullName)
      }
    }
  }
}

function Remove-PathPermission([string]$Path, [string]$Sid, [switch]$RootOnly) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
    return
  }

  if (-not $RootOnly) {
    Assert-TaskPathContainsNoReparsePoints $Path
  }
  $identity = "*$Sid"
  $removeArguments = @($Path, "/remove:g", $identity)
  if (-not $RootOnly) {
    $removeArguments += "/T"
  }
  $removeArguments += @("/L", "/Q")
  & icacls.exe @removeArguments
  if ($LASTEXITCODE -ne 0) {
    throw "Could not remove the temporary service grant from: $Path"
  }

  $findSidArguments = @($Path, "/findsid", $identity)
  if (-not $RootOnly) {
    $findSidArguments += "/T"
  }
  $findSidArguments += @("/L", "/Q")
  $findSidOutput = @(& icacls.exe @findSidArguments 2>&1)
  $findSidExitCode = $LASTEXITCODE
  $findSidOutput = @($findSidOutput | ForEach-Object { [string]$_ })
  $matchingEntries = @($findSidOutput | Where-Object { $_ -cmatch '^\s*SID Found:' })
  $noMatchStatuses = @($findSidOutput | Where-Object { $_ -cmatch '^\s*No files with a matching SID was found\s*$' })
  $completionSummaries = @($findSidOutput | Where-Object { $_ -cmatch '^\s*Successfully processed \d+ files; Failed processing 0 files\s*$' })
  $processedFileStatuses = @($findSidOutput | Where-Object { $_ -cmatch '^\s*processed file:\s*.+$' })
  $unrecognizedOutput = @($findSidOutput | Where-Object {
    $_ -and
      $_ -cnotmatch '^\s*SID Found:' -and
      $_ -cnotmatch '^\s*No files with a matching SID was found\s*$' -and
      $_ -cnotmatch '^\s*Successfully processed \d+ files; Failed processing 0 files\s*$' -and
      $_ -cnotmatch '^\s*processed file:\s*.+$'
  })
  $unrecognizedOutputSamples = @($unrecognizedOutput | Select-Object -First 3 | ForEach-Object {
    $sample = ([string]$_).Replace($Sid, "<temporary-sid>").Replace($Path, "<fixture-root>")
    $sample = [regex]::Replace($sample, '(?i)(?:\b[A-Z]:\\|\\\\(?:[?.]\\)?)[^\r\n]*', "<path>")
    if ($sample.Length -gt 160) {
      $sample = $sample.Substring(0, 160)
    }
    $sample.Trim()
  })
  $matchingEntrySamples = @($matchingEntries | Select-Object -First 3 | ForEach-Object {
    $sample = ([string]$_).Replace($Sid, "<temporary-sid>").Replace($Path, "<fixture-root>")
    $sample = [regex]::Replace($sample, '(?i)(?:\b[A-Z]:\\|\\\\(?:[?.]\\)?)[^\r\n]*', "<path>")
    if ($sample.Length -gt 160) {
      $sample = $sample.Substring(0, 160)
    }
    $sample.Trim()
  })
  $script:serviceAclVerification.Add([ordered]@{
    path = $Path
    findSidExitCode = $findSidExitCode
    matchingEntryCount = $matchingEntries.Count
    matchingEntrySamples = $matchingEntrySamples
    noMatchStatusCount = $noMatchStatuses.Count
    discardedCompletionSummaryCount = $completionSummaries.Count
    discardedProgressLineCount = $processedFileStatuses.Count
    unrecognizedOutputCount = $unrecognizedOutput.Count
    unrecognizedOutputSamples = $unrecognizedOutputSamples
  })
  if ($findSidExitCode -ne 0 -or $matchingEntries.Count -gt 0 -or $unrecognizedOutput.Count -gt 0) {
    throw "Temporary service ACL verification failed beneath: $Path (icacls exit=$findSidExitCode, matches=$($matchingEntries.Count), unrecognized output=$($unrecognizedOutput.Count))."
  }
}

function Reset-TaskPathPermission([string]$Path, [string]$Sid) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
    return
  }

  Assert-TaskPathContainsNoReparsePoints $Path
  # These task-created paths contain only synthetic data; restore inherited defaults before checking the SID.
  # Reset the path before traversing its children so they inherit the clean ACL.
  & icacls.exe $Path /reset /L /Q
  if ($LASTEXITCODE -ne 0) {
    throw "Could not reset permissions on the task-owned fixture path: $Path"
  }

  & icacls.exe $Path /reset /T /C /L /Q
  if ($LASTEXITCODE -ne 0) {
    throw "Could not reset permissions on the task-owned fixture path: $Path"
  }

  Remove-PathPermission $Path $Sid
}

function Get-DirectoryContentDigest([string]$Root, [string[]]$ExcludedPaths = @()) {
  $resolvedRoot = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $Root).Path)
  $pendingDirectories = [Collections.Generic.Stack[string]]::new()
  $entries = [Collections.Generic.List[string]]::new()
  $pendingDirectories.Push($resolvedRoot)

  while ($pendingDirectories.Count -gt 0) {
    $directory = $pendingDirectories.Pop()
    foreach ($entry in Get-ChildItem -LiteralPath $directory -Force -ErrorAction Stop) {
      $relativePath = [IO.Path]::GetRelativePath($resolvedRoot, $entry.FullName).Replace([char]92, '/')
      $excluded = $false
      foreach ($excludedPath in $ExcludedPaths) {
        $normalizedExcludedPath = $excludedPath.TrimEnd('/')
        if ($relativePath.Equals($normalizedExcludedPath, [StringComparison]::OrdinalIgnoreCase) -or
            $relativePath.StartsWith("$normalizedExcludedPath/", [StringComparison]::OrdinalIgnoreCase)) {
          $excluded = $true
          break
        }
      }
      if ($excluded) {
        continue
      }

      $isReparsePoint = ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
      if ($entry.PSIsContainer -and -not $isReparsePoint) {
        $entries.Add("$relativePath`0directory")
        $pendingDirectories.Push($entry.FullName)
      } elseif ($isReparsePoint) {
        $entries.Add("$relativePath`0reparse`0$($entry.Attributes)`0$($entry.Target)")
      } else {
        $contentHash = (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        $entries.Add("$relativePath`0file`0$($entry.Length)`0$contentHash")
      }
    }
  }

  $manifest = [Text.Encoding]::UTF8.GetBytes((($entries.ToArray() | Sort-Object -CaseSensitive) -join "`n"))
  return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($manifest)).ToLowerInvariant()
}

function Remove-NewEmptyViteTempDirectory([string]$Path, [bool]$ExistedBefore) {
  # Vite can leave an empty `.vite-temp` directory after removing its temporary bundle.
  # Remove a new one only when it is empty, and keep a preexisting directory so the
  # dependency digest can verify its contents.
  $presentAfterService = Test-Path -LiteralPath $Path
  $pathIsOrdinaryDirectory = $null
  $removedNewEmptyDirectory = $false
  $unexpectedEntryCount = $null

  if ($presentAfterService) {
    $entry = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    $pathIsOrdinaryDirectory = $entry.PSIsContainer -and ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0
  }

  if (-not $ExistedBefore -and $presentAfterService) {
    if (-not $pathIsOrdinaryDirectory) {
      $unexpectedEntryCount = 1
    } else {
      $entries = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop)
      $unexpectedEntryCount = $entries.Count
      if ($entries.Count -eq 0) {
        Remove-Item -LiteralPath $Path -Force -ErrorAction Stop
        if (Test-Path -LiteralPath $Path) {
          throw "The empty Vite temporary directory remains after cleanup: $Path"
        }
        $removedNewEmptyDirectory = $true
      }
    }
  }

  return [ordered]@{
    existedBefore = $ExistedBefore
    presentAfterService = $presentAfterService
    pathIsOrdinaryDirectory = $pathIsOrdinaryDirectory
    removedNewEmptyDirectory = $removedNewEmptyDirectory
    unexpectedEntryCount = $unexpectedEntryCount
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

# Accept a VHDX only while it remains inside this run's evidence folder and has the same owner as that folder.
function Get-TaskPathOwnerSid([string]$Path) {
  $owner = (Get-Acl -LiteralPath $Path -ErrorAction Stop).Owner
  $account = New-Object -TypeName Security.Principal.NTAccount -ArgumentList $owner
  return $account.Translate([Security.Principal.SecurityIdentifier]).Value
}

function Get-TaskOwnedVhdxFile {
  if (-not $vhdxState.creationAttempted -or -not $createdEvidenceRoot -or -not $vhdxPath) {
    throw "The virtual disk path is not owned by this qualification run."
  }

  $evidenceDirectory = Get-Item -LiteralPath $evidenceRoot -Force -ErrorAction Stop
  if (-not $evidenceDirectory.PSIsContainer -or ($evidenceDirectory.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "The virtual disk evidence directory is not an ordinary task-owned directory."
  }
  if ($null -eq $evidenceRootCreatedUtc -or $evidenceDirectory.CreationTimeUtc -ne $evidenceRootCreatedUtc) {
    throw "The virtual disk evidence directory identity changed during qualification."
  }
  if ((Get-TaskPathOwnerSid $evidenceRoot) -ne $evidenceRootOwnerSid) {
    throw "The virtual disk evidence directory owner changed during qualification."
  }

  $expectedPath = [IO.Path]::GetFullPath((Join-Path $evidenceRoot "$runLabel.vhdx"))
  $actualPath = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $vhdxPath -ErrorAction Stop).Path)
  if (-not [string]::Equals($actualPath, $expectedPath, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The virtual disk path no longer matches this run's expected file."
  }

  $file = Get-Item -LiteralPath $actualPath -Force -ErrorAction Stop
  if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "The task-created virtual disk path is not an ordinary file."
  }
  if ($null -ne $vhdxState.fileCreatedUtc -and $file.CreationTimeUtc -ne $vhdxState.fileCreatedUtc) {
    throw "The task-created virtual disk file identity changed during qualification."
  }

  $fileOwnerSid = Get-TaskPathOwnerSid $actualPath
  if ($evidenceRootOwnerSid -ne $fileOwnerSid) {
    throw "The virtual disk file owner does not match the task-owned evidence directory."
  }

  return $file
}

# Resolve the attached image to one new disk and keep its unique ID bound to later operations.
# $null means discovery has not returned an expected identity yet; object preserves that state.
function Get-TaskVhdxDisk([string]$ImagePath, [object]$ExpectedUniqueId, [Nullable[int]]$ExpectedDiskNumber) {
  $images = @(Get-DiskImage -ImagePath $ImagePath -ErrorAction Stop)
  if ($images.Count -ne 1 -or -not $images[0].Attached) {
    throw "The task-created virtual disk image is not attached exactly once."
  }
  $imagePath = [IO.Path]::GetFullPath([string]$images[0].ImagePath)
  if (-not [string]::Equals($imagePath, [IO.Path]::GetFullPath($ImagePath), [StringComparison]::OrdinalIgnoreCase)) {
    throw "The attached virtual disk image path does not match the task-owned VHDX."
  }

  $imageDisks = @($images[0] | Get-Disk -ErrorAction Stop)
  if ($imageDisks.Count -ne 1) {
    throw "The task-created image did not resolve to exactly one disk."
  }
  $disk = $imageDisks[0]
  $uniqueId = [string]$disk.UniqueId
  if ([string]::IsNullOrWhiteSpace($uniqueId) -or $initialDiskUniqueIds.ContainsKey($uniqueId)) {
    throw "The attached disk identity is missing or matches a pre-existing disk."
  }
  if ($null -ne $ExpectedUniqueId -and ($ExpectedUniqueId -isnot [string] -or $uniqueId -ne $ExpectedUniqueId)) {
    throw "The attached disk identity changed during qualification."
  }
  if ($null -ne $ExpectedDiskNumber -and [int]$disk.Number -ne $ExpectedDiskNumber) {
    throw "The attached disk number changed during qualification."
  }

  $matchingDisks = @(Get-Disk -UniqueId $uniqueId -ErrorAction Stop)
  if ($matchingDisks.Count -ne 1 -or [int]$matchingDisks[0].Number -ne [int]$disk.Number) {
    throw "The attached disk unique ID does not resolve to one matching disk."
  }
  return $disk
}

function Invoke-DiskPart([string[]]$Commands) {
  $scriptPath = Join-Path $evidenceRoot "diskpart.txt"
  Set-Content -LiteralPath $scriptPath -Value ($Commands + "exit") -Encoding Ascii
  $diskOutput = & diskpart.exe /s $scriptPath 2>&1
  $diskOutput | Add-Content -LiteralPath (Join-Path $evidenceRoot "diskpart.log") -Encoding utf8
  if ($LASTEXITCODE -ne 0 -or ($diskOutput | Where-Object { $_ -match "DiskPart has encountered an error|Virtual Disk Service error" })) {
    throw "DiskPart could not provision the bounded cross-volume fixture. See the preserved qualification log."
  }
}

try {
  if (Test-Path -LiteralPath $evidenceRoot) {
    throw "The qualification evidence directory already exists: $evidenceRoot"
  }
  New-Item -ItemType Directory -Path $evidenceRoot | Out-Null
  $createdEvidenceRoot = $true
  $evidenceRootCreatedUtc = (Get-Item -LiteralPath $evidenceRoot -Force -ErrorAction Stop).CreationTimeUtc
  $evidenceRootOwnerSid = Get-TaskPathOwnerSid $evidenceRoot
  if (Test-Path -LiteralPath $serviceOutputRoot) {
    throw "The service-output directory already exists beneath the task evidence root."
  }
  New-Item -ItemType Directory -Path $serviceOutputRoot | Out-Null
  $createdServiceOutputRoot = $true

  $windowsIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $runnerPrincipal = New-Object Security.Principal.WindowsPrincipal($windowsIdentity)
  if (-not $runnerPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "The hosted provisioning process does not have the required administrative token."
  }

  $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
  $nodeVersion = (& $nodePath -p "process.version").Trim()
  $nodeArchitecture = (& $nodePath -p "process.arch").Trim()
  $gitPath = (Get-Command git.exe -ErrorAction Stop).Source
  if ($nodeVersion -notmatch "^v26\.") {
    throw "Native qualification requires Node 26; found $nodeVersion."
  }
  if ($nodeArchitecture -ne "x64") {
    throw "Native qualification requires x64 Node; found $nodeArchitecture."
  }
  $operatingSystem = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  if ($operatingSystem.Caption -notmatch "Windows Server 2025" -or $operatingSystem.OSArchitecture -notmatch "64-bit") {
    throw "Native qualification requires Windows Server 2025 x64; found $($operatingSystem.Caption) $($operatingSystem.OSArchitecture)."
  }

  $sourceSha = (& git.exe -C $SourceRoot rev-parse HEAD).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "Could not read the source checkout commit."
  }
  if ($sourceSha -ne $ExpectedSha) {
    throw "Source checkout SHA $sourceSha does not match the workflow SHA $ExpectedSha."
  }
  $volumes = @(Get-Volume | Where-Object { $_.FileSystem -eq "NTFS" -and $_.DriveType -eq "Fixed" -and $_.DriveLetter })
  $sourceVolume = Get-VolumeForPath $SourceRoot
  if ($sourceVolume.FileSystem -ne "NTFS" -or $sourceVolume.DriveType -ne "Fixed" -or -not $sourceVolume.DriveLetter) {
    throw "The source checkout must reside on a local fixed NTFS volume for native qualification."
  }
  $primaryVolume = $volumes | Where-Object { $_.UniqueId -eq $sourceVolume.UniqueId } | Select-Object -First 1
  if (-not $primaryVolume) {
    throw "The source checkout volume was not enumerated among local fixed NTFS volumes."
  }

  $secondaryVolume = $volumes | Where-Object { $_.UniqueId -ne $primaryVolume.UniqueId } | Select-Object -First 1
  $primaryDrive = [string]$primaryVolume.DriveLetter
  $primaryRoot = Join-Path "${primaryDrive}:\" $runLabel
  New-Item -ItemType Directory -Path $primaryRoot | Out-Null
  $createdPrimaryRoot = $true

  if ($secondaryVolume) {
    $externalDrive = [string]$secondaryVolume.DriveLetter
    $externalBase = Join-Path "${externalDrive}:\" $runLabel
    New-Item -ItemType Directory -Path $externalBase | Out-Null
    $createdExternalRoot = $true
  } else {
    $usedLetters = @(
      (Get-PSDrive -PSProvider FileSystem | ForEach-Object { [string]$_.Name }) +
      (Get-Volume | Where-Object { $_.DriveLetter } | ForEach-Object { [string]$_.DriveLetter })
    )
    $availableLetter = @("R", "S", "T", "U", "V", "W", "X", "Y", "Z") |
      Where-Object { $_ -notin $usedLetters } |
      Select-Object -First 1
    if (-not $availableLetter) {
      throw "No free drive letter is available for the bounded NTFS fixture."
    }

    $externalDrive = $availableLetter
    $vhdxPath = Join-Path $evidenceRoot "$runLabel.vhdx"
    if (Test-Path -LiteralPath $vhdxPath) {
      throw "The task-generated virtual disk path already exists: $vhdxPath"
    }
    $vhdxState.creationAttempted = $true
    try {
      Invoke-DiskPart @("create vdisk file=`"$vhdxPath`" maximum=256 type=expandable")
      $createdVhdxFile = Get-TaskOwnedVhdxFile
      $vhdxState.fileCreatedUtc = $createdVhdxFile.CreationTimeUtc
    } catch {
      if (Test-Path -LiteralPath $vhdxPath) {
        try {
          $createdVhdxFile = Get-TaskOwnedVhdxFile
          $vhdxState.fileCreatedUtc = $createdVhdxFile.CreationTimeUtc
        } catch {
          # Keep a path with unverified ownership so cleanup cannot remove unrelated data.
        }
      }
      throw
    }

    $preexistingDisks = @(Get-Disk -ErrorAction Stop)
    foreach ($disk in $preexistingDisks) {
      $uniqueId = [string]$disk.UniqueId
      if ([string]::IsNullOrWhiteSpace($uniqueId) -or $initialDiskUniqueIds.ContainsKey($uniqueId)) {
        throw "Pre-existing disk identities are missing or ambiguous; refusing VHDX provisioning."
      }
      $initialDiskUniqueIds[$uniqueId] = $true
    }

    Invoke-DiskPart @("select vdisk file=`"$vhdxPath`"", "attach vdisk")
    $vhdxState.attached = $true
    $null = Get-TaskOwnedVhdxFile
    $attachedDisk = Get-TaskVhdxDisk $vhdxPath $null $null
    if ($attachedDisk.IsOffline -or $attachedDisk.IsReadOnly -or [UInt64]$attachedDisk.Size -gt 256MB -or [UInt64]$attachedDisk.Size -eq 0) {
      throw "The attached disk is offline, read-only, or outside the approved size bound."
    }
    $vhdxState.diskUniqueId = [string]$attachedDisk.UniqueId
    $vhdxState.diskNumber = [int]$attachedDisk.Number
    if ($attachedDisk.PartitionStyle -ne "RAW") {
      throw "The task-created disk was not blank before initialization."
    }
    Initialize-Disk -UniqueId $vhdxState.diskUniqueId -PartitionStyle GPT -ErrorAction Stop | Out-Null
    $null = Get-TaskOwnedVhdxFile
    $attachedDisk = Get-TaskVhdxDisk $vhdxPath $vhdxState.diskUniqueId $vhdxState.diskNumber
    if ($attachedDisk.IsOffline -or $attachedDisk.IsReadOnly -or [UInt64]$attachedDisk.Size -gt 256MB -or [UInt64]$attachedDisk.Size -eq 0 -or $attachedDisk.PartitionStyle -ne "GPT") {
      throw "The initialized task disk failed its identity or readiness checks."
    }

    if ((Get-PSDrive -Name $externalDrive -PSProvider FileSystem -ErrorAction SilentlyContinue) -or
      (Get-Volume -DriveLetter $externalDrive -ErrorAction SilentlyContinue)) {
      throw "The selected drive letter became occupied before VHDX partition creation."
    }
    $partition = New-Partition -DiskId $vhdxState.diskUniqueId -UseMaximumSize -DriveLetter $externalDrive -ErrorAction Stop
    if ([string]$partition.DiskId -ne $vhdxState.diskUniqueId) {
      throw "The created partition does not belong to the verified task VHDX disk."
    }
    $null = Get-TaskOwnedVhdxFile
    $attachedDisk = Get-TaskVhdxDisk $vhdxPath $vhdxState.diskUniqueId $vhdxState.diskNumber
    if ($attachedDisk.IsOffline -or $attachedDisk.IsReadOnly -or [UInt64]$attachedDisk.Size -gt 256MB -or [UInt64]$attachedDisk.Size -eq 0) {
      throw "The task disk failed its identity or readiness checks before formatting."
    }
    $partitions = @(Get-Partition -DriveLetter $externalDrive -ErrorAction Stop)
    if ($partitions.Count -ne 1 -or [string]$partitions[0].DiskId -ne $vhdxState.diskUniqueId) {
      throw "The selected drive letter does not resolve to the verified task VHDX partition."
    }
    Format-Volume -Partition $partition -FileSystem NTFS -Confirm:$false -ErrorAction Stop | Out-Null
    $null = Get-TaskOwnedVhdxFile
    $attachedDisk = Get-TaskVhdxDisk $vhdxPath $vhdxState.diskUniqueId $vhdxState.diskNumber
    if ($attachedDisk.IsOffline -or $attachedDisk.IsReadOnly -or [UInt64]$attachedDisk.Size -gt 256MB -or [UInt64]$attachedDisk.Size -eq 0 -or $attachedDisk.PartitionStyle -ne "GPT") {
      throw "The formatted task disk failed its identity or readiness checks."
    }
    $partitions = @(Get-Partition -DriveLetter $externalDrive -ErrorAction Stop)
    if ($partitions.Count -ne 1 -or [string]$partitions[0].DiskId -ne $vhdxState.diskUniqueId) {
      throw "The formatted volume does not resolve to the verified task VHDX partition."
    }
    $secondaryVolume = Get-Volume -DriveLetter $externalDrive -ErrorAction Stop
    if ($secondaryVolume.FileSystem -ne "NTFS") {
      throw "The disposable volume did not format as NTFS."
    }
    if ($secondaryVolume.Size -gt 300MB) {
      throw "The disposable volume exceeded its approved 256 MB bound."
    }
    $externalBase = Join-Path "${externalDrive}:\" $runLabel
    New-Item -ItemType Directory -Path $externalBase | Out-Null
    $createdExternalRoot = $true
  }

  if ($primaryVolume.UniqueId -eq $secondaryVolume.UniqueId) {
    throw "The fixture roots did not resolve to distinct NTFS volumes."
  }

  $externalRoot = $externalBase
  $repositoryFixturesRoot = Join-Path $primaryRoot "repositories"
  $sameVolumeFixturesRoot = Join-Path $primaryRoot "same-volume"
  $externalFixturesRoot = Join-Path $externalBase "targets"
  $repositoryVolume = Get-VolumeForPath $primaryRoot
  $externalVolume = Get-VolumeForPath $externalBase
  if ($repositoryVolume.UniqueId -eq $externalVolume.UniqueId) {
    throw "The repository and target fixture volumes are not distinct."
  }

  New-Item -ItemType Directory -Path $repositoryFixturesRoot, $sameVolumeFixturesRoot, $externalFixturesRoot | Out-Null
  New-LocalUser -Name $serviceUser -Password $securePassword -AccountNeverExpires -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
  $createdServiceUser = $true
  $serviceUserSid = (Get-LocalUser -Name $serviceUser).SID.Value
  $serviceProcessQuiescenceVerified = $false
  $usersGroup = Get-LocalGroupMember -Group "Users" -ErrorAction Stop
  if (-not ($usersGroup | Where-Object { $_.SID.Value -eq $serviceUserSid })) {
    Add-LocalGroupMember -Group "Users" -Member $serviceAccount
  }
  if (Get-LocalGroupMember -Group "Administrators" | Where-Object { $_.SID.Value -eq $serviceUserSid }) {
    throw "The synthetic service identity belongs to the local Administrators group."
  }

  foreach ($fixturePath in @($repositoryFixturesRoot, $sameVolumeFixturesRoot, $externalFixturesRoot, $serviceOutputRoot)) {
    Add-PathPermission $fixturePath $serviceAccount "M"
  }
  Add-PathPermission $SourceRoot $serviceAccount "RX"

  if (Test-Path -LiteralPath $configPath) {
    throw "A task-local qualification config already exists in the source checkout."
  }
  $config = [ordered]@{
    sourceRoot = $SourceRoot
    expectedSha = $sourceSha
    repositoryFixturesRoot = $repositoryFixturesRoot
    externalFixturesRoot = $externalFixturesRoot
    sameVolumeFixturesRoot = $sameVolumeFixturesRoot
    repositoryVolumeId = $repositoryVolume.UniqueId
    externalVolumeId = $externalVolume.UniqueId
    sameVolumeId = $repositoryVolume.UniqueId
    serviceAccount = $serviceUser
    evidencePath = $serviceEvidencePath
  }
  New-Item -ItemType File -Path $configPath -ErrorAction Stop | Out-Null
  $createdConfig = $true
  $config | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $configPath -Encoding utf8
  Add-PathPermission $configPath $serviceAccount "R"

  $viteTempPath = Join-Path $SourceRoot "node_modules\.vite-temp"
  $viteTempDirectoryExistedBefore = Test-Path -LiteralPath $viteTempPath
  $sourceTreeDigestBefore = Get-DirectoryContentDigest $SourceRoot @(".git", "node_modules", ".windows-cross-volume-config.json")
  $dependencyTreeDigestBefore = Get-DirectoryContentDigest (Join-Path $SourceRoot "node_modules") @()
  $configDigestBefore = (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash.ToLowerInvariant()

  $pathEntries = @(
    (Split-Path -Parent $nodePath),
    (Split-Path -Parent $gitPath),
    (Join-Path $env:SystemRoot "System32"),
    $env:SystemRoot,
    (Join-Path $env:SystemRoot "System32\Wbem"),
    (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0")
  ) | Select-Object -Unique
  $processInfo = New-Object Diagnostics.ProcessStartInfo
  $processInfo.FileName = $nodePath
  $processInfo.WorkingDirectory = $SourceRoot
  $processInfo.UserName = $serviceUser
  $processInfo.Domain = $env:COMPUTERNAME
  $processInfo.Password = $securePassword
  $processInfo.LoadUserProfile = $true
  $processInfo.UseShellExecute = $false
  $processInfo.RedirectStandardOutput = $true
  $processInfo.RedirectStandardError = $true
  $processInfo.ArgumentList.Add((Join-Path $SourceRoot "node_modules\vitest\vitest.mjs"))
  $processInfo.ArgumentList.Add("run")
  $processInfo.ArgumentList.Add("--no-cache")
  $processInfo.ArgumentList.Add("tests/windows-cross-volume-containment.test.ts")
  $processInfo.ArgumentList.Add("--reporter=verbose")
  $processInfo.Environment.Clear()
  $processInfo.Environment["PATH"] = $pathEntries -join ";"
  $processInfo.Environment["SystemRoot"] = $env:SystemRoot
  $processInfo.Environment["windir"] = $env:SystemRoot
  $processInfo.Environment["ComSpec"] = Join-Path $env:SystemRoot "System32\cmd.exe"
  $processInfo.Environment["TEMP"] = $serviceOutputRoot
  $processInfo.Environment["TMP"] = $serviceOutputRoot
  $processInfo.Environment["USERPROFILE"] = Join-Path $env:SystemDrive "Users\$serviceUser"
  $processInfo.Environment["GIT_CONFIG_NOSYSTEM"] = "1"
  $processInfo.Environment["CI"] = "true"

  $qualificationRecord = [ordered]@{
    sourceRoot = $SourceRoot
    sourceSha = $sourceSha
    sourceNodeModules = Join-Path $SourceRoot "node_modules"
    nodeVersion = $nodeVersion
    nodeArchitecture = $nodeArchitecture
    operatingSystem = $operatingSystem.Caption
    operatingSystemArchitecture = $operatingSystem.OSArchitecture
    nodeExecutable = $nodePath
    gitExecutable = $gitPath
    runnerImage = $env:ImageVersion
    repositoryVolume = [ordered]@{ id = $repositoryVolume.UniqueId; drive = $repositoryVolume.DriveLetter; fileSystem = $repositoryVolume.FileSystem }
    externalVolume = [ordered]@{ id = $externalVolume.UniqueId; drive = $externalVolume.DriveLetter; fileSystem = $externalVolume.FileSystem }
    sameVolumeControl = [ordered]@{ id = $repositoryVolume.UniqueId; drive = $repositoryVolume.DriveLetter }
    externalVolumeProvisioning = if ($null -ne $vhdxState.fileCreatedUtc) { "bounded-disposable-vhdx-256mb" } else { "pre-existing-local-ntfs-volume" }
    volumeAttachmentModel = "second NTFS volume with its own drive-letter mount; escape paths traverse directory junctions"
    directoryMountedVolumePointExercised = $false
    vhdxPath = $vhdxPath
    vhdxCreatedByTask = $null -ne $vhdxState.fileCreatedUtc
    vhdxAttachedByTask = $vhdxState.attached
    vhdxFileOwnershipVerified = $null -ne $vhdxState.fileCreatedUtc
    vhdxDiskIdentityVerified = $null -ne $vhdxState.diskUniqueId
    vhdxDiskUniqueId = $vhdxState.diskUniqueId
    vhdxDiskNumber = $vhdxState.diskNumber
    provisioningIdentity = $windowsIdentity.Name
    provisioningWasAdministrator = $true
    serviceIdentity = $serviceAccount
    servicePrivilegeVerification = "see service-results.json"
    serviceIdentitySid = $serviceUserSid
    sourceTreeDigestBefore = $sourceTreeDigestBefore
    dependencyTreeDigestBefore = $dependencyTreeDigestBefore
    viteTempDirectoryExistedBeforeService = $viteTempDirectoryExistedBefore
    configDigestBefore = $configDigestBefore
    sourceSnapshotExclusions = @(".git", "node_modules", ".windows-cross-volume-config.json")
    dependencySnapshotExclusions = @()
    fixturePermissionGrants = "modify on synthetic repository, same-volume, external, and service-output roots; read/execute on source; Vitest result cache disabled"
  }
  $qualificationRecord | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $evidenceRoot "provisioning.json") -Encoding utf8

  $serviceProcess = [Diagnostics.Process]::Start($processInfo)
  $stdoutTask = $serviceProcess.StandardOutput.ReadToEndAsync()
  $stderrTask = $serviceProcess.StandardError.ReadToEndAsync()
  $serviceProcessOwner = Get-Process -Id $serviceProcess.Id -IncludeUserName -ErrorAction Stop
  if (-not [string]::Equals($serviceProcessOwner.UserName, $serviceAccount, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The native test process did not run as the task-created service account."
  }
  $serviceProcessOwnerVerified = $true
  if (-not $serviceProcess.WaitForExit(600000)) {
    $serviceProcess.Kill($true)
    $serviceProcess.WaitForExit()
    $serviceStdout = $stdoutTask.GetAwaiter().GetResult()
    $serviceStderr = $stderrTask.GetAwaiter().GetResult()
    Set-Content -LiteralPath $outputPath -Value $serviceStdout -Encoding utf8
    Set-Content -LiteralPath $errorPath -Value $serviceStderr -Encoding utf8
    throw "The non-administrator native containment suite exceeded its 10-minute bound."
  }
  Assert-TaskServiceIdentityQuiescent $serviceAccount
  $serviceProcessQuiescenceVerified = $true
  if (-not (Test-Path -LiteralPath $serviceOutputRoot -PathType Container)) {
    throw "The task-owned service-output directory disappeared during qualification."
  }
  $serviceStdout = $stdoutTask.GetAwaiter().GetResult()
  $serviceStderr = $stderrTask.GetAwaiter().GetResult()
  Set-Content -LiteralPath $outputPath -Value $serviceStdout -Encoding utf8
  Set-Content -LiteralPath $errorPath -Value $serviceStderr -Encoding utf8

  $viteTempDirectoryState = Remove-NewEmptyViteTempDirectory $viteTempPath $viteTempDirectoryExistedBefore
  $sourceTreeDigestAfter = Get-DirectoryContentDigest $SourceRoot @(".git", "node_modules", ".windows-cross-volume-config.json")
  $dependencyTreeDigestAfter = Get-DirectoryContentDigest (Join-Path $SourceRoot "node_modules") @()
  $configDigestAfter = (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($viteTempDirectoryExistedBefore) {
    $viteTempDirectoryRestored = $viteTempDirectoryState.presentAfterService -and
      $viteTempDirectoryState.pathIsOrdinaryDirectory
  } else {
    $viteTempDirectoryRestored = -not $viteTempDirectoryState.presentAfterService -or
      $viteTempDirectoryState.removedNewEmptyDirectory
  }
  $integrityRecord = [ordered]@{
    sourceTreeDigestBefore = $sourceTreeDigestBefore
    sourceTreeDigestAfter = $sourceTreeDigestAfter
    dependencyTreeDigestBefore = $dependencyTreeDigestBefore
    dependencyTreeDigestAfter = $dependencyTreeDigestAfter
    viteTempDirectoryState = $viteTempDirectoryState
    viteTempDirectoryRestored = $viteTempDirectoryRestored
    serviceProcessOwnerVerified = $serviceProcessOwnerVerified
    configDigestBefore = $configDigestBefore
    configDigestAfter = $configDigestAfter
    sourceAndDependencyContentsUnchanged = ($sourceTreeDigestBefore -eq $sourceTreeDigestAfter -and $dependencyTreeDigestBefore -eq $dependencyTreeDigestAfter)
    configurationUnchanged = ($configDigestBefore -eq $configDigestAfter)
  }
  $integrityRecord | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $evidenceRoot "execution-integrity.json") -Encoding utf8
  if (-not $integrityRecord.sourceAndDependencyContentsUnchanged -or -not $integrityRecord.configurationUnchanged -or -not $integrityRecord.viteTempDirectoryRestored) {
    throw "The non-administrator test process changed source, dependencies, or qualification configuration."
  }

  if (-not (Test-Path -LiteralPath $serviceEvidencePath)) {
    throw "The non-administrator test process did not write its fixture evidence."
  }
  $serviceEvidence = Get-Content -LiteralPath $serviceEvidencePath -Raw | ConvertFrom-Json
  if ($serviceEvidence.source.administratorsGroupMember -ne $false) {
    throw "The native service test token contains the local Administrators SID."
  }
  $qualificationRecord.servicePrivilegeVerification = "verified non-administrator in service-results.json"
  $qualificationRecord | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $evidenceRoot "provisioning.json") -Encoding utf8
  $expectedServices = @(
    "FileReader.read",
    "FileWriter.write-existing",
    "FileWriter.write-create-dirs",
    "CleanupService.cleanup",
    "GitOperationsService.stage",
    "GitOperationsService.restorePaths",
    "readSafeRunArtifact",
    "writeSafeRunJson",
    "DelegationInteractionStore.readQuestion",
    "AgentReplyService.write",
    "DelegationInteractionStore.writeQuestion"
  )
  $outcomes = @{}
  foreach ($result in $serviceEvidence.containment) {
    $outcomes[[string]$result.service] = [string]$result.outcome
  }
  $crossVolumeRecords = @($serviceEvidence.containment | Where-Object { $_.service -in $expectedServices })
  $invalidPathEvidence = @($crossVolumeRecords | Where-Object {
    -not $_.relativeTargetIsAbsolute -or $_.repositoryVolumeId -eq $_.externalVolumeId
  })
  if ($invalidPathEvidence.Count -gt 0 -or $crossVolumeRecords.Count -ne $expectedServices.Count) {
    throw "The service cases did not all resolve to a distinct volume and an absolute Windows relative-path result."
  }
  $invalidExternalFixtureIntegrity = @($crossVolumeRecords | Where-Object {
    $_.externalFixtureIntegrityPreserved -ne $true -or
    -not $_.externalFixtureInventoryBefore -or
    -not $_.externalFixtureInventoryAfter -or
    $_.externalFixtureInventoryBefore.sha256 -ne $_.externalFixtureInventoryAfter.sha256
  })
  if ($invalidExternalFixtureIntegrity.Count -gt 0) {
    throw "A rejected service operation changed or failed to inventory its external fixture."
  }
  $sameVolumeRecord = $serviceEvidence.containment | Where-Object { $_.service -eq "FileReader.read-same-volume-sibling" } | Select-Object -First 1
  if (-not $sameVolumeRecord -or $sameVolumeRecord.outcome -ne "rejected" -or $sameVolumeRecord.relativeTargetIsAbsolute -or $sameVolumeRecord.repositoryVolumeId -ne $sameVolumeRecord.targetVolumeId) {
    throw "The same-volume sibling control did not prove canonical path rejection independently of volume identity."
  }
  $controlEvidence = $serviceEvidence.controls
  if (-not $controlEvidence.externalJunctionReadWrite -or -not $controlEvidence.externalJunctionDelete -or -not $controlEvidence.inRootReadWrite -or -not $controlEvidence.cleanupDelete -or -not $controlEvidence.gitStage -or -not $controlEvidence.gitRestore -or -not $controlEvidence.interactionStoreWrite) {
    throw "The fixture permissions, in-root service controls, or Git initialization control failed."
  }

  if ($serviceProcess.ExitCode -ne 0) {
    throw "The candidate native cross-volume containment suite failed. See the preserved service logs."
  }
  $missedServices = @($expectedServices | Where-Object { $outcomes[$_] -ne "rejected" })
  if ($missedServices.Count -gt 0) {
    throw "The candidate did not record containment rejection for: $($missedServices -join ', ')."
  }
  $externalReplyMutation = $serviceEvidence.containment |
    Where-Object { $_.service -eq "AgentReplyService.write" -and $_.externalReplyCreated } |
    Select-Object -First 1
  if ($externalReplyMutation) {
    throw "The candidate created an external AgentReplyService reply before rejecting the path."
  }

  $qualifiedRecord = [ordered]@{
    status = "candidate-native-containment-passed"
    sourceSha = $sourceSha
    sourceRoot = $SourceRoot
    nodeVersion = $nodeVersion
    nodeArchitecture = $nodeArchitecture
    repositoryVolumeId = $repositoryVolume.UniqueId
    externalVolumeId = $externalVolume.UniqueId
    volumeAttachmentModel = "second NTFS volume with its own drive-letter mount; escape paths traverse directory junctions"
    directoryMountedVolumePointExercised = $false
    vhdxAttachedByTask = $vhdxState.attached
    vhdxFileOwnershipVerified = $null -ne $vhdxState.fileCreatedUtc
    vhdxDiskIdentityVerified = $null -ne $vhdxState.diskUniqueId
    vhdxDiskUniqueId = $vhdxState.diskUniqueId
    serviceExitCode = $serviceProcess.ExitCode
    integrity = $integrityRecord
    services = $serviceEvidence.containment
    controls = $serviceEvidence.controls
    evidenceFiles = @("provisioning.json", "service-results.json", "service.stdout.log", "service.stderr.log", "execution-integrity.json", "cleanup.json")
  }
} finally {
  $cleanupFailures = [Collections.Generic.List[string]]::new()

  if ($serviceProcess) {
    try {
      if (-not $serviceProcess.HasExited) {
        $serviceProcess.Kill($true)
        $serviceProcess.WaitForExit()
      }
    } catch {
      $cleanupFailures.Add("Service process stop: $($_.Exception.Message)")
    }
  }

  if ($serviceUserSid -and -not $serviceProcessQuiescenceVerified) {
    try {
      Assert-TaskServiceIdentityQuiescent $serviceAccount
      $serviceProcessQuiescenceVerified = $true
    } catch {
      $serviceAclCleanupVerified = $false
      $cleanupFailures.Add("Service process quiescence: $($_.Exception.Message)")
    }
  }

  # Preserve service-authored results before deleting the scratch tree. If preservation or
  # deletion fails, retain diagnostics, clear the service grant where possible, and fail the run.
  if ($createdServiceOutputRoot) {
    if (-not $serviceProcessQuiescenceVerified) {
      $serviceOutputCleanupFailed = $true
    } elseif (-not (Test-Path -LiteralPath $serviceOutputRoot -PathType Container)) {
      $serviceOutputCleanupFailed = $true
      $cleanupFailures.Add("The task-owned service-output path is missing or is not a directory before evidence preservation.")
      if ($serviceUserSid -and (Test-Path -LiteralPath $serviceOutputRoot)) {
        try {
          Reset-TaskPathPermission $serviceOutputRoot $serviceUserSid
        } catch {
          $serviceAclCleanupVerified = $false
          $cleanupFailures.Add("Service output ACL cleanup: $($_.Exception.Message)")
        }
      }
    } else {
      $serviceOutputCanBeRemoved = $true
      if (Test-Path -LiteralPath $serviceEvidencePath) {
        $serviceEvidenceCopyStarted = $false
        try {
          if (Test-Path -LiteralPath $evidencePath) {
            throw "The task evidence destination already exists."
          }
          $serviceEvidenceCopyStarted = $true
          $serviceEvidenceBytes = [IO.File]::ReadAllBytes($serviceEvidencePath)
          [IO.File]::WriteAllBytes($evidencePath, $serviceEvidenceBytes)
          $serviceEvidenceDestinationOwned = $true
          $serviceEvidenceSourceHash = (Get-FileHash -LiteralPath $serviceEvidencePath -Algorithm SHA256).Hash
          $serviceEvidenceArtifactHash = (Get-FileHash -LiteralPath $evidencePath -Algorithm SHA256).Hash
          if ($serviceEvidenceSourceHash -ne $serviceEvidenceArtifactHash) {
            throw "The preserved service evidence does not match the service output."
          }
        } catch {
          if ($serviceEvidenceCopyStarted -and (Test-Path -LiteralPath $evidencePath)) {
            $serviceEvidenceDestinationOwned = $true
          }
          $serviceOutputCanBeRemoved = $false
          $serviceOutputCleanupFailed = $true
          $cleanupFailures.Add("Service evidence preservation: $($_.Exception.Message)")
        }
      } else {
        $serviceOutputCanBeRemoved = $false
        $serviceOutputCleanupFailed = $true
        $cleanupFailures.Add("The service process did not produce result evidence to preserve.")
      }
      if ($serviceOutputCanBeRemoved) {
        try {
          # The hash-verified copy is retained above; delete the service-owned scratch tree before checking retained evidence ACLs.
          Remove-TaskDirectory $serviceOutputRoot
        } catch {
          $serviceOutputCanBeRemoved = $false
          $serviceOutputCleanupFailed = $true
          $cleanupFailures.Add("Service output cleanup: $($_.Exception.Message)")
        }
      }
      if ($serviceEvidenceDestinationOwned -and $serviceUserSid) {
        if (Test-Path -LiteralPath $evidencePath) {
          try {
            # The disposable service output is gone, so reset and verify only the retained evidence tree.
            Reset-TaskPathPermission $evidenceRoot $serviceUserSid
          } catch {
            $serviceAclCleanupVerified = $false
            $serviceOutputCanBeRemoved = $false
            $serviceOutputCleanupFailed = $true
            $cleanupFailures.Add("Service evidence tree ACL cleanup: $($_.Exception.Message)")
          }
        } else {
          $serviceOutputCleanupFailed = $true
          $cleanupFailures.Add("The preserved service evidence disappeared before ACL cleanup.")
        }
      }
      if (-not $serviceOutputCanBeRemoved -and $serviceUserSid -and (Test-Path -LiteralPath $serviceOutputRoot)) {
        try {
          Reset-TaskPathPermission $serviceOutputRoot $serviceUserSid
        } catch {
          $serviceAclCleanupVerified = $false
          $cleanupFailures.Add("Service output ACL cleanup: $($_.Exception.Message)")
        }
      }
    }
    $serviceOutputRootRemoved = -not (Test-Path -LiteralPath $serviceOutputRoot)
  }

  # These roots hold only fixtures created for this run; deleting them removes their inherited service grants.
  if ($createdPrimaryRoot -and $serviceProcessQuiescenceVerified) {
    try {
      Remove-TaskDirectory $primaryRoot
    } catch {
      $cleanupFailures.Add("Primary fixture cleanup: $($_.Exception.Message)")
      if ($serviceUserSid -and (Test-Path -LiteralPath $primaryRoot)) {
        try {
          Remove-PathPermission $primaryRoot $serviceUserSid
        } catch {
          $serviceAclCleanupVerified = $false
          $cleanupFailures.Add("Temporary service ACL cleanup for ${primaryRoot}: $($_.Exception.Message)")
        }
      }
    }
  }
  if ($createdExternalRoot -and $serviceProcessQuiescenceVerified) {
    try {
      Remove-TaskDirectory $externalRoot
    } catch {
      $cleanupFailures.Add("External fixture cleanup: $($_.Exception.Message)")
      if ($serviceUserSid -and (Test-Path -LiteralPath $externalRoot)) {
        try {
          Remove-PathPermission $externalRoot $serviceUserSid
        } catch {
          $serviceAclCleanupVerified = $false
          $cleanupFailures.Add("Temporary service ACL cleanup for ${externalRoot}: $($_.Exception.Message)")
        }
      }
    }
  }

  if ($createdServiceUser -and $serviceUserSid -and $serviceProcessQuiescenceVerified) {
    if (Test-Path -LiteralPath $SourceRoot) {
      try {
        # The source grant is inheritable from this root, so remove and verify only its root entry.
        Remove-PathPermission $SourceRoot $serviceUserSid -RootOnly
      } catch {
        $serviceAclCleanupVerified = $false
        $cleanupFailures.Add("Temporary service ACL cleanup for ${SourceRoot}: $($_.Exception.Message)")
      }
    }
  }

  if ($createdServiceUser -and $serviceProcessQuiescenceVerified) {
    try {
      $createdUser = Get-LocalUser -Name $serviceUser -ErrorAction Stop
      $createdUserSid = $createdUser.SID.Value
      Remove-LocalUser -Name $serviceUser -ErrorAction Stop
      if (Get-LocalUser -Name $serviceUser -ErrorAction SilentlyContinue) {
        throw "The task-created service account still exists."
      }
      $profiles = @(Get-CimInstance Win32_UserProfile -ErrorAction Stop |
        Where-Object { $_.SID -eq $createdUserSid -and -not $_.Special })
      foreach ($profile in $profiles) {
        if ($profile.Loaded) {
          throw "The task-created service profile is still loaded."
        }
        Remove-CimInstance -InputObject $profile -ErrorAction Stop
      }
      if (Get-CimInstance Win32_UserProfile -ErrorAction Stop | Where-Object { $_.SID -eq $createdUserSid -and -not $_.Special }) {
        throw "The task-created service profile still exists."
      }
    } catch {
      $cleanupFailures.Add("Service account cleanup: $($_.Exception.Message)")
    }
  }

  if ($createdConfig -and $serviceProcessQuiescenceVerified) {
    try {
      Remove-Item -LiteralPath $configPath -Force -ErrorAction Stop
      if (Test-Path -LiteralPath $configPath) {
        throw "The task-created qualification config still exists."
      }
    } catch {
      $cleanupFailures.Add("Qualification config cleanup: $($_.Exception.Message)")
    }
  }

  $vhdxState.attached = $null
  $vhdxState.attachmentStateVerified = $false
  if ($null -ne $vhdxState.fileCreatedUtc -and $vhdxPath -and (Test-Path -LiteralPath $vhdxPath) -and $serviceProcessQuiescenceVerified) {
    try {
      $null = Get-TaskOwnedVhdxFile
      $diskImages = @(Get-DiskImage -ImagePath $vhdxPath -ErrorAction Stop)
      if ($diskImages.Count -ne 1) {
        throw "The task-owned virtual disk image did not resolve exactly once during cleanup."
      }
      $vhdxState.attached = [bool]$diskImages[0].Attached
      $vhdxState.attachmentStateVerified = $true
      if ($diskImages[0].Attached) {
        $null = Get-TaskOwnedVhdxFile
        $taskDisk = Get-TaskVhdxDisk $vhdxPath $vhdxState.diskUniqueId $vhdxState.diskNumber
        $vhdxState.diskUniqueId = [string]$taskDisk.UniqueId
        $vhdxState.diskNumber = [int]$taskDisk.Number
        if ($taskDisk.IsOffline -or $taskDisk.IsReadOnly -or [UInt64]$taskDisk.Size -gt 256MB -or [UInt64]$taskDisk.Size -eq 0) {
          throw "The task disk failed its identity or readiness checks before detach."
        }
        $detachScript = Join-Path $evidenceRoot "detach-diskpart.txt"
        Set-Content -LiteralPath $detachScript -Value @("select vdisk file=`"$vhdxPath`"", "detach vdisk", "exit") -Encoding Ascii
        $vhdxState.attached = $null
        $vhdxState.attachmentStateVerified = $false
        $detachOutput = & diskpart.exe /s $detachScript 2>&1
        $detachExitCode = $LASTEXITCODE
        $detachOutput | Add-Content -LiteralPath (Join-Path $evidenceRoot "diskpart.log") -Encoding utf8
        $remainingDiskImages = @(Get-DiskImage -ImagePath $vhdxPath -ErrorAction Stop)
        if ($remainingDiskImages.Count -ne 1) {
          throw "The task-owned virtual disk image attachment state could not be verified after detach."
        }
        $vhdxState.attached = [bool]$remainingDiskImages[0].Attached
        $vhdxState.attachmentStateVerified = $true
        if ($detachExitCode -ne 0 -or ($detachOutput | Where-Object { $_ -match "DiskPart has encountered an error|Virtual Disk Service error" })) {
          throw "DiskPart could not detach the task-created virtual disk."
        }
        if ($vhdxState.attached) {
          throw "The task-created virtual disk remains attached after detach."
        }
      }
      $vhdxState.attached = $null
      $vhdxState.attachmentStateVerified = $false
      $remainingDiskImages = @(Get-DiskImage -ImagePath $vhdxPath -ErrorAction Stop)
      if ($remainingDiskImages.Count -ne 1) {
        throw "The task-owned virtual disk image attachment state could not be verified before removal."
      }
      $vhdxState.attached = [bool]$remainingDiskImages[0].Attached
      $vhdxState.attachmentStateVerified = $true
      if ($vhdxState.attached) {
        throw "The task-created virtual disk remains attached."
      }
      $null = Get-TaskOwnedVhdxFile
      Remove-Item -LiteralPath $vhdxPath -Force -ErrorAction Stop
      if (Test-Path -LiteralPath $vhdxPath) {
        throw "The task-created virtual disk file still exists."
      }
    } catch {
      $cleanupFailures.Add("Virtual disk cleanup: $($_.Exception.Message)")
    }
  } elseif ($vhdxState.creationAttempted -and $vhdxPath -and (Test-Path -LiteralPath $vhdxPath) -and $null -eq $vhdxState.fileCreatedUtc) {
    $cleanupFailures.Add("The VHDX file remains because its task ownership could not be verified.")
  }

  try {
    $passwordGenerator.Dispose()
  } catch {
    $cleanupFailures.Add("Provisioning credential cleanup: $($_.Exception.Message)")
  }

  if ($createdEvidenceRoot) {
    try {
      $configPresent = [bool](Test-Path -LiteralPath $configPath)
      $primaryRootPresent = $false
      if ($createdPrimaryRoot) {
        $primaryRootPresent = [bool](Test-Path -LiteralPath $primaryRoot)
      }
      $externalRootPresent = $false
      if ($createdExternalRoot) {
        $externalRootPresent = [bool](Test-Path -LiteralPath $externalRoot)
      }
      $vhdxPresent = $false
      if ($vhdxPath) {
        $vhdxPresent = [bool](Test-Path -LiteralPath $vhdxPath)
      }
      $cleanupRecord = [ordered]@{
        status = if ($cleanupFailures.Count -eq 0) { "clean" } else { "failed" }
        errors = $cleanupFailures.ToArray()
        serviceProcessesQuiesced = $serviceProcessQuiescenceVerified
        temporaryServiceAclGrantsRemoved = $serviceAclCleanupVerified
        serviceAclVerification = $serviceAclVerification.ToArray()
        serviceAccountRemoved = -not [bool](Get-LocalUser -Name $serviceUser -ErrorAction SilentlyContinue)
        taskConfigRemoved = -not $createdConfig -or -not $configPresent
        serviceOutputRootRemoved = -not $createdServiceOutputRoot -or $serviceOutputRootRemoved
        preexistingConfigPreserved = -not $createdConfig -and $configPresent
        primaryFixtureRootRemoved = -not $createdPrimaryRoot -or -not $primaryRootPresent
        externalFixtureRootRemoved = -not $createdExternalRoot -or -not $externalRootPresent
        virtualDiskRemoved = -not $vhdxPresent
        virtualDiskFileOwnershipVerified = $null -ne $vhdxState.fileCreatedUtc
        virtualDiskIdentityVerified = $null -ne $vhdxState.diskUniqueId
        virtualDiskAttachedAtCleanup = $vhdxState.attached
        virtualDiskAttachmentStateVerified = $vhdxState.attachmentStateVerified
        virtualDiskPreservedForUnverifiedOwnership = $vhdxState.creationAttempted -and $vhdxPresent -and $null -eq $vhdxState.fileCreatedUtc
      }
      $cleanupRecord | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $evidenceRoot "cleanup.json") -Encoding utf8
    } catch {
      $cleanupFailures.Add("Cleanup evidence recording: $($_.Exception.Message)")
    }
  }

  if ($cleanupFailures.Count -gt 0) {
    throw "Qualification cleanup failed: $($cleanupFailures -join '; ')."
  }
}

if ($integrityRecord) {
  $integrityRecord["temporaryServiceAclGrantsRemoved"] = $serviceAclCleanupVerified
  $integrityRecord | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $evidenceRoot "execution-integrity.json") -Encoding utf8
}
$qualifiedRecord | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $evidenceRoot "qualification.json") -Encoding utf8
Write-Output "Windows cross-volume containment qualification: $($qualifiedRecord.status)"
Write-Output "Evidence: $evidenceRoot"
