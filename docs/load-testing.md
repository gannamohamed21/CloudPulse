# Safe load testing

After an authorized deployment, use the public status endpoint of your own stack. This sequential smoke test leaves time between requests and records latency.

Example PowerShell, run after deployment:

```powershell
$url = "https://<api-id>.execute-api.eu-north-1.amazonaws.com/prod/public/status"
$samples = foreach ($request in 1..20) {
  try {
    $elapsed = Measure-Command {
      Invoke-RestMethod -Uri $url -TimeoutSec 10 -ErrorAction Stop | Out-Null
    }
    if ($elapsed.TotalMilliseconds -gt 2000) {
      Write-Warning "Stopping after request $request due to high latency."
      break
    }
    $elapsed.TotalMilliseconds
  } catch {
    Write-Warning "Stopping after request ${request}. $($_.Exception.Message)"
    break
  }
  Start-Sleep -Milliseconds 1000
}
$samples | Measure-Object -Average -Maximum
```

Stop immediately if the API returns `429`, `5XX`, or unexpected latency.

Suggested evidence:

| Requests | Max requests per second | Result | Errors | Average latency |
|---:|---:|---|---:|---|
| Up to 20 | 1 | To be measured after deployment | Record the first error if any | Record from the test output |

Do not run authenticated write endpoints or a broad public website load test.
