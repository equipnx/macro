# Self-Hosting Macro Sync On AWS

This folder runs Macro's collaborative-editing service (`services/sync_service`) in your own AWS account with no Cloudflare account. Everything here is additive: no upstream file is edited, so merging upstream `main` never conflicts with it.

## How It Works

The sync service is a Rust worker written against Cloudflare's Durable Objects. Instead of porting it, this runs the **unchanged upstream build** on workerd, the open-source runtime Cloudflare Workers run on, through Miniflare. That's the same engine the local stack uses (`wrangler dev`), minus the dev server.

```
browser ──wss──▶ ALB (TLS) ──http──▶ EC2: docker ▶ runner ▶ workerd ▶ sync worker (unchanged)
DSS ─────http────────────────────────▲                                   │
                                                                         ▼
                                            EBS volume /data: Durable Objects (SQLite), D1, KV, R2
```

- **Bindings come from upstream's `wrangler.docker.toml`.** If upstream adds a binding, the next image build picks it up.
- **All state stays on one encrypted EBS volume.** The on-disk layout matches `wrangler --persist-to`, so it's the same format as the local stack's `sync_state` volume.
- **No calls to Cloudflare.** The runner disables Miniflare's `request.cf` fetch, and wrangler telemetry is off.

## The Trade-Off: One Node

Durable Objects promise one live instance per document. Cloudflare provides that across its network. Here it's provided by running exactly one sync process that owns the state directory. The setup enforces that in three ways:

- An EBS volume attaches to one instance at a time.
- The runner keeps a heartbeat lock in `/data` and refuses to start if another runner is alive.
- The Pulumi stack replaces the instance delete-first, so two hosts never hold the volume.

If the host fails, EC2 auto-recovery brings it back on new hardware with the same volume and IP, usually within minutes. During that time live editing pauses. Clients reconnect and replay their edits from the op log, which the worker persists on every update. One `t4g.medium` comfortably serves a team of a few dozen people.

## Layout

| Path | What it is |
| --- | --- |
| `sync-service/runner/server.mjs` | Production runner: Miniflare with persistence, secrets from env, volume lock, D1 migrations, graceful shutdown |
| `sync-service/Dockerfile` | Thin layer over the upstream sync image: adds the runner and the deploy bundle |
| `sync-service/build.sh` | Builds the upstream image unchanged, then this layer; optionally pushes to ECR |
| `sync-service/test/` | Stand-in worker and smoke test for the runner (`test/run.sh`) |
| `infra/sync-service/` | Standalone Pulumi stack: EC2, EBS, IAM, logs, auto-recovery, AWS Backup, optional ALB rule |
| `local/docker-compose.aws-sync.yml` | Compose override that runs this image in the local stack |

## 1. Build The Image

```sh
# From the repo root. Default platform is linux/arm64 (Graviton).
PUSH=1 ECR_REPO=<account>.dkr.ecr.<region>.amazonaws.com/macro-sync aws/sync-service/build.sh
```

This runs `docker/sync-service.Dockerfile` as-is (Rust → wasm), then adds the runner. The runner layer bundles the worker with `wrangler deploy --dry-run`, which produces the same artifact Cloudflare would receive.

## 2. Create The Secret

The worker reads these secret bindings. Store them as one JSON secret in Secrets Manager. Each key becomes `WORKER_SECRET_<KEY>` in the container.

| Key | Value |
| --- | --- |
| `LOCAL_API_KEY` | Internal API key shared with the other services. `INTERNAL_API_SECRET_KEY` in the config names this binding. |
| `DOCUMENT_PERMISSIONS_SECRET` | Key used to sign document permission JWTs (the same value DSS uses) |
| `DSS_INTERNAL_AUTH_KEY` | Document storage service internal auth key |
| `SPS_API_SECRET_KEY` | Search processing service key |
| `LEXICAL_SERVICE_AUTH_KEY` | Lexical service key |

```sh
aws secretsmanager create-secret --name macro-sync --kms-key-id <key> \
  --secret-string file://macro-sync-secret.json
```

## 3. Deploy

