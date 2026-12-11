# Marriable

An AI-powered cloud coding workspace combining a streaming coding agent, isolated per-project Ubuntu sandbox VMs (noVNC Chromium + VS Code `code-server`), persistent `/home/gem` storage on Kubernetes, and one-step public subdomain publishing via Cloudflare Tunnel.

![Marriable Workspace — AI Coding Agent, Live VNC Browser, and VS Code](docs/screenshots/workspace-ai-coding.png)

---

## Features

- **Streaming AI Coding Agent (`POST /api/sse/chat`)** — OpenAI-compatible tool-calling loop wired directly to each sandbox's MCP server (`@modelcontextprotocol/sdk`), with parallel tool execution, automatic context compaction, Abort/Stop control, and SSE keep-alive heartbeats.
- **Isolated Per-Project Sandbox VMs** — Provisions `ghcr.io/agent-infra/sandbox:latest` environments on Kubernetes (default) or Docker, giving every project an Ubuntu desktop, Chromium browser (live VNC embed), VS Code Web (`code-server`), and bash/Jupyter/file MCP tools.
- **Full VM Lifecycle Controls** — Start, Stop (`replicas=0`), and Restart sandboxes directly from the workspace toolbar with live state, node placement, RAM limit, and disk telemetry.
- **Persistent `/home/gem` Storage** — Creates a Kubernetes `PersistentVolumeClaim` (`pvc-<vmName>`, `5Gi` default) mounted at `/home/gem` with `Recreate` rollout strategy so files, installed packages, and running projects survive VM stops and restarts.
- **Portless DNS Sandbox Routing** — Each Kubernetes sandbox exposes a pure `ClusterIP` Service (`vm-<slug>`) without per-container host ports; an in-cluster wildcard Nginx `sandbox-gateway` routes `<vm-name>.<SANDBOX_BASE_DOMAIN>` to each pod.
- **One-Step Subdomain Publishing** — Built-in AI platform tools (`publish_subdomain` and `unpublish_subdomain`) create a dedicated `ClusterIP` Service targeting any port inside a project's sandbox and register/delete a proxied CNAME on `<slug>.<PUBLISH_BASE_DOMAIN>` backed by `cloudflared-publish`.
- **Auth, Ownership & Health** — Better Auth email/password sessions stored in PostgreSQL via Drizzle ORM with strict per-user project/conversation ownership verification and a `GET /api/health` readiness endpoint.
- **Plug-and-Play Cluster Bootstrap & Cleanup** — Idempotent `pnpm k8s:bootstrap` and `pnpm k8s:cleanup` scripts configure RBAC, `sandbox-gateway`, `local-path-provisioner` (if no default `StorageClass` exists), and optional Cloudflare Tunnel credentials.

---

## Screenshots

| Live Kubernetes Sandbox (VNC + Code Server) | VM Lifecycle (Stopped State & One-Click Start) |
| --- | --- |
| ![Live Kubernetes Sandbox](docs/screenshots/workspace-running.png) | ![VM Lifecycle Stopped State](docs/screenshots/vm-lifecycle-stopped.png) |

| Projects Dashboard with Live Sandbox Status |
| --- |
| ![Projects Dashboard](docs/screenshots/projects-dashboard.png) |

---

## Architecture Overview

Marriable separates control-plane state (PostgreSQL), VM orchestration (Kubernetes REST API / Docker Engine), sandbox traffic routing (wildcard Nginx `sandbox-gateway`), and public HTTPS ingress (`cloudflared-publish`).

```mermaid
flowchart LR
    User["Browser UI (TanStack Start + React 19)"] --> App["Marriable Server (API + SSR + SSE Agent)"]
    User -. "VNC / Code Server" .-> Gateway["Nginx sandbox-gateway (Wildcard Host Routing)"]

    App --> DB["PostgreSQL + Drizzle ORM"]
    App --> K8sAPI["Kubernetes API Server (marriable-controller SA)"]
    App --> Gateway
    App -. "publish_subdomain" .-> CF["Cloudflare DNS API"]

    Gateway --> SandboxPod["Sandbox Pod + ClusterIP Service (vm-*)"]
    SandboxPod --> PVC["PersistentVolumeClaim (/home/gem)"]
    App -. "MCP Streamable HTTP / SSE" .-> Gateway

    PublicUser["Public HTTPS Visitor"] --> CFEdge["Cloudflare Edge (*.PUBLISH_BASE_DOMAIN)"]
    CFEdge --> Cloudflared["cloudflared-publish Deployment"]
    Cloudflared --> Gateway
    Gateway --> PubSvc["Published App ClusterIP Service (pub-*)"]
    PubSvc --> SandboxPod
```

