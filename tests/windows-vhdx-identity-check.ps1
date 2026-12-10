param(
  [Parameter(Mandatory = $true)]
  [string]$QualificationScriptPath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# Load only the identity function and replace storage cmdlets with synthetic objects.
$script:syntheticDiskId = "issue85-synthetic-disk-identity"
$script:syntheticDiskNumber = 9182
$script:syntheticImagePath = [IO.Path]::GetFullPath((Join-Path ([IO.Path]::GetTempPath()) "issue85-synthetic.vhdx"))
$script:initialDiskUniqueIds = @{}

function Get-DiskImage {
  [CmdletBinding()]
  param([string]$ImagePath)

  if (-not [string]::Equals($ImagePath, $script:syntheticImagePath, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The controlled image path did not match the synthetic fixture."
  }

  [pscustomobject]@{
    Attached = $true
    ImagePath = $script:syntheticImagePath
  }
}

function Get-Disk {
  [CmdletBinding()]
  param(
    [Parameter(ValueFromPipeline = $true)]
    [object]$Image,
    [string]$UniqueId
  )

  process {
    if ($PSBoundParameters.ContainsKey("UniqueId") -and $UniqueId -ne $script:syntheticDiskId) {
      return
    }

    [pscustomobject]@{
      Number = $script:syntheticDiskNumber
      UniqueId = $script:syntheticDiskId
    }
  }
}

$tokens = $null
$parseErrors = $null
$scriptAst = [System.Management.Automation.Language.Parser]::ParseFile(
  $QualificationScriptPath,
  [ref]$tokens,
  [ref]$parseErrors
)
if ($parseErrors.Count -ne 0) {
  throw "The qualification script could not be parsed for the controlled identity check."
}

$functionAst = $scriptAst.Find({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -ceq "Get-TaskVhdxDisk"
}, $true)
if ($null -eq $functionAst) {
  throw "The qualification script does not define Get-TaskVhdxDisk."
}
. ([scriptblock]::Create($functionAst.Extent.Text))

$initial = Get-TaskVhdxDisk -ImagePath $script:syntheticImagePath -ExpectedUniqueId $null -ExpectedDiskNumber $null
if ($initial.UniqueId -ne $script:syntheticDiskId -or [int]$initial.Number -ne $script:syntheticDiskNumber) {
  throw "Initial identity discovery returned an unexpected synthetic disk."
}

$matching = Get-TaskVhdxDisk -ImagePath $script:syntheticImagePath -ExpectedUniqueId $script:syntheticDiskId -ExpectedDiskNumber $script:syntheticDiskNumber
if ($matching.UniqueId -ne $script:syntheticDiskId -or [int]$matching.Number -ne $script:syntheticDiskNumber) {
  throw "A matching expected disk identity was rejected."
}

$identityMismatchRejected = $false
try {
  Get-TaskVhdxDisk -ImagePath $script:syntheticImagePath -ExpectedUniqueId "issue85-unexpected-disk-identity" -ExpectedDiskNumber $script:syntheticDiskNumber | Out-Null
} catch {
  $identityMismatchRejected = $_.Exception.Message -eq "The attached disk identity changed during qualification."
}
if (-not $identityMismatchRejected) {
  throw "A mismatched expected disk identity was not rejected by the identity guard."
}

$diskNumberMismatchRejected = $false
try {
  Get-TaskVhdxDisk -ImagePath $script:syntheticImagePath -ExpectedUniqueId $script:syntheticDiskId -ExpectedDiskNumber ($script:syntheticDiskNumber + 1) | Out-Null
} catch {
  $diskNumberMismatchRejected = $_.Exception.Message -eq "The attached disk number changed during qualification."
}
if (-not $diskNumberMismatchRejected) {
  throw "A mismatched expected disk number was not rejected by the identity guard."
}

[pscustomobject]@{
  InitialIdentityDiscovery = $true
  MatchingIdentityAccepted = $true
  MismatchedIdentityRejected = $identityMismatchRejected
  MismatchedDiskNumberRejected = $diskNumberMismatchRejected
  StorageCommandsMocked = $true
} | ConvertTo-Json -Compress
