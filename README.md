# CloudPulse

CloudPulse is a serverless website monitoring service built for AWS.
It checks configured websites every five minutes, records response history, detects incidents,
provides public status information, and sends SNS email and recovery notifications.

See `docs/` for the deployment procedure and university verification checklist.

## Quick local start

1. Install **Python Install Manager** from [Python.org](https://www.python.org/downloads/windows/) and open a new PowerShell terminal in VS Code.
2. From the workspace root, create a virtual environment, install the Lambda dependencies, and run the tests.
   ```powershell
   pymanager install 3.12
   pymanager exec -V:3.12 --version
   pymanager exec -V:3.12 -m venv .venv
   .\.venv\Scripts\python.exe -m pip install -r backend/src/requirements.txt
   .\.venv\Scripts\python.exe -B -m unittest discover -s tests -v
   node --test tests/test_frontend.cjs
   ```
   The frontend tests use Node.js 20.3 or newer.
3. Run `.\.venv\Scripts\python.exe -m http.server 8080 --bind 127.0.0.1 --directory frontend` and open `http://localhost:8080/`. Use the exact `localhost` origin configured for API CORS. The current configuration reads the deployed public API. Click **Sign in** to access administrator views. To use labeled demo data locally, set `mockMode: true` in `frontend/config.js`.

The account screens use the existing Cognito app client's `ALLOW_USER_SRP_AUTH` flow. The pinned `amazon-cognito-identity-js@6.3.16` browser bundle is served from the frontend root. Its license and notices are in `frontend/vendor/`. Password recovery requires a Cognito account with a verified recovery destination.

## Monitoring behavior

- EventBridge schedules one batch every five minutes. A stack accepts up to 20 configured sites, including paused sites. A full stack returns HTTP 409 when an administrator tries to add another site.
- Adding a website queues its first check immediately. **Check Now** queues a check through the authenticated API for an enabled site. The monitor runs one invocation at a time, so a check may wait for a scheduled batch to finish. CloudPulse coalesces pending requests and enforces a one-minute per-site cooldown.
- A response in the 2xx or 3xx range counts as up. CloudPulse checks the configured URL without following redirects. Response time measures elapsed time to the response headers, including DNS. Uptime is the percentage of successful checks among the latest 500 recorded samples for each site.
- The first down result opens an incident. The next up result closes it. CloudPulse attempts SNS delivery for downtime and recovery transitions. The AWS SDK handles transient retries, and failed delivery is logged and alarmed without stopping checks on other sites. Email delivery depends on SNS and a confirmed subscription.
- Removing a site stops monitoring and hides it and its incidents from both views. Check and incident records remain in DynamoDB for the lifetime of the table, for audit purposes. Retained records are accessible only through authorized AWS table access. Re-adding a URL creates a new monitor and history.
- The public API exposes enabled sites' display names, availability, and timing. Use names appropriate for public display.

## Project layout

- `backend/src/app.py` - shared API and monitoring Lambda handler
- `backend/src/monitor.py` - HTTP checks and SSRF protection
- `backend/src/storage.py` - DynamoDB access
- `frontend/` - static SaaS dashboard and public status page
- `infra/template.yaml` - AWS SAM infrastructure
- `tests/` - backend unit tests
- `docs/` - architecture, deployment, cost, cleanup, and requirements evidence
