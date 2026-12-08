$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)

$python = Join-Path $PWD '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python)) {
    throw 'Create .venv and install dependencies using the commands in README.md.'
}
& $python -B -m unittest discover -s tests -v
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node --test tests/test_frontend.cjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $python -m http.server 8080 --bind 127.0.0.1 --directory frontend
