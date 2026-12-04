[CmdletBinding()]
param(
    [switch]$DebugBuild,
    [ValidatePattern('^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$')]
    [string]$Version
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$packageVersion = (Get-Content -LiteralPath (Join-Path $repo "package.json") -Raw | ConvertFrom-Json).version
if ($Version -and $Version -cne $packageVersion) { throw "The installer version must match CLI version $packageVersion." }
$output = Join-Path $repo "build\windows\shared-cli"
& (Join-Path $PSScriptRoot "build-windows-cli-payload.ps1")
foreach ($name in "Install-C2CCli.ps1", "windows-cli-commands.ps1") {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $output -Force
}

$tauriArgs = @("build", "--features", "shared-cli", "--bundles", "nsis",
    "--config", "src-tauri/tauri.release.nsis.conf.json")
if ($DebugBuild) { $tauriArgs += "--debug" }
$desktop = Join-Path $repo "desktop"
Push-Location $desktop
$previousPayload = $env:C2C_INSTALLER_PAYLOAD_DIR
$env:C2C_INSTALLER_PAYLOAD_DIR = $output
try {
    & (Join-Path $desktop "node_modules\.bin\tauri.cmd") @tauriArgs
    if ($LASTEXITCODE -ne 0) { throw "Tauri NSIS installer build failed." }
} finally {
    $env:C2C_INSTALLER_PAYLOAD_DIR = $previousPayload
    Pop-Location
}
