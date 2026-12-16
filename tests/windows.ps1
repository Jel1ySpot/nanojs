param([string]$Bin = "$PSScriptRoot\..\target\debug", [switch]$CheckSetup)
$ErrorActionPreference = "Stop"
$njx = (Resolve-Path "$Bin\njx.exe").Path
$project = Join-Path ([IO.Path]::GetTempPath()) ("nanojs 中文 " + [guid]::NewGuid())
$previousCache = $env:NJX_CACHE_DIR
$previousRoot = $env:NJX_ROOT
$previousPath = $env:Path
$env:NJX_ROOT = Join-Path $project "tools"
$env:NJX_CACHE_DIR = Join-Path $project "cache"
New-Item -ItemType Directory -Path "$project\src\lib" | Out-Null
Push-Location $project
try {
    if ($CheckSetup) {
        foreach ($attempt in 1..2) {
            & $njx setup
            if ($LASTEXITCODE) { throw "njx setup failed on attempt $attempt" }
        }
        & "$env:NJX_ROOT\bin\tsgo.exe" --version
        if ($LASTEXITCODE) { throw "installed tsgo could not find its declarations" }
    }
    'export const value: number = 42;' | Set-Content -Encoding utf8 src/lib/value.ts
    @'
import {value} from "./lib/value.ts";
if (value !== 42 || process.argv.at(-1) !== "a b") throw new Error("invalid entry or arguments");
console.log("windows ok");
'@ | Set-Content -Encoding utf8 src/main.ts
    & $njx init
    if ($LASTEXITCODE) { throw "njx init failed" }
    Add-Content nano.toml ("[tasks]" + [Environment]::NewLine + 'show = "Write-Output"')
    $result = & $njx task show 'a & b'
    if ($LASTEXITCODE -or $result -ne 'a & b') { throw "njx task failed" }
    & $njx sync
    if ($LASTEXITCODE) { throw "njx sync failed" }
    & $njx sync --frozen
    if ($LASTEXITCODE) { throw "njx sync --frozen failed" }
    $before = Get-FileHash src/main.ts
    $result = & $njx run src/main.ts "a b"
    if ($LASTEXITCODE -or $result -ne "windows ok") { throw "njx run failed" }
    if ((Get-FileHash src/main.ts).Hash -ne $before.Hash) { throw "entry was modified" }
    & $njx build src/main.ts
    if ($LASTEXITCODE) { throw "njx build failed" }
    $env:Path = "$env:SystemRoot\System32"
    $result = & .\src\main.exe "a b"
    if ($LASTEXITCODE -or $result -ne "windows ok") { throw "standalone executable failed" }
    Write-Output "Windows package tests passed"
} finally {
    Pop-Location
    $env:Path = $previousPath
    $env:NJX_ROOT = $previousRoot
    $env:NJX_CACHE_DIR = $previousCache
    if ((Resolve-Path -LiteralPath $project).Path -eq [IO.Path]::GetFullPath($project)) {
        Remove-Item -LiteralPath $project -Recurse -Force
    }
}
