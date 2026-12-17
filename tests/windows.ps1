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
        New-Item -ItemType Directory -Path "$env:NJX_ROOT\bin" | Out-Null
        foreach ($old in 'njx.exe', 'nanojs.exe', 'esbuild.exe', 'tsgo.exe', 'lib.d.ts') {
            Set-Content "$env:NJX_ROOT\bin\$old" 'old version'
        }
        foreach ($attempt in 1..2) {
            & $njx setup
            if ($LASTEXITCODE) { throw "njx setup failed on attempt $attempt" }
        }
        if ((Get-FileHash "$env:NJX_ROOT\bin\njx.exe").Hash -ne (Get-FileHash $njx).Hash) {
            throw "setup did not replace njx.exe"
        }
        if ((Get-Content "$env:NJX_ROOT\bin\lib.d.ts" -Raw).Trim() -eq 'old version') {
            throw "setup did not replace the standard library"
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
    @'
argv = "nanojs args.cjs"
status = "cmd.exe /c exit 42"
recover = "cmd.exe /c exit 42; Write-Output ok"
'@ | Add-Content nano.toml
    'console.log(JSON.stringify(process.argv.slice(2)))' | Set-Content args.cjs
    $values = @('', 'a & b', 'a"b', 'end \', '%TEMP%', '$(exit 9)', '--help', '')
    $result = & $njx task argv @values
    if ($LASTEXITCODE -or $result -cne (ConvertTo-Json -Compress -InputObject $values)) {
        throw "incorrect task arguments: $result"
    }
    $result = & $njx task show '' 'after'
    if ($LASTEXITCODE -or $result.Count -ne 2 -or $result[0] -ne '') { throw "empty cmdlet argument lost" }
    & $njx task status
    if ($LASTEXITCODE -ne 42) { throw "external exit code lost" }
    $result = & $njx task recover
    if ($LASTEXITCODE -or $result -ne 'ok') { throw "stale task exit code" }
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
    New-Item -ItemType Directory -Path 'packages/app', 'packages/lib/dist/sub' | Out-Null
    @'
[workspace]
members = ["packages/*"]
'@ | Add-Content nano.toml
    @'
schema = 1
[package]
name = "app"
[dependencies]
alias = { workspace = "lib" }
[bin]
show-member = "./app.mjs"
'@ | Set-Content packages/app/nano.toml
    '{"name":"lib","main":"dist/index.js"}' | Set-Content packages/lib/package.json
    'module.exports = require("./sub/forward")' | Set-Content packages/lib/dist/index.js
    'module.exports = require("../value")' | Set-Content packages/lib/dist/sub/forward.js
    'exports.answer = 42' | Set-Content packages/lib/dist/value.js
    'import {answer} from "alias"; console.log(answer)' | Set-Content packages/app/app.mjs
    $result = & $njx run packages/app/app.mjs
    if ($LASTEXITCODE -or $result -ne '42') { throw "workspace re-export failed" }
    if (!(Select-String -SimpleMatch 'packages/app' nano.lock)) { throw "non-portable workspace path" }
    Push-Location packages/app
    try {
        & $njx sync --frozen
        if ($LASTEXITCODE -or (Test-Path nano.lock)) { throw "member lock mismatch" }
        $result = & $njx bin show-member
        if ($LASTEXITCODE -or $result -ne '42') { throw "member bin failed" }
        & $njx build app.mjs --bundle --frozen
        if ($LASTEXITCODE) { throw "workspace bundle failed" }
        $result = & .\app.exe
        if ($LASTEXITCODE -or $result -ne '42') { throw "incorrect bundle output" }
        $archive = Get-ChildItem deps/locked/*.njc | Select-Object -First 1
        if (!$archive -or $archive.IsReadOnly) { throw "expected a writable archive" }
        $cached = Get-ChildItem "$env:NJX_CACHE_DIR/njc" -Recurse -Filter $archive.Name
        $digest = (Get-FileHash $cached.FullName).Hash
        Set-Content $archive.FullName 'changed'
        if ((Get-FileHash $cached.FullName).Hash -ne $digest) { throw "project modified cache" }
        Remove-Item -LiteralPath $archive.FullName
    } finally {
        Pop-Location
    }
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
