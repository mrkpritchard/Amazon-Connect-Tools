# Installation & Setup - Connect Dashboard

## Prerequisites
- An AWS account with permission to deploy Lambda and IAM
- AWS CLI and AWS SAM CLI installed and configured (`aws configure`)
- An Amazon Connect instance in each region you want to show
- A Cognito user pool and app client for sign-in (you provide these)
- Node.js 24 (the Lambda runtime is `nodejs24.x`)

## Placeholders to replace
| Placeholder | File | What to put there |
|---|---|---|
| `YOUR_CONNECT_INSTANCE_ID` | `lambda/lambda.js` (`INSTANCE_IDS`) | Connect instance ID for each region you use. Connect console -> your instance; the ARN ends in `instance/<id>`. Remove regions you do not use. |
| `YOUR_LAMBDA_FUNCTION_URL` | `index.html` (`LAMBDA_URLS`) | The `FunctionUrl` output of the stack deployed in that region. |

The AWS account ID used for Connect ARNs is read from the Lambda's own ARN at runtime.

## Authentication
1. Create (or reuse) a Cognito user pool and an app client. Users sign in and receive an **ID token**.
2. Deploy the backend with `CognitoUserPoolId` and `CognitoAppClientId` set. Optionally set `AllowedGroups` (comma-separated Cognito groups); leave it empty to allow any user of the app client. Set `AllowedOrigin` to the origin that hosts `index.html` so CORS only allows your site.
3. In `index.html`, implement `getAuthToken()` to return the signed-in user's ID token. Every API call sends it as `Authorization: Bearer <token>`.

Until the Cognito parameters are set the Lambda returns HTTP 500 ("Authentication is not configured"), and until `getAuthToken()` returns a token the page shows "Not signed in".

## Install
1. Edit `INSTANCE_IDS` in `lambda/lambda.js`.
2. Deploy the backend once per region:
   ```
   sam build
   sam deploy --guided --region <region> --parameter-overrides ConnectInstanceId=<instance-id> CognitoUserPoolId=<pool-id> CognitoAppClientId=<client-id> AllowedOrigin=<https://your-site>
   ```
3. Copy each stack's `FunctionUrl` output into `LAMBDA_URLS` in `index.html`.
4. Implement `getAuthToken()` in `index.html` (see Authentication).
5. Host `index.html` and `styles.css` on any static host (S3 + CloudFront, for example).
6. Open the page, sign in, pick a region and add tiles with the **Add Tile** controls. Use **Save As...** to store a dashboard.

## Be aware
- Dashboards are stored per browser (`localStorage`); they are not shared between users or devices.
- Auto-refresh calls Amazon Connect APIs on every interval for every open browser. Keep the interval reasonable and watch API usage/cost if many people leave the dashboard open.
- Region, Connect instance IDs and resource names must match your environment. Review the IAM policy in `template.yaml` and scope it to least privilege.