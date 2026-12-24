---
title: Deployment
description: "Deploy a Kora.js offline-first app: build the client, host the sync server with Docker on Fly.io or Railway, and configure Postgres, TLS, and wss."
---

# Deployment

This guide walks you through deploying a Kora.js app to the internet. By the end, your app will have a public URL where anyone can use it, with real-time sync across devices.

**Time required:** ~10 minutes for your first deploy.

## The Fastest Path: `kora deploy`

If you scaffolded your app with `npx create-kora-app@beta` and chose a sync template, you already have everything needed. One command handles the entire deployment:

```bash
kora deploy
```

That's it. Kora will prompt you for a platform, build your app, and deploy it.

::: tip New to deployment?
If you've never deployed an app before, we recommend **Fly.io**. It has a generous free tier and works well with Kora's real-time sync. The guide below walks you through every step.
:::

---

## Deploy to Kora Cloud

Kora Cloud runs Kora apps for you: the sync server, a PostgreSQL database, file storage, verified daily backups, an address under `onkora.app`, and a preview for every pull request. Nothing to install besides the Kora CLI. Self-hosting stays exactly as it is; Kora Cloud is one more place to deploy.

```bash
kora login
kora deploy --platform kora-cloud --prod
```

`kora login` prints a short code and opens the Kora Cloud console. Approve the code there (check it matches your terminal) and the CLI is signed in on this machine. It works over SSH too: open the printed link on any device. The sign-in is kept in `~/.config/kora/cloud.json`, readable by you only, and lasts 90 days. `kora whoami` shows which account is used, and `kora logout` ends it. You can also see and end CLI sign-ins in the console under **Account settings**.

The first `kora deploy` asks which organization and project to deploy to (or creates the project), and links the directory in `.kora/cloud.json`. That file holds two ids and nothing secret, so it can be committed. Later deploys ask nothing.

Each deploy uploads the project's source, the files git would commit; inside a monorepo, the whole repository. `node_modules`, `.git`, `.kora` and `.env` files are never uploaded. To leave out other files the repository keeps but the app doesn't need, such as design sources or recordings, list them in a `.koraignore` (`.gitignore` syntax) at the repository root, or in the project's folder in a monorepo. Kora Cloud then builds and deploys it exactly as it would a push to the production branch, and the CLI follows each stage until the app is live:

```text
→ Uploading 84 files (0.4 MiB) at 9ce6070
→ Building image on Kora Cloud...
→ Provisioning environment...
→ Verifying the app...
✓ Deployment completed: https://my-app.onkora.app
→ Sync endpoint: wss://my-app.onkora.app/kora-sync
```

From the CLI, Kora Cloud deploys to production. Previews come from pull requests: connect the repository in the console and every pull request gets its own preview with an empty database.

Set environment variables and secrets in the console (project **Settings**); the CLI never handles them. If the build fails, the CLI prints the end of the build log and the reason. Production keeps running the previous release until a new one is verified.

In CI, set `KORA_CLOUD_TOKEN` to a CLI sign-in's token instead of running `kora login`, and pass `--confirm --prod` from a folder linked to the project: `.kora/cloud.json` holds only the organization and project ids (`{"organizationId": "…", "projectId": "…"}`), so CI can write it before deploying. A failure prints one line saying what to do; set `KORA_DEBUG=1` to also see where it happened. To roll back, use **Roll back** on an earlier deployment in the console.

### Moving an existing app to Kora Cloud

An app already running elsewhere (self-hosted, or on another platform) brings its data along in three steps. The app where it runs now is only read, never changed.

```bash
kora deploy --platform kora-cloud --prod              # 1. deploy the app once, with an empty database
DATABASE_URL=postgresql://... KORA_BLOB_DIR=/data/blobs \
  kora export --out my-app.tar                         # 2. bundle its database and files
kora import my-app.tar --platform kora-cloud           # 3. bring them in
```

