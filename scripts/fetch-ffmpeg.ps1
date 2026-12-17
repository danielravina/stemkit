$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root "extras\ffmpeg-win"
New-Item -ItemType Directory -Force -Path $out | Out-Null

$existing = Join-Path $out "ffmpeg.exe"
if (Test-Path $existing) {
    $buildconf = (& $existing -hide_banner -buildconf 2>&1 | Out-String)
    if ($LASTEXITCODE -eq 0 -and $buildconf -match '--enable-libsoxr') {
        Write-Host "ffmpeg with libsoxr already present: $existing"
        & $existing -version | Select-Object -First 1
        exit 0
    }

    Write-Host "existing ffmpeg lacks libsoxr support; replacing it..."
    Remove-Item -Force $existing
}

$zip = Join-Path $env:TEMP "ffmpeg-btbn.zip"
$tmpExtract = Join-Path $env:TEMP "ffmpeg-extract"

# FFmpeg-Builds moved from BtbN/FFmpeg-Builds to FFmpeg-Builds/FFmpeg-Builds.
# Use the rolling "latest" tag explicitly: the /releases/latest/download
# shortcut resolves to the newest autobuild, whose assets carry versioned
# names, so it 404s. Keep a list of candidates and fall back to the API if
# the asset is ever renamed.
$urls = @(
    "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"
)

$downloaded = $false
foreach ($url in $urls) {
    try {
        Write-Host "downloading $url ..."
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
        $downloaded = $true
        break
    } catch {
        Write-Warning "download failed from ${url}: $($_.Exception.Message)"
    }
}

if (-not $downloaded) {
    Write-Host "resolving the win64 gpl asset through the GitHub API..."
    $headers = @{ "User-Agent" = "stemkit" }
    # the release job exports GH_TOKEN; without it the API is rate-limited
    if ($env:GH_TOKEN) { $headers["Authorization"] = "Bearer $env:GH_TOKEN" }
    $release = Invoke-RestMethod -Headers $headers -Uri "https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases/tags/latest"
    $asset = $release.assets | Where-Object { $_.name -match '^ffmpeg-.*-win64-gpl\.zip$' } | Select-Object -First 1
    if (-not $asset) { throw "no win64 gpl ffmpeg asset found in the latest FFmpeg-Builds release" }
    Write-Host "downloading $($asset.browser_download_url) ..."
    Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $zip
}

if (Test-Path $tmpExtract) { Remove-Item -Recurse -Force $tmpExtract }
Expand-Archive -Path $zip -DestinationPath $tmpExtract -Force

$exe = Get-ChildItem $tmpExtract -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
if (-not $exe) { throw "ffmpeg.exe not found inside archive" }

Copy-Item $exe.FullName $existing -Force
Remove-Item -Recurse -Force $tmpExtract
Remove-Item -Force $zip

$buildconf = (& $existing -hide_banner -buildconf 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $buildconf -notmatch '--enable-libsoxr') {
    Remove-Item -Force $existing
    throw "downloaded ffmpeg does not include libsoxr support"
}

& $existing -version | Select-Object -First 1
Write-Host "saved to $existing"
