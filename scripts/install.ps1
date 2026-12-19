# Run from a checkout or via Invoke-RestMethod | Invoke-Expression.
& {
    $ErrorActionPreference = 'Stop'
    $repo = 'Jel1ySpot/nanojs'
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($env:OS -ne 'Windows_NT' -or $arch -ne 'AMD64') {
        throw 'This installer requires Windows x64. Use install.sh on Linux or macOS.'
    }

    function Save-NjxDownload($Url, $File) {
        curl.exe -fsSL --proto '=https' --retry 2 -o $File $Url
        if ($LASTEXITCODE -ne 0) { throw "Failed to download $Url" }
    }

    $bin = if ($env:NJX_INSTALL_DIR) { $env:NJX_INSTALL_DIR } else { Join-Path $HOME '.local\bin' }
    $bin = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($bin)
    if ($bin -match '[;\r\n]') { throw 'Invalid installation directory for PATH' }
    $destination = Join-Path $bin 'njx.exe'
    $temp = Join-Path $bin ('.njx-install-' + [guid]::NewGuid())
    [void][IO.Directory]::CreateDirectory($temp)
    try {
        $manifest = if ($PSScriptRoot) { Join-Path $PSScriptRoot '..\LATEST_VERSION' }
        if (!$manifest -or !(Test-Path -LiteralPath $manifest -PathType Leaf)) {
            $manifest = Join-Path $temp 'LATEST_VERSION'
            Save-NjxDownload "https://raw.githubusercontent.com/$repo/main/LATEST_VERSION" $manifest
        }
        $versions = ConvertFrom-StringData (Get-Content -LiteralPath $manifest -Raw)
        $version = $versions.njx
        $sha = $versions.njx_sha
        if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+\z' -or $sha -cnotmatch '^[0-9a-f]{7,40}\z') {
            throw 'Invalid njx version or commit in LATEST_VERSION'
        }

        $tag = "njx-alpha-$version-$sha"
        $name = "$tag-x86_64-pc-windows-msvc-release"
        $url = "https://github.com/$repo/releases/download/$tag"
        $sums = Join-Path $temp 'SHA256SUMS.txt'
        $archive = Join-Path $temp 'njx.tar.gz'
        Write-Host "Downloading $tag for Windows x64"
        Save-NjxDownload "$url/SHA256SUMS.txt" $sums
        Save-NjxDownload "$url/$name.tar.gz" $archive
        $expected = @(foreach ($line in Get-Content -LiteralPath $sums) {
            $hash, $file = $line -split '\s+', 2
            if ($file -ceq "$name.tar.gz") { $hash }
        })
        if ($expected.Count -ne 1 -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected[0]) {
            throw "SHA-256 mismatch for $name.tar.gz"
        }

        tar.exe -xzf $archive -C $temp "$name/njx.exe"
        if ($LASTEXITCODE -ne 0) { throw 'Could not extract njx.exe' }
        $candidate = Join-Path $temp "$name\njx.exe"
        $reported = & $candidate --version
        if ($LASTEXITCODE -ne 0 -or $reported -cne "njx $version") { throw 'Unexpected njx version' }
        if ([IO.File]::Exists($destination)) {
            [IO.File]::Replace($candidate, $destination, (Join-Path $temp 'previous.exe'))
        } else {
            [IO.File]::Move($candidate, $destination)
        }
        Write-Host "Installed njx $version at $destination"
    } finally {
        Remove-Item -LiteralPath $temp -Recurse -Force
    }

    if ($env:NJX_NO_MODIFY_PATH -eq '1') { return }
    foreach ($scope in 'User', 'Process') {
        $path = [Environment]::GetEnvironmentVariable('Path', $scope)
        $entries = $path -split ';' | ForEach-Object { $_.Trim().TrimEnd('\') }
        if ($entries -notcontains $bin.TrimEnd('\')) {
            $updated = if ($path) { "$bin;$path" } else { $bin }
            [Environment]::SetEnvironmentVariable('Path', $updated, $scope)
        }
    }
    Write-Host 'Run njx --version in a new terminal to verify the installation.'
}
