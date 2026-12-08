$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)

sam validate --lint -t infra/template.yaml
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
sam build -t infra/template.yaml
exit $LASTEXITCODE
