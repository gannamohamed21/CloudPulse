# AWS cleanup

Before deleting a stack, export screenshots and records needed for the university report.

## Delete CloudPulse resources

```powershell
sam delete --stack-name cloudpulse-dev --region eu-north-1
```

Confirm deletion of the stack and, when prompted, shared artifacts. This removes SAM,
API Gateway, Lambda, DynamoDB (including retained records), SNS, Cognito, EventBridge, and CloudWatch resources managed
by the stack. Amplify Hosting is deleted separately in the Amplify console.

Then manually verify in AWS:

- no CloudFormation stacks remain
- no Lambda functions remain
- no DynamoDB tables remain
- no Cognito pools remain
- no SNS topics or subscriptions remain
- no CloudWatch dashboards or alarms remain
- no Amplify apps remain
- no orphaned SAM deployment artifacts remain in S3

If Amplify was used for manual hosting, disconnect/delete it from the Amplify console.
