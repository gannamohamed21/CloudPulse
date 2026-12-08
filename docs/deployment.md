# AWS deployment

Run this procedure only after an AWS deployment has been authorized. Deploying can incur charges or consume student credits.

## Prerequisites

- An AWS account, AWS CLI v2, and the [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html).
- Python 3.12 on PATH for a native SAM build. See the README for the local environment and test commands.
- An email address that can confirm an SNS subscription and an available Cognito hosted-domain prefix.

Configure AWS credentials locally and keep them out of source files.

## Check the account before deployment

Review your plan, available credits, and expiration in AWS Billing or AWS Settings. Use the same AWS CLI profile as your authenticated session. These checks are read-only.

```powershell
aws sts get-caller-identity
aws lambda get-account-settings --region eu-north-1 --query 'AccountLimit.UnreservedConcurrentExecutions' --output text
```

The stack reserves one concurrent execution for each Lambda. AWS requires at least 100 executions to remain unreserved, so this stack needs at least 102 unreserved executions before a new deployment. If the quota is lower, resolve it before deploying. The reservations serialize configuration writes and scheduled monitoring runs.

## Validate and build

Run from the workspace root.

```powershell
sam validate --lint -t infra/template.yaml --region eu-north-1
sam build -t infra/template.yaml
```

Both Lambda build artifacts should include the Python dependencies from `backend/src/requirements.txt`.

## Choose the frontend origin

For an initial local-browser check, serve the frontend at `http://localhost:8080/` using the README instructions. For a public demo, use the Amplify Hosting HTTPS origin. Pass the origin without its trailing slash. The template uses it for CORS and generates the matching root Cognito callback and logout URLs.

## First-time backend deployment

If `cloudpulse-dev` already exists, skip this section and use the existing-stack update procedure below.

```powershell
$alertEmail = 'you@example.com'
$cognitoPrefix = 'cloudpulse-choose-a-unique-name'
$frontendOrigin = 'http://localhost:8080'

sam deploy --guided --template-file .aws-sam/build/template.yaml `
  --stack-name cloudpulse-dev `
  --capabilities CAPABILITY_IAM `
  --region eu-north-1 `
  --parameter-overrides "AdminEmail=$alertEmail" "CognitoDomainPrefix=$cognitoPrefix" "FrontendOrigin=$frontendOrigin" "EnablePointInTimeRecovery=false"
```

Use your actual email and an available Cognito prefix. In the guided prompts, select **Yes** for change-set confirmation and IAM role creation, then review the change set before confirming deployment. The public status endpoints intentionally permit anonymous access. Administrator routes use Cognito. SAM stores build artifacts in a regional S3 bucket.

Save `ApiUrl`, `UserPoolId`, `UserPoolClientId`, and `HostedUiUrl` from the stack outputs.

Confirm the email subscription from Amazon SNS. In the created Cognito user pool, create an administrator using their email and a temporary password. Complete the first sign-in with that temporary password and set a permanent password. The pool permits administrator-created users only.

## Preview an update to the existing stack

Use this procedure after you authorize AWS changes. Packaging uploads artifacts to an existing S3 bucket. Creating the change set records the proposal in CloudFormation. The application stack changes only when you execute the change set.

From the project root, set `$artifactBucket` to the existing deployment artifact bucket in `eu-north-1`. Build from source so the package includes the new routes and Lambda code.

If the initial deploy used SAM's managed bucket, open **CloudFormation → aws-sam-cli-managed-default → Outputs** in `eu-north-1` and copy the `SourceBucket` value. If you supplied a bucket yourself, use that bucket instead.

