[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$output = Join-Path $repo "build\windows\shared-cli"
New-Item -ItemType Directory -Force -Path $output | Out-Null
$stage = Join-Path $output ("payload-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $stage | Out-Null

try {
    if (!(Test-Path -LiteralPath (Join-Path $repo "node_modules\.bin\tsc.cmd") -PathType Leaf)) {
        & npm.cmd --prefix $repo ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "Build dependency installation failed." }
    }
    & npm.cmd --prefix $repo run build
    if ($LASTEXITCODE -ne 0) { throw "CLI build failed." }
    foreach ($name in "package.json", "package-lock.json", "dist") {
        Copy-Item -LiteralPath (Join-Path $repo $name) -Destination $stage -Recurse
    }
    & npm.cmd --prefix $stage ci --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "CLI dependency installation failed." }

    $bin = Join-Path $stage "bin"
    New-Item -ItemType Directory -Path $bin | Out-Null
    Copy-Item -LiteralPath (Get-Command node.exe -ErrorAction Stop).Source -Destination $bin

    $cloudflared = Join-Path $repo "desktop\src-tauri\target\debug\c2c-runtime\bin\cloudflared.exe"
    if (!(Test-Path -LiteralPath $cloudflared -PathType Leaf)) {
        $cloudflared = Join-Path $bin "cloudflared.exe"
        Invoke-WebRequest -Uri "https://github.com/cloudflare/cloudflared/releases/download/2026.10.7/cloudflared-windows-amd64.exe" -OutFile $cloudflared
    }
    if ((Get-FileHash -LiteralPath $cloudflared -Algorithm SHA256).Hash -ine
        "2493dbc168923bb3e59e5e7716f71deced92992eea9acd6e9d74f84ac7751343") {
        throw "Cloudflare executable SHA-256 mismatch."
    }
    if ($cloudflared -ne (Join-Path $bin "cloudflared.exe")) {
        Copy-Item -LiteralPath $cloudflared -Destination $bin
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = Join-Path $stage "..\$([IO.Path]::GetFileName($stage)).zip"
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, [IO.Path]::GetFullPath($zip),
        [IO.Compression.CompressionLevel]::Fastest, $false)
    Move-Item -LiteralPath $zip -Destination (Join-Path $output "c2c-cli.zip") -Force
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
}
