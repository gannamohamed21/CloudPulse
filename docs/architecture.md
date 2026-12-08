# CloudPulse architecture

```mermaid
flowchart LR
    U[Administrator browser] -->|HTTPS| AMP[AWS Amplify or static hosting]
    PUB[Public visitor] -->|HTTPS| AMP
    AMP -->|Public status API| AG[API Gateway]
    AMP -->|Secure Remote Password sign-in| CO[Cognito User Pool]
    AMP -->|Protected API| AG
    AG -->|Lambda proxy| AL[API Lambda]
    EB[EventBridge 5-minute rule] --> ML[Monitor Lambda]
    ML -->|Public HTTP/HTTPS checks| WEB[Monitored websites]
    ML --> DB[(DynamoDB)]
    AL --> DB
    ML --> SNS[SNS email topic]
    SNS --> EM[Administrator email]
    AL --> CW[CloudWatch logs and metrics]
    ML --> CW
    CW --> ALARM[CloudWatch alarms]
    CW --> DASH[CloudWatch dashboard]
```

## Components

- **API Gateway** serves public and Cognito-authorized REST endpoints.
- **Cognito** creates an identity boundary for administrator actions.
- **Lambda** implements monitoring and API operations.
- **DynamoDB** stores site configuration, history, and incidents on-demand.
- **EventBridge** invokes monitoring every five minutes.
- **SNS** sends down and recovery email alerts.
- **CloudWatch** stores logs, metrics, dashboard, and Lambda/API alarms.
- **AWS Amplify** is the recommended public HTTPS frontend host.

## DynamoDB layout

| Partition key | Sort key | Purpose |
|---|---|---|
| `CONFIG` | `SITE#<uuid>` | Site configuration and latest state |
| `HISTORY#<uuid>` | `<UTC timestamp>#<uuid>` | Monitoring check history |
| `INCIDENT#<uuid>` | `OPEN#<UTC timestamp>#<uuid>` | Incident keyed by start time. The `open` field changes on recovery. |
| `INCIDENT#<uuid>` | `CLOSED#<UTC timestamp>` | Legacy recovered incident, still readable |

The administrator site limit relies on the API Lambda's reserved concurrency of one and a strongly consistent configuration read. The monitor Lambda also runs one batch at a time. The public status and incidents routes expose enabled sites and selected incident fields. The frontend uses Cognito's Secure Remote Password flow and calls the API with the resulting ID token. The CloudWatch dashboard tracks request, latency, Lambda, and delivery failure metrics. The alarms record state in CloudWatch, while SNS email is used for website downtime and recovery.
