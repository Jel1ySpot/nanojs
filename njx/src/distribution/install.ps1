$ErrorActionPreference = 'Stop'
switch ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()) {
@CASES@  default { throw 'Unsupported architecture' }
}
$dest = if ($env:NJX_BIN_DIR) { $env:NJX_BIN_DIR } else { Join-Path $HOME '.local/bin' }
$tmp = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))
try {
    $path = Join-Path $tmp.FullName $file
    Invoke-WebRequest -UseBasicParsing -Uri "@BASE@/$file" -OutFile $path
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash -ne $sha) { throw 'Checksum mismatch' }
    tar.exe -xf $path -C $tmp.FullName
    if ($LASTEXITCODE) { throw 'Extraction failed' }
    New-Item -ItemType Directory -Path $dest -Force | Out-Null
    foreach ($bin in @('@BINS@')) {
        Copy-Item -LiteralPath (Join-Path $tmp.FullName $bin) -Destination $dest
    }
} finally {
    Remove-Item -LiteralPath $tmp.FullName -Recurse -Force
}
