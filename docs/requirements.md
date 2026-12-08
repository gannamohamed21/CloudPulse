# Seven mandatory requirements verification

| Requirement | Implementation evidence | Deployment verification |
|---|---|---|
| 1 Live deployment | SAM template, public API, Amplify frontend | Record public HTTPS URL and browser screenshots |
| 2 Cloud services | Lambda, DynamoDB, API Gateway/Cognito/SNS/EventBridge/CloudWatch/Amplify | AWS console service screenshots |
| 3 Security | Cognito Secure Remote Password sign-in, client audience validation, origin-specific CORS, encryption, and connections pinned to validated public addresses | Verify signed-out rejection, administrator sign-in and sign-out, preflight, public fields, and private URL rejection |
| 4 Scalability | On-demand DynamoDB, a serialized administrative API, and a 20-site limit | Record HTTP 409 at capacity. Use a low-volume load test to measure latency and throttling. |
| 5 Monitoring | CloudWatch dashboard and API, Lambda, and delivery failure alarms. SNS downtime and recovery alerts. | Capture live datapoints, alarm configurations, and both emails for a controlled outage. |
| 6 Automation | AWS SAM infrastructure as code and repeatable deployment | Save local lint and build output. Save deployment output after authorization. |
| 7 Report support | Architecture, deployment, costs, checklist, screenshot guide | Final report uses this evidence |

## Screenshot checklist

Capture AWS evidence after the live environment has been deployed and verified. Use the local demo and test results as development evidence.

1. Amplify public HTTPS page.
2. Cognito sign-in and successful administrator access.
3. Dashboard with real live sites.
4. Public status page.
5. DynamoDB site/history/incident records.
6. EventBridge rule at five-minute rate.
7. Lambda monitor invocation.
8. SNS confirmed subscription.
9. Down and recovery emails.
10. CloudWatch dashboard.
11. CloudWatch alarm OK and/or ALARM state.
12. CloudFormation/SAM stack resources.
13. API Gateway routes and Cognito authorizer.
14. IAM Lambda execution roles.
15. HTTP 409 at the site limit and retained DynamoDB records after removing a monitor.
