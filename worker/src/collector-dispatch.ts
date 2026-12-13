import { readPublicationExists } from "./public-quality";
import { getCurrentUtcDate } from "./time";
import { RUN_STATUSES, type RequestContext, type WorkerEnv } from "./types";

export const GITHUB_API_BASE_URL = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const GITHUB_API_ACCEPT_HEADER = "application/vnd.github+json";
export const GITHUB_DISPATCH_USER_AGENT = "langpulse-worker";
export const DEFAULT_COLLECT_WORKFLOW_REF = "main";

const MAX_ERROR_BODY_CHARS = 512;
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

export interface CollectorDispatchConfig {
  token: string;
  owner: string;
  repo: string;
  workflowId: string;
  ref: string;
}

export type CollectorDispatchResult =
  | { action: "skipped_published"; observedDate: string }
  | { action: "skipped_running"; observedDate: string; runId: string }
  | { action: "dispatched"; observedDate: string; workflowId: string; ref: string };

function isDotSegment(value: string): boolean {
  return value === "." || value === "..";
}

export function resolveCollectorDispatchConfig(env: WorkerEnv): CollectorDispatchConfig {
  const token = env.GITHUB_WORKFLOW_DISPATCH_TOKEN?.trim() ?? "";
  if (token === "") {
    throw new Error("GITHUB_WORKFLOW_DISPATCH_TOKEN is required for scheduled collector dispatch.");
  }

  const repository = env.GITHUB_REPOSITORY?.trim() ?? "";
  if (!GITHUB_REPOSITORY_PATTERN.test(repository)) {
    throw new Error("GITHUB_REPOSITORY must be in owner/repo format.");
  }

  const [owner, repo] = repository.split("/");
  if (owner === undefined || repo === undefined || isDotSegment(owner) || isDotSegment(repo)) {
    throw new Error("GITHUB_REPOSITORY must be in owner/repo format.");
  }

  const workflowId = env.GITHUB_COLLECT_WORKFLOW_ID?.trim() ?? "";
  if (!WORKFLOW_ID_PATTERN.test(workflowId) || isDotSegment(workflowId)) {
    throw new Error(
      "GITHUB_COLLECT_WORKFLOW_ID must be a workflow file name or numeric workflow ID.",
    );
  }

  const ref = env.GITHUB_COLLECT_REF?.trim() || DEFAULT_COLLECT_WORKFLOW_REF;

  return { token, owner, repo, workflowId, ref };
}

export function buildWorkflowDispatchUrl(config: CollectorDispatchConfig): string {
  return (
    `${GITHUB_API_BASE_URL}/repos/` +
    `${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}` +
    `/actions/workflows/${encodeURIComponent(config.workflowId)}/dispatches`
  );
}

async function readActiveRunningRunId(
  context: RequestContext,
  observedDate: string,
  nowIso: string,
): Promise<string | null> {
  // Only an unexpired lease counts as an active run; if a prior attempt died
  // without finalizing, a retry cron should dispatch a fresh collector run.
  const row = await context.env.DB
    .prepare(
      `SELECT run_id
      FROM quality_30d_runs
      WHERE observed_date = ?1
        AND status = ?2
        AND lease_expires_at > ?3
      LIMIT 1`,
    )
    .bind(observedDate, RUN_STATUSES.running, nowIso)
    .first<{ run_id: string }>();

  return row?.run_id ?? null;
}

async function readTruncatedErrorBody(response: Response): Promise<string> {
  try {
    const raw = (await response.text()).trim();
    if (raw.length > MAX_ERROR_BODY_CHARS) {
      return `${raw.slice(0, MAX_ERROR_BODY_CHARS)}...`;
    }
    return raw;
  } catch {
    return "";
  }
}

export async function dispatchCollectorIfNeeded(
  context: RequestContext,
): Promise<CollectorDispatchResult> {
  // Validate dispatch wiring before checking D1 so missing secrets or target
  // variables fail visibly even on days whose snapshot is already published.
  const config = resolveCollectorDispatchConfig(context.env);
  const now = context.runtime.now();
  const observedDate = getCurrentUtcDate(now);

  if (await readPublicationExists(context, observedDate)) {
    return { action: "skipped_published", observedDate };
  }

  const activeRunId = await readActiveRunningRunId(context, observedDate, now.toISOString());
  if (activeRunId !== null) {
    return { action: "skipped_running", observedDate, runId: activeRunId };
  }

  const response = await context.runtime.fetch(buildWorkflowDispatchUrl(config), {
    method: "POST",
    headers: {
      Accept: GITHUB_API_ACCEPT_HEADER,
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
      "User-Agent": GITHUB_DISPATCH_USER_AGENT,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
    },
    body: JSON.stringify({ ref: config.ref }),
  });

  if (!response.ok) {
    const detail = await readTruncatedErrorBody(response);
    const suffix = detail === "" ? "" : `: ${detail}`;
    throw new Error(`GitHub workflow_dispatch failed with HTTP ${response.status}${suffix}`);
  }

  return {
    action: "dispatched",
    observedDate,
    workflowId: config.workflowId,
    ref: config.ref,
  };
}
