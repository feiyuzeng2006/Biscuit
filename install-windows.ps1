$ErrorActionPreference = 'Stop'

$python = Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue
if (-not $python) {
    throw 'Python 3.10+ is required (install Python for Windows and the py launcher).'
}
$npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
if (-not $npm -or -not $node) {
    throw 'Node.js 22+, npm and the MSVC build tools are required to build the Electron desktop app.'
}

& $python.Source -3 -c "import platform, sys; sys.exit(not (sys.version_info >= (3, 10) and platform.machine().upper() in ('AMD64', 'X86_64')))"
if ($LASTEXITCODE -ne 0) { throw 'Use a 64-bit x64 Python 3.10+ installation for the Windows installer.' }
& $node.Source -e "process.exit(Number(process.versions.node.split('.')[0]) < 22 || process.arch !== 'x64' ? 1 : 0)"
if ($LASTEXITCODE -ne 0) { throw 'Use Node.js 22+ for Windows x64.' }

Push-Location -LiteralPath (Join-Path $PSScriptRoot 'desktop')
try {
    & $npm.Source ci
    if ($LASTEXITCODE -ne 0) { throw 'Desktop dependency installation failed.' }
    & $python.Source -3 scripts/build_windows_shell.py
    if ($LASTEXITCODE -ne 0) { throw 'Bundled command environment build failed.' }
    & $python.Source -3 scripts/build_backend.py
    if ($LASTEXITCODE -ne 0) { throw 'Python backend build failed.' }
    & $npm.Source run dist:win -- --x64
    if ($LASTEXITCODE -ne 0) { throw 'Desktop build failed.' }
} finally { Pop-Location }
Write-Host 'Built the Biscuit Windows installer in desktop\release\. Python is bundled inside.'
Write-Host 'The installer includes its own Git Bash command environment.'