```powershell
$region = 'eu-north-1'
$stack = 'cloudpulse-dev'
$artifactBucket = 'REPLACE-WITH-YOUR-EXISTING-ARTIFACT-BUCKET'
$publicOrigin = ''  # Set to the Amplify HTTPS origin to publish the demo.
$changeSet = 'cloudpulse-demo-' + (Get-Date -Format 'yyyyMMdd-HHmmss')

sam validate --lint -t infra/template.yaml --region $region
if ($LASTEXITCODE) { throw 'SAM validation failed' }
sam build -t infra/template.yaml
if ($LASTEXITCODE) { throw 'SAM build failed' }
sam package --template-file .aws-sam/build/template.yaml --s3-bucket $artifactBucket --region $region --output-template-file .aws-sam/cloudpulse-packaged.yaml
if ($LASTEXITCODE) { throw 'SAM packaging failed' }

$keys = aws cloudformation describe-stacks --stack-name $stack --region $region --query 'Stacks[0].Parameters[].ParameterKey' --output json
if ($LASTEXITCODE) { throw 'Could not read existing stack parameters' }
$parameters = @(($keys | ConvertFrom-Json) | Where-Object { !$publicOrigin -or $_ -ne 'FrontendOrigin' } |
  ForEach-Object { @{ ParameterKey = $_; UsePreviousValue = $true } })
if ($publicOrigin) {
  $parameters += @{ ParameterKey = 'FrontendOrigin'; ParameterValue = $publicOrigin.TrimEnd('/') }
}
ConvertTo-Json -InputObject $parameters | Set-Content .aws-sam/keep-parameters.json -Encoding ascii

aws cloudformation create-change-set --stack-name $stack --change-set-name $changeSet --change-set-type UPDATE --region $region --capabilities CAPABILITY_IAM --template-body file://.aws-sam/cloudpulse-packaged.yaml --parameters file://.aws-sam/keep-parameters.json
if ($LASTEXITCODE) { throw 'Change-set creation failed' }
aws cloudformation wait change-set-create-complete --stack-name $stack --change-set-name $changeSet --region $region
if ($LASTEXITCODE) { throw 'Change set did not finish. Inspect its status in CloudFormation.' }
aws cloudformation describe-change-set --stack-name $stack --change-set-name $changeSet --region $region --query 'Changes[].ResourceChange.{Action:Action,Resource:LogicalResourceId,Type:ResourceType,Replacement:Replacement}' --output table
```

CloudFormation reuses the hosted domain prefix, SNS email, and other existing parameters. It changes `FrontendOrigin` only when `$publicOrigin` is set. A parameter newly introduced by the template uses its default when omitted. Review API Gateway and Lambda changes, plus the Cognito app client's callback and logout URLs. Stop if CloudFormation proposes replacing the Cognito pool, client, domain, or DynamoDB table. Execute the reviewed change set only after approval.

For an origin change, expect a new API Gateway deployment and an update to the existing `prod` stage's deployment reference. Stop if the change set omits either or proposes replacing the REST API. If replacing an earlier preview, create the new change set under a different name.

## Configure the frontend

In `frontend/config.js`, set `mockMode: false`, set `apiUrl` to the full HTTPS `ApiUrl` output including `/prod`, and fill in the deployment region, user pool ID, and client ID. These values are public frontend configuration. The custom sign-in page uses the existing app client's `ALLOW_USER_SRP_AUTH` flow. The hosted domain and callbacks remain configured in the stack. Demo data is available on loopback addresses.

Serve the frontend locally first to verify the stack without provisioning hosting. For a public demo, publish all of `frontend`, including `vendor/`, as a static site with `index.html` at the web root. If using Amplify Hosting, review its pricing and plan in the console first. Update the stack's `FrontendOrigin` to the host's HTTPS origin before testing the hosted UI. The API permits one frontend origin. Share the public page by adding `#status` to the frontend URL.

## Publish the public demo with Amplify Hosting

1. From the project root, create a ZIP containing the files inside `frontend`. The archive must contain `index.html` and `amazon-cognito-identity.min.js` at its root, with the SDK license and notices under `vendor/`. Review `frontend/config.js` against the existing stack outputs and confirm `mockMode: false`.

   ```powershell
   New-Item -ItemType Directory -Path .aws-sam -Force | Out-Null
   Push-Location frontend
   try {
     $assets = @(Get-ChildItem -Name)
     python -m zipfile -c ../.aws-sam/cloudpulse-frontend-production.zip @assets
     if ($LASTEXITCODE) { throw 'Frontend ZIP creation failed' }
   } finally {
     Pop-Location
   }
   tar.exe -tf .aws-sam\cloudpulse-frontend-production.zip
   ```