1. **Workspace & Chat (`src/routes/projects/$prjId.tsx`, `src/routes/api/sse/chat.ts`)** — Streams assistant text and tool events over SSE (`POST`), persists messages in PostgreSQL (`llm_history`), and connects to the project's MCP server through `<vmName>.<SANDBOX_BASE_DOMAIN>/mcp`.
2. **Kubernetes Controller (`src/lib/k8s-sandbox.server.ts`)** — Uses either `KUBE_API_URL` + `KUBE_API_TOKEN` or the mounted pod ServiceAccount (`marriable-controller`) to manage sandbox `Deployment`, `Service`, and `PersistentVolumeClaim` objects directly over HTTPS.
3. **Gateway & Publishing (`k8s/sandbox-gateway.yaml`, `src/lib/cloudflare-publish.server.ts`)** — Nginx matches `*.<PUBLISH_BASE_DOMAIN>` to `pub-<slug>:80` and `<vmName>.*` to `<vmName>:8080` inside the cluster namespace.

---

## Quick Start

### Prerequisites

- **Node.js 22+** and **pnpm 11+**
- **PostgreSQL** reachable directly from the app host
- **Kubernetes cluster** (`kubectl` context or `--ssh <host>` for bootstrap) **or Docker daemon**

### 1. Install Dependencies & Configure Environment

```bash
pnpm install
cp .env-example .env
```

Edit `.env` with your PostgreSQL connection string (`DATABASE_URL`), `BETTER_AUTH_SECRET`, and OpenAI-compatible credentials (`OPENAI_API_URL`, `OPENAI_API_KEY`, `LLM_MODEL`).

### 2. Bootstrap Kubernetes Cluster (Plug & Play)

For Kubernetes mode (`SANDBOX_PROVIDER=kubernetes`), run the idempotent bootstrapper against your local `kubectl` context or over SSH:

```bash
# Using current kubectl context
pnpm k8s:bootstrap

# Or via SSH host with kubectl access
pnpm k8s:bootstrap -- --ssh your-k8s-host
```

`pnpm k8s:bootstrap` automatically:
1. Creates the `marriable-sandboxes` namespace and least-privilege `marriable-controller` ServiceAccount + Role (`deployments`, `deployments/scale`, `services`, `pods`, `persistentvolumeclaims`).
2. Installs Rancher `local-path-provisioner` if your cluster does not already have a default `StorageClass` (pass `--skip-storage-provisioner` to skip).
3. Deploys the wildcard Nginx `sandbox-gateway` (`NodePort` `30080` by default, configurable via `--service-type` and `--node-port`).
4. Optionally configures `cloudflared-publish` when Cloudflare tunnel credentials are available (`--cf-creds <file>`).
5. Writes scoped `KUBE_API_TOKEN` and `KUBE_API_CA_DATA` into `.env` (pass `--no-env` to opt out).

### 3. Push Database Schema & Start Dev Server

```bash
pnpm db:push
pnpm dev
```

Open `http://localhost:3000`, sign up, create a project, and start chatting with the agent in your live workspace.

### 4. Cleanup Sandbox Resources

```bash
# Preview sandbox VMs, PVCs, published services, and managed DNS records to delete
pnpm k8s:cleanup -- --dry-run

# Delete active sandbox VMs, PVCs, and published services (keeps gateway & RBAC)
pnpm k8s:cleanup

# Full teardown including gateway, cloudflared, RBAC, and namespace
pnpm k8s:cleanup -- --all
```

---

## Environment Variables

See [`.env-example`](.env-example) for a complete template.

