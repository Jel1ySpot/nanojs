# Exercise the checkout installer offline using a locally built njx.
param([string]$Njx = "$PSScriptRoot\..\target\debug\njx.exe")
$ErrorActionPreference = 'Stop'
$dir = Join-Path ([IO.Path]::GetTempPath()) ("njx install " + [guid]::NewGuid())
$previous = @{}
foreach ($key in 'NJX_ROOT', 'NJX_INSTALL_DIR', 'NJX_NO_MODIFY_PATH', 'FIXTURES', 'HTTPS_PROXY', 'NO_PROXY') {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key)
}
$env:NJX_ROOT = "$dir\tools $([char]0x4e2d)"
$env:NJX_INSTALL_DIR = "$dir\local bin"
$env:NJX_NO_MODIFY_PATH = '1'
function curl.exe {
    $leaf = Split-Path -Leaf $args[-1]
    Copy-Item -LiteralPath "$dir\$leaf" -Destination $args[-2]
    $global:LASTEXITCODE = 0
}
try {
    $version = (& $Njx --version).Split(' ')[1]
    $installer = "$dir\scripts\install.ps1"
    [void][IO.Directory]::CreateDirectory("$dir\scripts")
    Copy-Item "$PSScriptRoot\..\scripts\install.ps1" $installer
    # Rust spawns curl directly. Serve the same offline files to njx install -U njx.
    @'
use std::{env, fs::File, io};
fn main() {
    let args: Vec<_> = env::args().collect();
    assert!(args.windows(2).any(|pair| pair == ["--proto", "=https"]));
    let url = args.last().unwrap();
    assert!(url.starts_with("https://"));
    let path = std::path::PathBuf::from(env::var_os("FIXTURES").unwrap()).join(url.rsplit('/').next().unwrap());
    io::copy(&mut File::open(path).unwrap(), &mut io::stdout()).unwrap();
}
'@ | rustc - -o "$dir\curl.exe"
    if ($LASTEXITCODE) { throw 'could not build offline curl fixture' }
    $env:FIXTURES = $dir
    $env:HTTPS_PROXY = 'http://127.0.0.1:1'
    $env:NO_PROXY = ''
    $launcher = "$env:NJX_INSTALL_DIR\njx.cmd"
    foreach ($bin in "$env:NJX_ROOT\bin", $env:NJX_INSTALL_DIR) {
        [void][IO.Directory]::CreateDirectory($bin)
        Set-Content "$bin\njx.exe" 'legacy'
    }
    foreach ($sha in 'aaaaaaa', 'bbbbbbb') {
        $tag = "njx-alpha-$version-$sha"
        $name = "$tag-x86_64-pc-windows-msvc-release"
        [void][IO.Directory]::CreateDirectory("$dir\$name")
        Copy-Item $Njx "$dir\$name\njx.exe"
        tar.exe -czf "$dir\$name.tar.gz" -C $dir "$name/njx.exe"
        if ($LASTEXITCODE) { throw 'archive creation failed' }
        Set-Content "$dir\LATEST_VERSION" "njx=$version`nnjx_sha=$sha" -Encoding ASCII
        Set-Content "$dir\SHA256SUMS.txt" "bad  $name.tar.gz" -Encoding ASCII
        try { & $installer; throw 'accepted invalid hash' }
        catch { if ($_ -notmatch 'SHA-256 mismatch') { throw } }
        if ($sha -eq 'bbbbbbb') {
            & $launcher install -U njx 2>$null
            if (!$LASTEXITCODE -or (Get-Content "$env:NJX_ROOT\current") -ne "njx-alpha-$version-aaaaaaa") {
                throw 'failed update changed current'
            }
        }
        $digest = (Get-FileHash -LiteralPath "$dir\$name.tar.gz").Hash
        Set-Content "$dir\SHA256SUMS.txt" "$digest  $name.tar.gz" -Encoding ASCII
        if ($sha -eq 'bbbbbbb') {
            & $launcher install -U njx
            if ($LASTEXITCODE -or (Get-Content "$env:NJX_ROOT\current") -ne $tag) { throw 'update failed' }
        } else {
            & $installer
        }
        # Install with a BOM-producing encoding, then launch from another code page.
        $inputEncoding = [Console]::InputEncoding
        $encoding = [Console]::OutputEncoding
        try {
            [Console]::OutputEncoding = [Text.UTF8Encoding]::new($true)
            & $installer
            foreach ($bin in "$env:NJX_ROOT\bin", $env:NJX_INSTALL_DIR) {
                if ([IO.File]::ReadAllBytes("$bin\njx.cmd")[0] -ne 0x40) { throw 'unexpected launcher preamble' }
            }
            chcp.com 437 >$null
            if ($LASTEXITCODE) { throw 'could not switch code pages' }
            if ((& $launcher --version) -ne "njx $version") { throw 'broken Unicode launcher path' }
            if ((chcp.com) -notmatch '437\s*$') { throw 'launcher changed the code page' }
        } finally {
            [Console]::InputEncoding = $inputEncoding
            [Console]::OutputEncoding = $encoding
        }
        # Windows searches the application directory before System32 and PATH.
        Copy-Item "$dir\curl.exe" "$env:NJX_ROOT\versions\$tag\curl.exe"
        foreach ($bin in "$env:NJX_ROOT\bin", $env:NJX_INSTALL_DIR) {
            if (Test-Path "$bin\njx.exe") { throw 'stale executable' }
            if ((& "$bin\njx.cmd" --version) -ne "njx $version") { throw 'broken launcher' }
            & "$bin\njx.cmd" --unknown 2>$null
            if (!$LASTEXITCODE) { throw 'lost exit code' }
        }
        if ((Get-Content "$env:NJX_ROOT\current") -ne $tag) { throw 'incorrect release' }
    }
    Push-Location $dir
    try {
        Set-Content install 'throw new Error("unexpected script")'
        if ((& $launcher install --upgrade njx) -notmatch 'up to date' -or $LASTEXITCODE) { throw 'repeat update failed' }
        # A valid archive checksum alone cannot authorize a mismatched binary.
        $wrong = 'njx-alpha-99.0.0-bbbbbbb-x86_64-pc-windows-msvc-release'
        [void][IO.Directory]::CreateDirectory("$dir\$wrong")
        Copy-Item "$dir\$name\njx.exe" "$dir\$wrong\njx.exe"
        tar.exe -czf "$wrong.tar.gz" "$wrong/njx.exe"
        if ($LASTEXITCODE) { throw 'archive creation failed' }
        $digest = (Get-FileHash -LiteralPath "$wrong.tar.gz").Hash
        Set-Content LATEST_VERSION "njx=99.0.0`nnjx_sha=bbbbbbb" -Encoding ASCII
        Set-Content SHA256SUMS.txt "$digest  $wrong.tar.gz" -Encoding ASCII
        $result = & $launcher install -U njx 2>&1
        if (!$LASTEXITCODE -or "$result" -notmatch 'unexpected njx version') { throw "wrong version check failed: $result" }
        if ((Get-Content "$env:NJX_ROOT\current") -ne $tag) { throw 'selected mismatched release' }
    } finally {
        Pop-Location
    }
    if (!(Test-Path "$env:NJX_ROOT\versions\njx-alpha-$version-aaaaaaa\njx.exe")) { throw 'lost previous release' }
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key, $previous[$key])
    }
    Remove-Item -LiteralPath $dir -Recurse -Force
}