`kora export` reads the whole PostgreSQL database with `pg_dump` (install PostgreSQL's client tools, the same major version as the database server or newer; `--pg-bin` points at them) and the files in the folder `KORA_BLOB_DIR` names. It writes one `.tar` in the same format as a backup downloaded from Kora Cloud. Files kept in an object store (`KORA_BLOB_STORE_URL`) need copying to a folder first, keeping their `<aa>/<hash>` layout.

`kora import` uploads the file straight to the project's own backup storage, through a link that can write that one file and expires after 90 minutes; Kora Cloud never passes the data through its control plane. It then checks the import exactly like a backup: the database is restored into a scratch copy, every Kora operation must match its content hash, and every file must match its name. It needs an owner of the organization.

**Operations your own tools wrote.** An app whose scripts wrote straight into the server's database (seeding content under random ids, or repairing stored operations in place) has operations that don't match their content hashes, and the import is refused with their count. If those scripts are the reason, import again accepting exactly that count:

```bash
kora import my-app.tar --platform kora-cloud --accept-unverified 8349
```

Kora Cloud records each accepted operation with a digest of its content. Later backups pass them only while that content is unchanged, so any change after the import is still caught, and any other count is refused. The ids stay as they are, so devices that already hold these operations keep syncing them. To keep new data verifiable, write through the app or the server's routes rather than into the database.

The result is a verified backup marked **Imported** on the project's **Backups** page, and production's data is still unchanged. From there, **Replace production's data** loads it into production, or **Restore to a new environment** opens a copy to try first. Take the bundle's data at a quiet moment, or stop writes to the old app first: anything written there after the export stays behind.

---

## Step-by-Step: Deploy to Fly.io

### Step 1: Create your app

Skip this if you already have a Kora app. Otherwise:

```bash
npx create-kora-app@beta my-app --yes
```

`--yes` picks the recommended template (React, Tailwind, with sync) and your package manager, and
installs the dependencies. Then verify it runs locally:

```bash
cd my-app
pnpm dev
```

Open `http://localhost:5173` in your browser. You should see a working todo app. Close the dev server when you're done (Ctrl+C).

### Step 2: Install the Fly CLI

Fly.io needs a small command-line tool installed on your computer.

**macOS:**

```bash
brew install flyctl
```

**Linux/WSL:**

```bash
curl -L https://fly.io/install.sh | sh
```

**Windows (PowerShell):**

```powershell
pwsh -Command "iwr https://fly.io/install.ps1 -useb | iex"
```

Verify it's installed:

```bash
fly version
```

You should see a version number like `0.3.x`. If you get "command not found", close and reopen your terminal.

### Step 3: Create a Fly.io account and log in

If you don't have an account yet, create one at [fly.io](https://fly.io). The free tier includes enough resources to run a Kora app.

Then log in from your terminal:

```bash
fly auth login
```

This opens a browser window. Sign in and return to your terminal.

### Step 4: Deploy

Make sure you're in your project directory, then run:

```bash
kora deploy
```

Kora will ask:

```
? Where do you want to deploy?
    Kora Cloud (managed: database, files, backups and previews included)
  > Fly.io
```

Select **Fly.io**. Kora then:

1. Generates a Dockerfile and deployment configuration
2. Bundles your server code into a single file
3. Builds your client (React app) for production
4. Creates your app on Fly.io
5. Deploys everything

After a minute or two, you'll see:

```
✓ Deployment completed: https://my-app.fly.dev
  Sync endpoint: wss://my-app.fly.dev/kora-sync
```

Open that URL in your browser. Your app is live.

### Step 5: Verify sync works

The sync templates sync only for **signed-in** users: while nobody is signed in, the app works
locally and sync waits (`status: 'auth-required'`). To sign in, set `KORA_AUTH_SECRET` and the
Google OAuth variables (`KORA_GOOGLE_CLIENT_ID`, `KORA_GOOGLE_CLIENT_SECRET`,
`KORA_GOOGLE_REDIRECT_URI`) as secrets on the platform (`fly secrets set ...`), redeploy, and sign
in with Google. See the project's README and [Authentication](/guide/authentication).

Then open the URL in two browsers signed in as the same user (or on your phone). A todo added in
one appears in the other within a second.

::: tip A quick demo without accounts
For a throwaway demo, change `createKoraAuthSync({ authClient, schema })` in `src/auth.ts` to
`createKoraAuthSync({ authClient, schema, anonymous: 'allow' })` and leave `KORA_AUTH_SECRET`
unset. Every visitor then syncs anonymously into **one shared data space**, so never ship it.
:::

---

## Subsequent Deploys

After your first deploy, Kora remembers your settings. Just run:

```bash
kora deploy
```

It reuses your platform, app name, and region from the previous deploy.

---

## Non-Interactive Deploy (CI/CD)

For automated deployments in a CI/CD pipeline, pass all options as flags:

```bash
kora deploy --platform=fly --app=my-app --region=iad --confirm
```

The `--confirm` flag tells Kora to fail fast instead of prompting.

---

## Managing Your Deployment

### Check status

```bash
kora deploy status
```

Shows whether your app is healthy, its URL, and sync endpoint. On Kora Cloud it also says how the running version is doing (Kora Cloud reads it every few minutes), not only whether the latest deployment finished, which commit is running and where it came from, and the connected repository. `--json` prints it all as [one object](/api/cli#deploy-status-json) for scripts.

### Restart

```bash
kora deploy restart
```

Starts the running version again with the same release, settings and data: a fresh server process. Available on Kora Cloud; on other platforms, use their own dashboard.

### View logs

```bash
kora deploy logs
```

Shows recent output from your deployed app. Useful for debugging issues.

### Observability endpoints

`createProductionServer` exposes these operational endpoints:

- `GET /health` for public platform health checks.
- `GET /__kora/status` for server status.
- `GET /__kora/metrics` for Prometheus-format metrics.
- `GET /__kora/events` for live Server-Sent Events.
- `GET /__kora` for the built-in dashboard.
- `GET /__kora/insights` for device, sync and operation counts without record values or user ids ([operator insights](/guide/production-server#operator-insights-kora-insights)).
- `POST /__kora/backup/export` and `/__kora/backup/import` for [server backups](/guide/backup-restore#sync-server-backups).

Set `KORA_ADMIN_TOKEN`, `KORA_METRICS_TOKEN`, and `KORA_BACKUP_TOKEN` in production (`KORA_INSIGHTS_TOKEN` opens `/__kora/insights` and nothing else). `createProductionServer` reads them from the environment when the app passes no `operationalAuth` token; with `NODE_ENV=production`, an endpoint group without a token is disabled (403). To have none of them, whatever the host sets, see [No operational endpoints](/guide/production-server#no-operational-endpoints). Then call protected endpoints with:

```bash
curl -H "Authorization: Bearer $KORA_ADMIN_TOKEN" https://your-app.example.com/__kora/status
```

The CLI reads the same token from `KORA_ADMIN_TOKEN`, or you can pass it directly:

```bash
kora status --url https://your-app.example.com --token "$KORA_ADMIN_TOKEN"
kora logs --url https://your-app.example.com --token "$KORA_ADMIN_TOKEN"
```

### Roll back

```bash
kora deploy rollback
```

Reverts to the previous deployment. Use this if a deploy breaks something.

### Start fresh

```bash
kora deploy --reset
```

Deletes all deployment state and generated files. Your next `kora deploy` will start from scratch.

---

## Deploy to Railway

Railway is another good option, especially if you prefer a dashboard-based workflow.

### Prerequisites

Install the Railway CLI:

```bash
npm install -g @railway/cli
railway login
```

### Deploy

```bash
kora deploy --platform=railway
```

The flow is the same as Fly.io. Kora handles Dockerfile generation, bundling, and deployment.

---

## Deploy to AWS

Kora supports two AWS deployment targets: **Lightsail Containers** (simpler, cheaper) and **ECS Fargate** (production-grade, scalable). Both use Docker containers and require the AWS CLI.

### Prerequisites (both AWS options)

1. **Install Docker Desktop:**

   Both AWS options build a Docker container image locally before pushing to AWS. You need Docker running on your machine.

   Download from [docker.com/get-started](https://www.docker.com/get-started/) and make sure Docker Desktop is **running** (not just installed) before deploying.

   Verify:

   ```bash
   docker --version
   ```

2. **Install the AWS CLI:**

   **macOS:**

   ```bash
   brew install awscli
   ```

   **Linux:**

   ```bash
   curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip"
   unzip awscliv2.zip
   sudo ./aws/install
   ```

   **Windows:**

   Download and run the installer from [AWS CLI install page](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html).

3. **Configure credentials:**

   ```bash
   aws configure
   ```

   Enter your AWS Access Key ID, Secret Access Key, and preferred region (e.g., `us-east-1`). You can create an access key in the [AWS IAM console](https://console.aws.amazon.com/iam/).

4. **Verify it works:**

   ```bash
   aws sts get-caller-identity
   ```

   You should see your account ID and ARN.

### Option A: AWS Lightsail Containers

**Best for:** Simple deployments, side projects, and small-to-medium apps. Lightsail has predictable pricing starting at $7/month for a nano container.

#### Additional prerequisite: lightsailctl plugin

Lightsail requires the `lightsailctl` plugin to push container images. Install it once:

**macOS:**

```bash
brew install aws/tap/lightsailctl
```

**Linux:**

```bash
curl "https://s3.us-west-2.amazonaws.com/lightsailctl/latest/linux-amd64/lightsailctl" -o "/usr/local/bin/lightsailctl"
chmod +x /usr/local/bin/lightsailctl
```

**Windows:**

```powershell
Invoke-WebRequest -Uri "https://s3.us-west-2.amazonaws.com/lightsailctl/latest/windows-amd64/lightsailctl.exe" -OutFile "C:\Program Files\Amazon\lightsailctl\lightsailctl.exe"
```

Verify:

```bash
aws lightsail push-container-image --help
```

#### Deploy

```bash
kora deploy --platform=aws-lightsail
```

Or select "AWS Lightsail Containers" when prompted interactively.

Kora will:
1. Create a Lightsail container service (nano size, 1 instance)
2. Build your Docker image locally
3. Push the image to Lightsail via `lightsailctl`
4. Create a deployment with health check configuration
5. Return your live URL

#### Environment variables

Kora automatically forwards these environment variables from your machine to the Lightsail container:

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | For PostgreSQL | Connection string (e.g., `postgres://user:pass@host/db?sslmode=require`) |
| `KORA_AUTH_SECRET` | For sign-in | Secret that signs session tokens; without it the server runs with sign-in off. Generate with `openssl rand -base64 32` |
| `KORA_AUTH_SECRET_PREVIOUS` | Optional | The previous secret while you rotate it, so existing sessions stay valid |
| `KORA_GOOGLE_CLIENT_ID`, `KORA_GOOGLE_CLIENT_SECRET`, `KORA_GOOGLE_REDIRECT_URI`, `KORA_OAUTH_PKCE` | For Google sign-in | OAuth settings the template server reads |
| `KORA_ADMIN_TOKEN`, `KORA_BACKUP_TOKEN`, `KORA_METRICS_TOKEN`, `KORA_INSIGHTS_TOKEN` | Optional | Tokens for the operational endpoints |
| `KORA_TRUST_PROXY` | Optional | Trusted proxy hops in front of the container |
| `KORA_ALLOWED_ORIGINS` | Optional | Extra origins allowed to call the server (for example a native app's origin) |
| `KORA_BLOB_STORE_URL`, `KORA_BLOB_STORE_ACCESS_KEY_ID`, `KORA_BLOB_STORE_SECRET_ACCESS_KEY`, `KORA_BLOB_STORE_REGION`, `KORA_BLOB_STORE_ENDPOINT` | For file fields | An S3-compatible object store for files (`s3://<bucket>`). Without one, files are kept on the container's disk, which a redeploy replaces |
| `PUBLIC_URL` | Optional | Public URL of your app (for OG meta tags, email links, etc.) |
| `NODE_ENV` | Optional | Defaults to the image's value |

Set them before deploying:

```bash
export DATABASE_URL="postgres://user:pass@ep-xxx.us-east-2.aws.neon.tech/neondb?sslmode=require"
export KORA_AUTH_SECRET="$(openssl rand -base64 32)"
kora deploy --platform=aws-lightsail --confirm
```

An older `AUTH_SECRET` is still forwarded as `KORA_AUTH_SECRET`, with a warning; rename it.

You can also update environment variables after deployment via the [Lightsail console](https://lightsail.aws.amazon.com/) under your container service's deployment settings.

**Example output:**

```
✓ Deployment completed: https://my-app.abc123.us-east-1.cs.amazonlightsail.com
  Sync endpoint: wss://my-app.abc123.us-east-1.cs.amazonlightsail.com/kora-sync
```

::: tip Scaling Lightsail
To change the container size or instance count after your first deploy, use the AWS console or CLI:
```bash
aws lightsail update-container-service \
  --service-name my-app \
  --power small \
  --scale 2
```
Available powers: `nano`, `micro`, `small`, `medium`, `large`, `xlarge`.
:::

### Option B: AWS ECS Fargate

**Best for:** Production deployments that need auto-scaling, load balancing, and fine-grained control. ECS Fargate runs your containers without managing servers.

```bash
kora deploy --platform=aws-ecs
```

Or select "AWS ECS Fargate" when prompted interactively.

Kora will:
1. Check that the `ecsTaskExecutionRole` IAM role exists (tasks need it to pull the image and write logs). If it does not, the deploy stops before building anything and prints the two commands that create it: `aws iam create-role` with an `ecs-tasks.amazonaws.com` trust policy, and `aws iam attach-role-policy` with `AmazonECSTaskExecutionRolePolicy`. The check runs with the credential check, before anything is provisioned. Any other AWS error, such as missing permissions to read the role or update the service, stops the deploy with AWS's message instead of setup steps.
2. Create an ECR repository for your Docker image
3. Create an ECS cluster and CloudWatch log group
4. Build and push your Docker image to ECR
5. Register an ECS task definition with health checks
6. Update the ECS service, if it exists

The deploy reports only what happened. It names a live URL only when the service sits behind a load balancer, and then it is the load balancer's DNS name; without one, the address belongs to the task and changes on each deployment, so none is printed.

**First-time setup note:** ECS Fargate requires networking configuration (VPC, subnets, security groups) that varies by AWS account, so Kora does not create the service. On the first deploy, when no service exists yet, Kora pushes the image and registers the task definition, then stops with "Not deployed yet" (nothing is running) and the `aws ecs create-service` command to run once with your VPC settings. Run the deploy again afterwards:

```bash
aws ecs create-service \
  --cluster my-app \
  --service-name my-app \
  --task-definition my-app \
  --desired-count 1 \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-xxx],securityGroups=[sg-xxx],assignPublicIp=ENABLED}" \
  --region us-east-1
```

After the service is created, subsequent deploys with `kora deploy` work automatically.

::: tip Using PostgreSQL with AWS
For production AWS deployments, use a managed PostgreSQL service (Amazon RDS, Neon, Supabase) instead of SQLite. Set the `DATABASE_URL` environment variable before deploying:

**Lightsail**: Kora automatically forwards `DATABASE_URL` from your shell to the container. See [Environment variables](#environment-variables) above. You can also update it later via the Lightsail console.

**ECS**: add `DATABASE_URL` to the task definition's environment variables or use AWS Secrets Manager.

See [Storage backends](#storage-backends) below for server code examples.
:::

### CI/CD with AWS

Both AWS adapters work in non-interactive mode:

```bash
# Lightsail
kora deploy --platform=aws-lightsail --app=my-app --region=us-east-1 --confirm

# ECS Fargate
kora deploy --platform=aws-ecs --app=my-app --region=us-east-1 --confirm
```

Make sure your CI environment has AWS credentials configured (e.g., via `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` environment variables).

---

## Deploy a Tauri Desktop App's Sync Server

Tauri desktop apps store data locally in native SQLite. To sync across multiple devices, you deploy the **sync server**; the desktop binary is distributed separately.

### How it differs from web deployment

| | Web App | Tauri Desktop App |
|---|---------|-------------------|
| **Client** | Deployed with the server (static files) | Distributed as a native binary (.dmg, .msi, .deb) |
| **Sync server** | Same deployment serves both | Deployed independently |
| **`staticDir`** | Points to `./dist` (built frontend) | Not needed (desktop doesn't serve HTML) |
| **Sync URL** | Derived from page host | Set via `VITE_SYNC_URL` at build time |

### Step 1: Deploy the sync server

From your Tauri project directory:

```bash
pnpm deploy:server
```

This is the same `kora deploy` command used for web apps. It works with all supported platforms (Fly.io, Railway, AWS).

::: tip
The sync server for a Tauri app is identical to a web app's server: it's just a Node.js process with WebSocket support. Any deployment method in this guide works.
:::

### Step 2: Build the desktop binary with the server URL

Once deployed, build the desktop app pointing to your server:

```bash
VITE_SYNC_URL=wss://my-app.fly.dev/kora-sync pnpm build
```

### Step 3: Distribute

Share the built installers from `src-tauri/target/release/bundle/` with your users. Every installed copy syncs through your deployed server.

For the full Tauri workflow, see the [Tauri Desktop Guide](/guide/tauri-desktop).

---

## More Platforms (Coming Soon)

The following platforms appear in the `kora deploy` interactive prompt but are not yet implemented:

- **Render**: Web service deployment with automatic HTTPS
- **Docker (self-hosted)**: Generate a production Docker image for any hosting environment

Selecting these will show a "not implemented yet" message. For now, use Kora Cloud, Fly.io, Railway, or one of the AWS options. If you need to deploy to an unsupported platform, see [Manual Server Setup](#advanced-manual-server-setup) below.

---

## What `kora deploy` Does Under the Hood

You don't need to know this to use it, but if you're curious:

1. **Generates a Dockerfile** in `.kora/deploy/`, a recipe for building your app's container image
2. **Bundles your server**: combines `server.ts` and its dependencies into a single `server-bundled.js` file using esbuild
3. **Builds your client**: runs `vite build` to create optimized HTML, CSS, and JavaScript for the browser
4. **Generates platform config**: creates `fly.toml` (Fly.io), `railway.json` (Railway), or configures AWS resources (ECS/Lightsail) with the right settings
5. **Provisions the app**: creates the app on the platform if it doesn't exist yet
6. **Deploys**: pushes the container image and starts your app

All generated files go into `.kora/deploy/`. Add this to your `.gitignore`:

```
.kora/deploy/
```

---

## Advanced: Manual Server Setup

If you want full control over your deployment (or need to deploy to a platform Kora doesn't support yet), you can set up the server manually.

### Install the server package

```bash
pnpm add @korajs/server@beta
```

### Create a server entry file

Create `server.ts` in your project root:

<!-- docs-check: skip imports the project's own src/schema -->
```typescript
import { createProductionServer, createSqliteServerStore } from '@korajs/server'
import schema from './src/schema'

const store = createSqliteServerStore({ filename: './kora-server.db' })
await store.setSchema(schema)

const server = createProductionServer({
  store,
  port: Number(process.env.PORT) || 3001,
  staticDir: './dist',
  syncPath: '/kora-sync',
  operationalAuth: {
    adminToken: process.env.KORA_ADMIN_TOKEN,
    metricsToken: process.env.KORA_METRICS_TOKEN,
    backupToken: process.env.KORA_BACKUP_TOKEN,
  },
})

server.start().then((url) => {
  console.log(`Kora app running at ${url}`)
})
```

`createProductionServer` serves both your built frontend files and the WebSocket sync endpoint on a single port. `/health` is public for deploy platform health checks. `/__kora/*` operational endpoints are token-protected when you set the matching token environment variables (the server reads `KORA_ADMIN_TOKEN`, `KORA_METRICS_TOKEN`, `KORA_BACKUP_TOKEN` and `KORA_INSIGHTS_TOKEN` itself, so passing them as above is optional); with `NODE_ENV=production`, an endpoint group without a token is disabled.

The server also reads these settings from the environment:

| Variable | Effect |
|----------|--------|
| `KORA_TRUST_PROXY` | Reverse proxies trusted for the client address (a hop count, or comma-separated IPs and CIDR ranges). Set it behind a load balancer so sign-in rate limits are per client. |
| `KORA_BLOB_STORE_URL`, `KORA_BLOB_DIR` | Where the bytes behind `t.blob()` fields are kept (an S3 bucket or Azure Blob container, or a directory that survives restarts). Unused bytes are swept daily. See [Central blob storage](/guide/production-server#central-blob-storage-and-scheduled-garbage-collection). |
| `KORA_ALLOWED_ORIGINS` | Comma-separated origins whose pages may call your HTTP routes and `/health`. Native app shells (Tauri) are always allowed. |

### Build and run

```bash
pnpm build                    # Build the client with Vite
node --import tsx server.ts   # Start the production server
```

### Connect the client

In your app code, point sync to the server:

<!-- docs-check-prelude
import { createApp, defineSchema, t } from 'korajs'
const schema = defineSchema({ version: 1, collections: { todos: { fields: { title: t.string() } } } })
-->

```typescript
const app = createApp({
  schema,
  sync: {
    url: 'wss://your-domain.com/kora-sync',
    autoConnect: true, // or call `app.sync?.connect()` yourself (it need not wait for `app.ready`)
  },
})
```

<!-- docs-check-prelude -->

### Storage backends

**SQLite** (default, good for single-server deployments):

```typescript
import { createSqliteServerStore } from '@korajs/server'

const store = createSqliteServerStore({ filename: './kora-server.db' })
```

**PostgreSQL** (recommended for production):

```bash
pnpm add postgres@^4.3.0
```

```typescript
import { createPostgresServerStore } from '@korajs/server'

const store = await createPostgresServerStore({
  connectionString: process.env.DATABASE_URL ?? 'postgres://localhost/kora',
})
```

**Memory** (development/testing only, data lost on restart):

```typescript
import { MemoryServerStore } from '@korajs/server'

const store = new MemoryServerStore()
```

### Docker (manual)

If you need a custom Dockerfile:

```dockerfile
FROM node:20-alpine
WORKDIR /app

# Install native module build tools
RUN apk add --no-cache python3 make g++

COPY package.json pnpm-lock.yaml ./
RUN npm install -g pnpm && pnpm install --prod

COPY dist ./dist
COPY server.ts ./

ENV PORT=3000
CMD ["node", "--import", "tsx", "server.ts"]
```

---

## Production Checklist

Before sharing your app publicly:

- [ ] **Use HTTPS/WSS**: Fly.io, Railway, and AWS Lightsail/ECS provide this automatically. If self-hosting, put a reverse proxy (nginx, Caddy) in front of your server.
- [ ] **Add authentication**: The default server accepts all connections. See [Sync Configuration](/guide/sync-configuration) for setting up token-based auth.
- [ ] **Use PostgreSQL for production**: SQLite works great for development and small deployments, but PostgreSQL is better for production workloads.
- [ ] **Add `.kora/deploy/` to `.gitignore`**: Generated deployment files shouldn't be committed.

---

## Troubleshooting

### "Fly CLI is required but not installed"

Install the Fly CLI and make sure it's in your PATH. See [Step 2](#step-2-install-the-fly-cli) above.

### "Could not find a server entry file"

Kora looks for `server.ts`, `server.js`, `src/server.ts`, or `src/server.js` in your project root. If you used a sync template, this file already exists. If not, create one. See [Manual Server Setup](#advanced-manual-server-setup).

### "Name has already been taken" on Fly.io

App names on Fly.io are globally unique. Pick a different name:

```bash
kora deploy --app=my-unique-app-name
```

### App deploys but shows a blank page

Check that your `server.ts` uses `createProductionServer` with `staticDir: './dist'`. The production server needs to know where your built frontend files are.

### "Cannot connect to the Docker daemon"

Docker Desktop must be **running** (not just installed) before deploying to AWS. Open Docker Desktop and wait for the engine to start, then retry `kora deploy`. You can verify Docker is ready with:

```bash
docker info
```

### "lightsailctl plugin was not found"

The Lightsail adapter uses the `lightsailctl` plugin to push container images. Install it before deploying:

**macOS:**

```bash
brew install aws/tap/lightsailctl
```

**Linux:**

```bash
curl "https://s3.us-west-2.amazonaws.com/lightsailctl/latest/linux-amd64/lightsailctl" -o "/usr/local/bin/lightsailctl"
chmod +x /usr/local/bin/lightsailctl
```

See [Lightsail prerequisites](#additional-prerequisite-lightsailctl-plugin) for all platforms.

### "AWS CLI is not authenticated"

Run `aws configure` and enter your credentials, or set the `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` environment variables. Verify with:

```bash
aws sts get-caller-identity
```

### Lightsail deploy stuck on "DEPLOYING"

Lightsail container deployments can take 2-5 minutes. Check status with:

```bash
kora deploy status
```

Or directly:

```bash
aws lightsail get-container-services --service-name my-app
```

If the deployment fails, check the container logs:

```bash
kora deploy logs
```

### "image does not provide linux/amd64 platform"

This happens on Apple Silicon Macs (M1/M2/M3/M4). AWS requires `linux/amd64` images, but Docker on Apple Silicon builds `linux/arm64` by default.

The `kora deploy` command handles this automatically for AWS adapters. If you're building manually, add the platform flag:

```bash
docker build --platform linux/amd64 -t my-app .
```

Note: Cross-platform builds are slower than native builds. This is normal on Apple Silicon.

### ECS service won't start

ECS Fargate requires proper networking. Make sure your security group allows inbound traffic on port 3001 and your subnets have internet access (either public subnets with `assignPublicIp=ENABLED` or private subnets with a NAT gateway).

### Sync not working after deploy

Make sure your client-side `sync.url` matches the deployed WebSocket URL. If you deployed to `my-app.fly.dev`, the sync URL is `wss://my-app.fly.dev/kora-sync`.

## Related guides

- [Production Server](/guide/production-server) covers the `createProductionServer` handle in depth: background-job data access via `server.kora`, size and rate limits, central blob storage, and scheduled blob garbage collection.
