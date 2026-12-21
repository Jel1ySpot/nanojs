# Exercise the checkout installer offline using a locally built njx.
param([string]$Njx = "$PSScriptRoot\..\target\debug\njx.exe")
$ErrorActionPreference = 'Stop'
$dir = Join-Path ([IO.Path]::GetTempPath()) ("njx install " + [guid]::NewGuid())
$env:NJX_ROOT = "$dir\tools"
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
        if ($sha -eq 'bbbbbbb' -and (Get-Content "$env:NJX_ROOT\current") -ne "njx-alpha-$version-aaaaaaa") {
            throw 'failed installation changed current'
        }
        $digest = (Get-FileHash -LiteralPath "$dir\$name.tar.gz").Hash
        Set-Content "$dir\SHA256SUMS.txt" "$digest  $name.tar.gz" -Encoding ASCII
        & $installer
        & $installer
        foreach ($bin in "$env:NJX_ROOT\bin", $env:NJX_INSTALL_DIR) {
            if (Test-Path "$bin\njx.exe") { throw 'stale executable' }
            if ((& "$bin\njx.cmd" --version) -ne "njx $version") { throw 'broken launcher' }
            & "$bin\njx.cmd" --unknown 2>$null
            if (!$LASTEXITCODE) { throw 'lost exit code' }
        }
        if ((Get-Content "$env:NJX_ROOT\current") -ne $tag) { throw 'incorrect release' }
    }
    if (!(Test-Path "$env:NJX_ROOT\versions\njx-alpha-$version-aaaaaaa\njx.exe")) { throw 'lost previous release' }
} finally {
    Remove-Item -LiteralPath $dir -Recurse -Force
}