| Group | Variables | Purpose |
| --- | --- | --- |
| **Server & Database** | `PORT`, `DATABASE_URL`, `DATABASE_SSL` | HTTP port (`3000`) and PostgreSQL connection pool |
| **Better Auth** | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `BETTER_AUTH_TRUSTED_ORIGINS` | Cookie/token signing and allowed origin allowlist |
| **LLM Provider** | `OPENAI_API_URL`, `OPENAI_API_KEY`, `LLM_MODEL` | OpenAI-compatible chat completions endpoint |
| **Sandbox Provider** | `SANDBOX_PROVIDER`, `SANDBOX_IMAGE`, `SANDBOX_SCHEME`, `SANDBOX_BASE_DOMAIN`, `VM_IDLE_TIMEOUT_MS` | `kubernetes` or `docker`, VM image, wildcard gateway domain, optional idle auto-stop (`0` disables) |
| **Kubernetes** | `KUBE_API_URL`, `KUBE_API_TOKEN`, `KUBE_API_INSECURE_TLS`, `KUBE_NAMESPACE`, `KUBE_PREFERRED_NODE` | External cluster API settings (auto-detected when running inside a pod) |
| **Persistent Storage** | `KUBE_PERSISTENT_STORAGE`, `KUBE_STORAGE_CLASS`, `KUBE_WORKSPACE_STORAGE_SIZE` | Enable/size per-sandbox `/home/gem` PVCs (`true`, `local-path`, `5Gi`) |
| **Cloudflare Publishing** | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_TUNNEL_ID`, `PUBLISH_BASE_DOMAIN` | Enables `publish_subdomain` / `unpublish_subdomain` AI tools |
| **Docker (Optional)** | `DOCKER_HOST`, `SANDBOX_PUBLIC_HOST` | Remote Docker daemon fallback when `SANDBOX_PROVIDER=docker` |

---

## Production Deployment

### Standalone Node.js Server

Build with `DEPLOY_TARGET=node` (skips the Netlify adapter and builds standard Node SSR + static assets) and serve with [`scripts/start-server.mjs`](scripts/start-server.mjs):

```bash
DEPLOY_TARGET=node pnpm build
pnpm start
```

### Docker

Build and run the multi-stage image defined in [`Dockerfile`](Dockerfile) (includes a container `HEALTHCHECK` against `GET /api/health`):

```bash
docker build -t marriable:latest .
docker run --rm -p 3000:3000 --env-file .env marriable:latest
```

### In-Cluster Kubernetes Deployment

[`k8s/marriable-app.yaml`](k8s/marriable-app.yaml) deploys Marriable inside `marriable-sandboxes` attached to the `marriable-controller` ServiceAccount so `KUBE_API_URL` and `KUBE_API_TOKEN` are auto-detected from the mounted pod credentials, with readiness and liveness probes on `/api/health`.

1. Update `image:` and `SANDBOX_BASE_DOMAIN` / `PUBLISH_BASE_DOMAIN` in `k8s/marriable-app.yaml`.
2. Create the runtime secret `marriable-app-secrets` (see comments in `k8s/marriable-app.yaml`).
3. Apply the manifest:

```bash
kubectl apply -f k8s/marriable-app.yaml
```

---

## Development & Verification Scripts

| Command | Description |
| --- | --- |
| `pnpm dev` | Start Vite + TanStack Start dev server on port `3000` |
| `pnpm exec tsc --noEmit` | Run strict TypeScript typechecking |
| `pnpm check` | Run Biome formatting and lint checks (`format` / `lint` also available) |
| `pnpm test` | Run Vitest unit tests |
| `DEPLOY_TARGET=node pnpm build` | Build production Node SSR + client bundle into `dist/` |
| `pnpm start` | Start standalone Node production server (`dist/server/server.js`) |
| `pnpm db:push` | Push Drizzle schema changes to PostgreSQL |
| `pnpm k8s:bootstrap` | Provision Kubernetes namespace, RBAC, storage, gateway, and optional `cloudflared` |
| `pnpm k8s:cleanup` | Clean up sandbox VMs, PVCs, published services, and managed DNS records |