```sh
cd aws/infra/sync-service
npm install
pulumi stack init prod
cp Pulumi.example.yaml Pulumi.prod.yaml   # fill in VPC, subnet, image, secret, vars
pulumi up
```

The stack creates a private EC2 instance (IMDSv2 only, no public IP, SSM access, no SSH), an encrypted gp3 data volume that's **kept if the stack is destroyed**, a CloudWatch log group, recover/reboot alarms, and a daily AWS Backup plan. If you set `albListenerArn` and `hostName`, it also adds a target group and a host-header rule.

**To roll out a new image or change a var:** update `imageUri` or `vars` in the stack config, then run `pulumi up`. That updates an SSM parameter, and the host restarts the container within a minute.

## 4. Point Macro At It

- **Web app:** build with `VITE_SYNC_SERVICE_HOST=sync.macro.example.com`. The browser then uses `https://` and `wss://` on that host.
- **Backend services** (document storage and anything else that calls sync): set `OVERRIDE_SYNC_SERVICE_URL=http://<internalUrl output>:8787`, or the ALB URL.
- **Worker vars** (`DSS_URL`, `SPS_URL`, `LEXICAL_SERVICE_URL`): set them under `vars` in the stack config so the worker can reach your internal services.
- **ALB idle timeout:** raise it to about 3600s so idle editors' WebSockets aren't cut every 60s. The client reconnects either way.

## Try It In The Local Stack

```sh
TAG=local aws/sync-service/build.sh
docker compose -f <stack compose file> -f aws/local/docker-compose.aws-sync.yml up -d sync_service
```

It reuses the stack's `sync_state` volume, so existing local documents carry over. Then do these checks before trusting it with real work:

- Open a doc in two browsers and edit in both.
- Run `docker kill` on the sync container mid-edit, let it restart, and confirm nothing was lost.
- Check that AI edits and history still work.

## Operations

- **Logs:** CloudWatch group `/macro-sync-<stack>`, stream `sync`. Worker logs are JSON.
- **Shell:** `aws ssm start-session --target <instanceId>`, then `journalctl -u macro-sync`.
- **Restart:** `sudo systemctl restart macro-sync` (clients reconnect on their own).
- **Restore:** create a volume from an AWS Backup recovery point in the same AZ, stop the instance, swap the attachment, start it. Or point the stack at the restored volume.
- **Disk:** watch volume usage. Grow it with `volumeSizeGb` plus `xfs_growfs /srv/macro-sync`.

## Pulling Upstream

```sh
git fetch upstream && git merge upstream/main   # aws/ never conflicts
aws/sync-service/test/run.sh                    # runner vs upstream's pinned wrangler/miniflare
aws/sync-service/build.sh                       # fails loudly if the worker build changed
```

Then run the local-stack checks above, and deploy by bumping `imageUri`. The things worth reading in an upstream diff are changes to `services/sync_service/wrangler.docker.toml` (new bindings or secrets) and `docker/sync-service.Dockerfile`.

## What Else Upstream Runs On Cloudflare

| Worker | Needed? |
| --- | --- |
| `services/ai_editing_service` | Yes, for AI edits to documents. It uses D1 and the Browser Rendering binding. The same runner can host it with its own config (`WRANGLER_CONFIG`, `WRANGLER_ENV=local`). Not done here yet; Browser Rendering needs checking. |
| `analytics_proxy_service` | No. It proxies PostHog/Datadog telemetry. |
| `mcp_chatgpt_service` | Only if you want the ChatGPT app. |
| `bots_service/*`, `cla_service`, `packages/sdk-docs` | No. Macro's internal bots, CLA signing and docs site. |

## HIPAA Notes

This keeps document content inside your account:

- EBS and backups are encrypted with your KMS key.
- Logs go to CloudWatch, with optional KMS.
- Secrets live in Secrets Manager and only touch tmpfs on the host.
- Nothing leaves the VPC except calls to the internal services you configure.

TLS ends at the ALB, and traffic from the ALB to the instance is HTTP inside the VPC. If your policy requires encryption on that hop, front the container with a TLS sidecar or use an NLB with TLS passthrough. Treat this as infrastructure you still need to review against your own controls, not a compliance attestation.
