[CmdletBinding()]
param(
    [string]$Payload,
    [string]$ExpectedVersion,
    [switch]$Update
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$installRoot = Join-Path $env:LOCALAPPDATA "Programs\ChatGPT To Codex"
$parent = Split-Path -Parent $installRoot
$shimScript = Join-Path $PSScriptRoot "windows-cli-commands.ps1"

function Read-CliStatus([string]$Directory) {
    $output = & (Join-Path $Directory "bin\node.exe") (Join-Path $Directory "dist\cli.js") status 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Could not read the installed CLI's server status." }
    $json = $output -join "`n"
    if (!$json.TrimStart().StartsWith("[")) { throw "Unexpected CLI status response." }
    $json | ConvertFrom-Json
}

function Assert-ServersStopped([string]$Directory) {
    $instances = Read-CliStatus $Directory
    foreach ($instance in $instances) {
        if ($instance.alive -eq $true -or
            ($instance.PSObject.Properties["tunnelAlive"] -and $instance.tunnelAlive -eq $true)) {
            throw "Stop the running C2C server and tunnel before updating."
        }
    }
}

function Test-CompatibleCli([string]$Directory) {
    $node = Join-Path $Directory "bin\node.exe"
    $cli = Join-Path $Directory "dist\cli.js"
    if (!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath $cli -PathType Leaf)) {
        return $false
    }
    try {
        $output = & $node $cli desktop-bridge 2>$null
        if ($LASTEXITCODE -ne 0) { return $false }
        $bridge = $output -join "`n" | ConvertFrom-Json
        return ($bridge.protocol -eq 1 -and (!$ExpectedVersion -or
            ($bridge.PSObject.Properties["version"] -and $bridge.version -ceq $ExpectedVersion)))
    } catch {
        return $false
    }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
New-Item -ItemType Directory -Force -Path $parent | Out-Null
$lockFile = Join-Path $parent ".c2c-cli-install.lock"
$lock = [IO.File]::Open($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$id = [Guid]::NewGuid().ToString("N")
$stage = Join-Path $parent "c2c-cli-stage-$id"
$backup = Join-Path $parent "C2C-cli-backup-$id"
try {
    $existing = Test-Path -LiteralPath $installRoot
    if ($existing) {
        $entry = Get-Item -LiteralPath $installRoot -Force
        if (!$entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "The CLI installation path is not an ordinary directory."
        }
        if (!$Update) {
            if (!(Test-CompatibleCli $installRoot)) {
                Write-Output "Existing C2C CLI preserved. To upgrade from the repository, pass -Update."
                exit 2
            }
            Write-Output "Existing compatible C2C CLI preserved."
            exit 0
        }
        Assert-ServersStopped $installRoot
    } else {
        foreach ($name in "c2c", "chatgpt2codex") {
            if (Get-Command $name -ErrorAction SilentlyContinue) {
                Write-Output "An existing CLI command uses a different installation. It was preserved."
                exit 2
            }
        }
    }

    if (!$Payload) {
        & (Join-Path $PSScriptRoot "build-windows-cli-payload.ps1")
        $Payload = Join-Path $PSScriptRoot "..\build\windows\shared-cli\c2c-cli.zip"
    }
    [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path -LiteralPath $Payload).Path, $stage)
    if (!(Test-CompatibleCli $stage)) { throw "The CLI installation payload failed its compatibility check." }

    if ($existing) {
        # Retain the existing launcher and assets. CLI code and dependencies
        # come entirely from the incoming package.
        & robocopy.exe $installRoot $stage /E /XC /XN /XO /XD dist node_modules /XJ /R:0 /W:0 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "Could not preserve the existing installation files." }
        Assert-ServersStopped $installRoot
        [IO.Directory]::Move($installRoot, $backup)
    }

    $published = $false
    try {
        [IO.Directory]::Move($stage, $installRoot)
        $published = $true
        if (!(Test-CompatibleCli $installRoot)) { throw "The installed CLI failed its compatibility check." }
        Read-CliStatus $installRoot | Out-Null
        if (!$existing) { & $shimScript -Install | Out-Null }
        $launcher = Get-Command c2c -ErrorAction SilentlyContinue
        $expected = Join-Path $env:LOCALAPPDATA "C2C-CLI-Shims\c2c.cmd"
        if ($launcher -and $launcher.CommandType -eq "Application" -and $launcher.Source -ieq $expected) {
            $protocol = & $launcher.Source desktop-bridge 2>$null | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0 -or $protocol.protocol -ne 1) {
                throw "The c2c command does not use the updated CLI."
            }
        }
    } catch {
        if ($published) { [IO.Directory]::Move($installRoot, $stage) }
        if ($existing) { [IO.Directory]::Move($backup, $installRoot) }
        throw
    }
    if ($existing) {
        Write-Output "C2C CLI updated. Previous installation: $backup"
    } else {
        Write-Output "C2C CLI installed. Open a new terminal to use c2c."
    }
} finally {
    try {
        if (Test-Path -LiteralPath $stage) {
            Remove-Item -LiteralPath $stage -Recurse -Force
        }
    } finally {
        $lock.Dispose()
    }
}
