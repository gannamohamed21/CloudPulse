# Cost estimation and cost control

Target a small demo deployment in `eu-north-1`.

## Pricing Calculator inputs

Include these AWS service groups:

- Lambda: 2 functions at 256 MB each. The monitor runs 12 times per hour, 288 times per day, or 8,640 times per 30-day month. Add expected API invocations separately and use measured execution durations for compute estimates.
- EventBridge: 1 rule at a 5-minute schedule
- API Gateway: REST API public and administrator requests
- DynamoDB: on-demand mode. With 5 continuously enabled sites, budget for 43,200 checks per 30-day month and roughly 86,400 check-history and latest-state writes before incident transitions. The rolling uptime query reads up to 500 recent checks per run per site. Estimate billed read/write units from item sizes and query patterns.
- Cognito Lite: 1 or 2 monthly active administrators
- SNS: email notifications for downtime/recovery transitions
- CloudWatch: two log groups with 30-day retention, one dashboard, three alarms, and one custom metric
- Amplify Hosting: optional static frontend hosting and transfer. The initial localhost test needs no hosted frontend.
- S3: SAM deployment artifacts

For example, a monitor averaging two seconds per batch uses
`8,640 × 0.25 GB × 2 seconds = 4,320 GB-seconds` per 30-day month. Five
enabled sites running at the steady-state history limit could return about
`8,640 × 5 × 500 = 21,600,000` check records for uptime calculations alone.
Use the stored item sizes and the strongly consistent DynamoDB query pricing
to convert that volume to billed read units, then add API reads and storage.

AWS Free Tier availability and student credit coverage vary by account and region. Use the
AWS Pricing Calculator with the account's actual `eu-north-1` rates before deployment.

## Cost controls

- The five-minute schedule supports up to 20 configured websites, including paused entries.
- DynamoDB uses on-demand capacity. Point-in-time recovery is disabled by default for the demo. Set `EnablePointInTimeRecovery=true` if continuous backup is needed and include the backup storage charges in the estimate.
- API Gateway has stage throttling of 5 requests per second with a burst of 10. AWS applies throttling on a best-effort basis.
- API and monitor Lambda reserve only 1 concurrency each.
- Monitor timeout is 240 seconds.
- SNS publishes on downtime and recovery transitions. Retained historical DynamoDB records accumulate for the lifetime of the table.
- Avoid EC2, NAT gateways, containers, Kubernetes, and provisioned database capacity.
- Monitor remaining credits and expiration in AWS Billing or AWS Settings. On a Paid Plan, budget alerts can track spend. They do not impose a spending cap.
- Delete the stack and any hosting app after the demonstration. Check for remaining SAM artifacts in S3.