2. In the Amplify console, review your plan and remaining credits. Choose **Create new app → Deploy without Git → Drag and drop**. Use app name `cloudpulse` and branch name `demo`. Upload the ZIP and choose **Save and deploy**. Copy the generated `https://…amplifyapp.com` URL when the deployment is ready. Manual static hosting needs no build pipeline, repository connection, custom domain, or additional backend. [AWS Amplify manual deployment](https://docs.aws.amazon.com/amplify/hosting/userguide/manual-deploys.html)
3. In the **existing-stack update** commands above, set `$publicOrigin` to that HTTPS origin, without a path or trailing slash. Create and review the change set for `cloudpulse-dev` in `eu-north-1`. Keep the Cognito app client, pool, hosted domain, and DynamoDB table in place so existing users and monitoring records remain available. After approval, open **CloudFormation → cloudpulse-dev → Change sets**, select the reviewed change set, and choose **Execute change set**. Wait for `UPDATE_COMPLETE`.
4. The stack applies the new origin to API Gateway and its Lambda responses and sets the Cognito hosted callback and logout URLs to the new origin followed by `/`. The custom frontend signs in directly through Cognito SRP using the same public app client. The current template permits one frontend origin. Once the public origin is applied, use the public URL for live browser tests.
5. Open the Amplify URL with `/#status` in a private browser window. Confirm real status data appears. Sign in through the profile icon, open Account and a Website Details page, download a CSV, then sign out and verify that the status page still loads. In DevTools, verify the API response's `Access-Control-Allow-Origin` matches the Amplify origin and the authenticated check route's OPTIONS returns HTTP 200.

### Update an existing Amplify manual deployment

Open the existing **cloudpulse** app in Amplify Hosting and select the branch that serves the production domain. Use **Deploy updates** on that branch and upload `cloudpulse-frontend-production.zip`. Keep the previous successful deployment available for rollback. After the new deployment succeeds, open the production page in a private window and verify that `/amazon-cognito-identity.min.js` returns HTTP 200 with JavaScript before testing **Sign in**. The production HTML should reference the root SDK path. This asset update requires no CloudFormation or Cognito changes.

## Verify the deployment

1. Open the public page signed out and check that `GET /public/status` supplies its data. Verify that a protected route rejects an anonymous request and that preflight succeeds from the configured origin.
2. Sign in and add a public website. The first check should start automatically. Verify the row changes from **Checking...** to the result. After the one-minute cooldown, use **Check Now** and verify the response time, uptime, and last check refresh. Confirm EventBridge still has a five-minute rule and DynamoDB receives recent checks.
   If **Check Now** is unavailable, verify that the existing stack has been updated with the check routes, API-to-monitor permission, and dashboard capability flag. The frontend continues to read the existing dashboard and history routes on older stacks.
3. Return HTTP 503 from a public test endpoint you control. Verify a downtime incident and email, then wait another scheduled check to verify there is no repeat email for the continuing outage.
4. Restore a successful response. Verify the recovery email and the incident's recovery time and duration.
5. Pause and remove a monitor. Verify it disappears from the public view and its audit records remain in DynamoDB.
6. Check the CloudWatch dashboard for API and Lambda datapoints. Verify the three alarms and the monitor delivery failure metric filter. CloudWatch alarms record state in the console. Website downtime and recovery emails come from the monitor's SNS topic.
7. Verify the custom first-login password prompt with a temporary-password account. Test recovery with a separate account that has a verified recovery email. Sign out and confirm the public status view remains available. Collect the evidence in the requirements checklist.

If Cognito returns HTTP 400, inspect the failed request's `X-Amz-Target` and response error code (`__type` or `x-amzn-errortype`) in the browser Network panel. Share only the operation and error code when troubleshooting.

## Collect AWS verification evidence

| Area | Low-impact verification |
|---|---|
| SNS | Check for a confirmed email subscription. On a test URL you control, verify one healthy result, temporarily return HTTP 503, then restore HTTP 200. Capture one incident and one recovery email. Check a second failed result produces no duplicate alert. |
| CloudWatch | In the stack dashboard, open a time range with API activity and monitor invocations. Open the alarm details and match dimensions to those metrics. Record real datapoints and the alarm state. If an alarm has never breached and a state-transition demonstration is required, an authorized operator can temporarily set it to ALARM and document that this was a manual test. The next metric evaluation can restore the actual state. |
| EventBridge | In EventBridge, confirm the enabled `rate(5 minutes)` rule targets the existing monitor Lambda. Leave a site enabled and compare two consecutive scheduled check timestamps in Website Details or the Lambda logs. |
| Scalability | Use [the sequential load test](load-testing.md) against your own public status endpoint. Send at most 20 requests with one second between calls and record latency and any throttling. |
| IAM and encryption | Inspect both Lambda execution roles, the specific DynamoDB table and SNS topic grants, and the API-to-monitor invoke grant. Verify DynamoDB and SNS encryption in their consoles. Check that anonymous requests to protected paths return HTTP 401. |
| SAM | Keep the local validation/build results and the approved UPDATE change set. Capture the final stack events and outputs after deployment. |
