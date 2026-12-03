# Connect Dashboard

A real-time Amazon Connect dashboard: a static frontend plus a single Lambda (exposed through a Lambda Function URL) that reads live metrics from the Amazon Connect APIs.

## Features
- Configurable tile grid with drag-and-drop layout, resizable tiles, light/dark theme, auto-refresh
- Tile types: Agent Status, Queue Metrics, Call Statistics, Service Level, Call Volume Chart, Agent Performance, Wallboard, Queue Stat, Queue Wallboard
- Multi-region support (US, EU, Tokyo, Singapore) - one Lambda deployment per region
- Menu collapse, focus and fullscreen modes, compact tiles and text-size zoom for wall displays
- Dashboards (tile layouts) are saved in the browser's `localStorage` - no database needed

## Files
- `index.html` + `styles.css` - the frontend, served as a static site
- `lambda/` - the Lambda backend (`lambda.js`, `cognito-jwt.js`, `package.json`; Node.js)
- `template.yaml` - SAM template (Lambda, Function URL, IAM policy scoped to one Connect instance)

## Authentication (you must set this up)
The backend verifies a Cognito ID token on every request (signature, issuer, audience, expiry) and **rejects everything until you configure your own Cognito user pool and app client**. The frontend ships without a sign-in flow: you implement `getAuthToken()` in `index.html` using your own sign-in (Cognito Hosted UI, Amplify, ...). You can optionally restrict access to specific Cognito groups. See [INSTRUCTIONS.md](INSTRUCTIONS.md).
## Setup
See [INSTRUCTIONS.md](INSTRUCTIONS.md).