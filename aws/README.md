# Self-Hosting Macro On AWS Without Cloudflare

> **Start with [`onebox/`](onebox/README.md).** It runs all of Macro on one EC2 instance (about $80 to $115 a month) using Macro's own single-machine mode. The multi-service layout described below (a workers host, a gateway on ECS, managed databases) costs about $750 or more a month. It's kept here for when the team outgrows one box.

This folder holds the pieces Macro needs to run in your own AWS account:

- **Sync and AI editing workers on your own host.** Macro's two Cloudflare workers that users depend on, collaborative editing (`services/sync_service`) and AI document editing (`services/ai_editing_service`), run on an EC2 host you control.
- **Claude through Amazon Bedrock.** Macro's Claude calls go to Bedrock in your account instead of Anthropic's API.

Everything lives under `aws/` and no upstream file is edited, with one exception: a patch of about 20 lines that lets the Rust services point their Claude calls somewhere else (see [The One Upstream Patch](#the-one-upstream-patch)). Merging upstream `main` into a fork never conflicts with `aws/`.

## The Pieces

```
browser ─wss─▶ ALB (TLS) ─▶ workers host (EC2 + EBS)
                              ├─ macro-sync         runner ▶ workerd ▶ sync worker (unchanged)
DSS, agents ────────────────▶ └─ macro-ai-editing   runner ▶ workerd ▶ AI editing worker (unchanged)
                                        │ api.anthropic.com rewritten by the runner
agents, harness ─ OVERRIDE_ANTHROPIC_API_URL ─▶ Bedrock gateway (ECS Fargate × 2, internal ALB)
                                                       └─ SigV4 ▶ bedrock-runtime /anthropic/v1/messages
```

| Path | What it is |
| --- | --- |
| `runner/server.mjs` | Runs an unchanged Cloudflare worker on workerd through Miniflare. Bindings come from the worker's own wrangler config. It also handles persistent state, secrets from env, an egress allowlist and host rewrites, a volume lock, D1 migrations and graceful shutdown. |
| `runner/test/` | Stand-in worker and smoke test (`runner/test/run.sh`). |
| `sync-service/Dockerfile` | A thin layer over the upstream sync image (built unchanged): adds the runner and the deploy bundle. |
| `ai-editing/Dockerfile` | Bundles the AI editing worker the way `wrangler deploy` would, then runs it on the runner. |
| `bedrock-gateway/` | The Anthropic API to Bedrock pass-through, with its own tests (`npm test`). |
| `build.sh` | Builds all three images, or any one; optionally pushes to ECR. |
| `infra/workers/` | Pulumi stack for the workers host: EC2, EBS, IAM, logs, auto-recovery, AWS Backup, optional ALB rule for sync. |
| `infra/bedrock-gateway/` | Pulumi stack for the gateway: ECS Fargate, internal ALB, IAM scoped to Claude, optional PrivateLink. |
| `local/` | Compose overrides that run these images in the local stack. |
| `onebox/`, `infra/onebox/` | Single-instance setup: trial runbook, Pulumi for the box, and the AWS resource catalog generated from upstream. |

## How The Workers Run

The runner hosts each upstream worker **unchanged** on workerd, the open-source runtime Cloudflare Workers run on. That's the same engine the local stack already uses through `wrangler dev`, minus the dev server.

- **Bindings track upstream.** They come from the worker's wrangler config, so a binding upstream adds is picked up on the next image build.
- **All state is local.** Durable Objects (SQLite), D1, KV and R2 live under `/data`, in the same layout as `wrangler --persist-to`. Nothing goes to Cloudflare: the runner skips Miniflare's `request.cf` fetch, and wrangler telemetry is off.
- **Egress is controlled.** `EGRESS_ALLOW` limits which hosts a worker may call. `EGRESS_REWRITE` sends a host somewhere else, WebSockets included. The AI editing worker uses that to send `api.anthropic.com` to the Bedrock gateway without changing its code. Blocked calls get a 403 and a log line naming the host only, because paths carry document tokens.

**The trade-off is one node for sync.** Durable Objects promise one live instance per document. Cloudflare provides that across its network; here it comes from one sync process owning the state directory. Three things enforce it:

- An EBS volume attaches to one instance at a time.
- The runner keeps a heartbeat lock and refuses to start beside another.
- The instance is replaced delete-first.

If the host fails, EC2 auto-recovery brings it back with the same volume and IP, usually within minutes. Live editing pauses meanwhile; clients reconnect and resync, since the worker writes each update to its op log as it arrives. A `t4g.large` comfortably serves a team of a few dozen.

## How Claude Reaches Bedrock

Bedrock serves Claude through the **Anthropic Messages API itself**, at `https://bedrock-runtime.<region>.amazonaws.com/anthropic/v1/messages`. So the gateway is a pass-through, not a translator. Per request it:

1. **Checks the caller's key.** Macro services present it as their `ANTHROPIC_API_KEY`.
2. **Maps model ids.** `claude-opus-4-8` becomes `us.anthropic.claude-opus-4-8`. Ids that already have a prefix pass through, and `MODEL_MAP` handles exceptions.
3. **Drops fast mode.** It removes the `speed` field and the `fast-mode-*` beta, which Bedrock doesn't offer. Requests run at normal speed.
4. **Signs with SigV4** using the ECS task role, so there are no long-lived AWS keys anywhere.
5. **Streams the response back unchanged**, SSE included. `count_tokens` goes to `bedrock-mantle`, the only Bedrock route that offers it.

Bodies are never logged. Each request logs its model, status and duration.

| Caller | How it reaches the gateway |
| --- | --- |
| Agents and chat (`crates/agent`) | `OVERRIDE_ANTHROPIC_API_URL=<gateway>` and `ANTHROPIC_API_KEY=<gateway key>` |
| Agent harness Claude gateway | Same two variables |
| AI editing worker | Runner rewrite `api.anthropic.com` → gateway, and `ANTHROPIC_API_KEY=<gateway key>` |

**Other model vendors have no Bedrock route.** OpenAI GPT models, Gemini, Cerebras and Fireworks either keep calling those vendors with your keys, or stay off. To keep everything in AWS:

- Leave those keys unset in the Rust services, and keep users on Claude models. Claude Opus is already Macro's default.
- Leave the AI editing worker's allowlist closed to those vendors. Its model chains then fail over to Claude.
- Expect two features to stop working: **image generation** (Gemini) and **dictation** (OpenAI Whisper).

## The One Upstream Patch

The Rust services build their Anthropic client with a hardcoded `api.anthropic.com`. The patch adds `OVERRIDE_ANTHROPIC_API_URL`, using the same `service_url!` mechanism upstream already uses for `OVERRIDE_GOOGLE_GENERATIVE_AI_API_URL`.

- **Files touched:** `crates/macro_service_urls`, `crates/agent/src/model/router.rs` and `services/agent_harness_service`.
- **Unset, nothing changes.** Turns paid with an agent's own Anthropic key still go to Anthropic.
- **It's a separate commit**, small enough to offer upstream as a PR. If they merge it, the fork has no divergence left outside `aws/`.

## 1. Build The Images

```sh
# From the repo root. Default platform is linux/arm64 (Graviton).
PUSH=1 ECR_REGISTRY=<account>.dkr.ecr.<region>.amazonaws.com aws/build.sh
```

This produces three images:

- **`macro-sync`:** `docker/sync-service.Dockerfile` as-is, plus the runner.
- **`macro-ai-editing`:** a full JS workspace install, bundled with `wrangler deploy --dry-run`, on the runner.
- **`macro-bedrock-gateway`:** the gateway.

## 2. Create The Secrets

Store one JSON secret per worker in Secrets Manager. Each key becomes `WORKER_SECRET_<KEY>` in the container.

**`macro-sync`:**

| Key | Value |
| --- | --- |
| `LOCAL_API_KEY` | Internal API key shared with other services. `INTERNAL_API_SECRET_KEY` in the config names this binding. |
| `DOCUMENT_PERMISSIONS_SECRET` | Key that signs document permission JWTs (same value DSS uses) |
| `DSS_INTERNAL_AUTH_KEY` | Document storage service internal key |
| `SPS_API_SECRET_KEY` | Search processing service key |
| `LEXICAL_SERVICE_AUTH_KEY` | Lexical service key |

**`macro-ai-editing`:**

| Key | Value |
| --- | --- |
| `ANTHROPIC_API_KEY` | A gateway key |
| `OPENAI_API_KEY`, `CEREBRAS_API_KEY` | Required to be non-empty: use `disabled` to keep those vendors off |
| `INTERNAL_API_KEY` | Internal key (lets the delete-document worker clear traces) |
| `TRACE_ADMIN_KEY` | Optional: opens the trace-read endpoint |

**Bedrock gateway keys:** a plain-string secret holding comma-separated keys. Use one per caller so each can be rotated on its own.

## 3. Deploy

```sh
cd aws/infra/bedrock-gateway && npm install && pulumi stack init prod
cp Pulumi.example.yaml Pulumi.prod.yaml && pulumi up     # note the gatewayUrl output

cd ../workers && npm install && pulumi stack init prod
cp Pulumi.example.yaml Pulumi.prod.yaml && pulumi up     # put gatewayUrl in aiEditing.egressRewrite
```

**Before the first deploy:** enable the Claude models in the Bedrock console (model access) for the region you choose. With `modelPrefix: us.`, requests use US cross-region inference profiles. `createVpcEndpoint: true` keeps gateway traffic on PrivateLink.

**Rolling out:** change an image tag or var in the stack config and run `pulumi up`. The gateway does a rolling ECS deploy with automatic rollback. The workers host notices its SSM config changed and restarts within a minute.

## 4. Point Macro At It

- **Web app:** build with `VITE_SYNC_SERVICE_HOST=sync.macro.example.com`.
- **Backend services:** set these from the stack outputs:
  - `OVERRIDE_SYNC_SERVICE_URL=<syncInternalUrl>`
  - `OVERRIDE_AI_EDITING_WORKER_URL=<aiEditingInternalUrl>`
  - `OVERRIDE_ANTHROPIC_API_URL=<gatewayUrl>`
  - `ANTHROPIC_API_KEY=<a gateway key>`
- **ALB idle timeout:** raise the timeout on the ALB that serves sync to about 3600s, so idle editors' WebSockets aren't cut every 60s.
- **Canvas rendering:** AI edits to canvas documents need a headless Chrome. Set `CANVAS_BROWSER_URL` to a Chrome DevTools endpoint you run. Without it, canvas AI edits fail; text documents and sheets are unaffected.

## Try It Locally

```sh
TAG=local aws/build.sh
docker compose --project-directory . -f <stack compose file> \
  -f aws/local/docker-compose.aws.yml -f aws/local/docker-compose.bedrock.yml \
  up -d sync_service ai_editing_worker bedrock_gateway
```

Sync reuses the stack's `sync_state` volume. The gateway uses your `~/.aws` credentials (`AWS_PROFILE`). Then check:

- Edit a document in two browsers.
- `docker kill` the sync container mid-edit and confirm nothing is lost.
- Run an AI edit on a document and an agent chat, and watch the gateway log show `us.anthropic.*` requests.

## Operations

- **Logs:**
  - Workers: CloudWatch `/macro-workers-<stack>`, one stream per service.
  - Gateway: `/macro-bedrock-gw-<stack>`.
- **Shell on the host:** `aws ssm start-session --target <instanceId>`, then `journalctl -u macro-worker@sync`.
- **Restart a worker:** `sudo systemctl restart macro-worker@sync` (or `@ai-editing`). Clients reconnect on their own.
- **Restore:** create a volume from an AWS Backup recovery point in the same AZ, stop the instance, swap the attachment, then start it.
- **Bedrock throttling:** shows up as 429s in the gateway log, and callers retry. Raise your Bedrock quotas if it persists.

## Pulling Upstream

```sh
git fetch upstream && git merge upstream/main   # aws/ never conflicts; the patch rarely does
aws/runner/test/run.sh                          # runner vs upstream's pinned wrangler/miniflare
(cd aws/bedrock-gateway && npm test)
aws/build.sh                                    # fails loudly if a worker build changed
```

Then run the local checks above and deploy by bumping image tags. In an upstream diff, watch for these files:

- `services/sync_service/wrangler.docker.toml`: new bindings or secrets.
- `services/ai_editing_service/wrangler.toml` and `src/env.ts`: new vars or secrets.
- `docker/sync-service.Dockerfile`.

## What This Doesn't Cover Yet

- **The rest of the stack:** Postgres, Redis, OpenSearch, Kafka, FusionAuth and the 40-odd Rust services. Each service's built-in URLs default to Macro's hosted endpoints (`gateway.macro.com`, `*.macroverse.workers.dev`), so every one needs `OVERRIDE_*_URL` values pointing at your deployment.
- **Canvas rendering:** a headless Chrome service for `CANVAS_BROWSER_URL`.
- **Workers that aren't needed:** `analytics_proxy_service` (PostHog/Datadog proxy), `mcp_chatgpt_service` (ChatGPT app), and Macro's internal bots, CLA signing and docs site.

## HIPAA Notes

This keeps document content and prompts inside your account:

- EBS volumes and backups are encrypted with your KMS key.
- Hosts have no public IPs and require IMDSv2.
- Secrets come from Secrets Manager and only touch tmpfs on the host.
- Workers can only reach the hosts you allow.
- Claude runs on Bedrock under an IAM role, optionally over PrivateLink.

TLS ends at the ALBs, and traffic inside the VPC is HTTP unless you set `certificateArn` on the gateway or front the workers with TLS. Treat this as infrastructure to review against your own controls, not a compliance attestation.
