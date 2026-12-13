# Collector Scheduling Contract

## Decisions

- Daily collector scheduling is owned by the production Cloudflare Worker Cron Trigger (`worker/src/collector-dispatch.ts`), which dispatches `.github/workflows/collect-quality.yml` via GitHub's `workflow_dispatch` REST API.
- `.github/workflows/collect-quality.yml` declares `workflow_dispatch` only and intentionally omits `on.schedule`.
- Only the `production` Worker environment receives `[env.production.triggers]`, GitHub dispatch target vars (`GITHUB_REPOSITORY`, `GITHUB_COLLECT_WORKFLOW_ID`, `GITHUB_COLLECT_REF`), and the `GITHUB_WORKFLOW_DISPATCH_TOKEN` Worker secret. `smoke` never registers Cron Triggers or dispatch credentials.
- Production configures a single Cloudflare Cron Trigger expression (`15 0,6 * * *`) rather than multiple triggers: `00:15 UTC` is the primary run and `06:15 UTC` is an idempotent same-day retry.
- Before calling GitHub, `scheduled()` validates its dispatch configuration (fail-fast) and checks D1: it skips dispatch when today's UTC `observed_date` is already published in `quality_30d_publications` or already has a `running` run in `quality_30d_runs` with an unexpired lease.
- Dispatch authentication uses a dedicated fine-grained GitHub PAT (`LANGPULSE_GITHUB_DISPATCH_TOKEN` in GitHub Secrets, synced to `GITHUB_WORKFLOW_DISPATCH_TOKEN` in production Worker secrets) scoped solely to this repository with `Actions: Read and write` permission, separate from the collector's search token (`LANGPULSE_GITHUB_API_TOKEN`).

## Why

- GitHub automatically disables workflows containing `on.schedule` in public repositories after 60 days of repository inactivity, which breaks unattended daily collection for a stable project unless fake commits are pushed or the repo is made private. Workflows with only `workflow_dispatch` are exempt from the 60-day inactivity rule.
- GitHub Actions' public `schedule` queue regularly suffers multi-hour delays around `00:00 UTC` and occasionally drops days completely; because LangPulse has no historical backfill, a dropped day leaves a permanent gap.
- Using one comma-list cron expression (`15 0,6 * * *`) consumes only one slot of the Cloudflare Workers free-tier Cron Trigger quota (5 per account) while still self-healing transient overnight failures with zero wasted runs on healthy days.
- Validating dispatch configuration before checking D1 ensures misconfigured secrets or variables fail visibly in Cloudflare Cron logs even on days that were already published manually.
- Isolating the dispatch PAT from `LANGPULSE_GITHUB_API_TOKEN` enforces least privilege: the Worker only needs permission to trigger Actions on this repository, while the collector only needs GitHub Search API access.
