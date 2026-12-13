import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkflowDispatchUrl,
  DEFAULT_COLLECT_WORKFLOW_REF,
  dispatchCollectorIfNeeded,
  GITHUB_API_ACCEPT_HEADER,
  GITHUB_API_VERSION,
  GITHUB_DISPATCH_USER_AGENT,
  resolveCollectorDispatchConfig,
} from "../src/collector-dispatch";
import { metricsRegistry } from "../src/config-registry";
import { createWorker } from "../src/index";
import type { HttpFetch, RequestContext, WorkerEnv } from "../src/types";
import {
  insertPublication,
  insertRun,
  resetDatabase,
  testEnv,
  TEST_NOW,
  TEST_OBSERVED_DATE,
} from "./helpers";

function createDispatchEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    ...testEnv,
    GITHUB_WORKFLOW_DISPATCH_TOKEN: "ghp-test-dispatch-token",
    GITHUB_REPOSITORY: "doraemonkeys/LangPulse",
    GITHUB_COLLECT_WORKFLOW_ID: "collect-quality.yml",
    GITHUB_COLLECT_REF: "main",
    ...overrides,
  };
}

function createDispatchContext(options: {
  env?: WorkerEnv;
  now?: string;
  fetch?: HttpFetch;
} = {}): RequestContext {
  return {
    env: options.env ?? createDispatchEnv(),
    runtime: {
      registry: metricsRegistry,
      now: () => new Date(options.now ?? TEST_NOW),
      randomUUID: () => "dispatch-test-run",
      runLeaseDurationSeconds: 300,
      fetch:
        options.fetch ??
        (async () => new Response(null, { status: 204 })),
    },
  };
}

describe("resolveCollectorDispatchConfig", () => {
  it("resolves valid env values and defaults ref to main", () => {
    const env = createDispatchEnv();
    delete env.GITHUB_COLLECT_REF;

    const config = resolveCollectorDispatchConfig(env);
    expect(config).toEqual({
      token: "ghp-test-dispatch-token",
      owner: "doraemonkeys",
      repo: "LangPulse",
      workflowId: "collect-quality.yml",
      ref: DEFAULT_COLLECT_WORKFLOW_REF,
    });
  });

  it("trims whitespace and respects custom ref", () => {
    const config = resolveCollectorDispatchConfig(
      createDispatchEnv({
        GITHUB_WORKFLOW_DISPATCH_TOKEN: "  token-123  ",
        GITHUB_REPOSITORY: "  org-1/repo.name  ",
        GITHUB_COLLECT_WORKFLOW_ID: "  262703205  ",
        GITHUB_COLLECT_REF: "  release  ",
      }),
    );

    expect(config).toEqual({
      token: "token-123",
      owner: "org-1",
      repo: "repo.name",
      workflowId: "262703205",
      ref: "release",
    });
  });

  it("rejects missing or invalid dispatch configuration", () => {
    expect(() =>
      resolveCollectorDispatchConfig(createDispatchEnv({ GITHUB_WORKFLOW_DISPATCH_TOKEN: "   " })),
    ).toThrow(/GITHUB_WORKFLOW_DISPATCH_TOKEN/);

    for (const invalidRepo of ["", "only-owner", "a/b/c", "../repo", "owner/.", "owner/.."]) {
      expect(() =>
        resolveCollectorDispatchConfig(createDispatchEnv({ GITHUB_REPOSITORY: invalidRepo })),
      ).toThrow(/GITHUB_REPOSITORY/);
    }

    for (const invalidWorkflow of ["", "dir/collect.yml", ".", "..", "collect quality.yml"]) {
      expect(() =>
        resolveCollectorDispatchConfig(
          createDispatchEnv({ GITHUB_COLLECT_WORKFLOW_ID: invalidWorkflow }),
        ),
      ).toThrow(/GITHUB_COLLECT_WORKFLOW_ID/);
    }
  });
});

describe("buildWorkflowDispatchUrl", () => {
  it("constructs the GitHub workflow dispatch endpoint URL", () => {
    const url = buildWorkflowDispatchUrl({
      token: "unused",
      owner: "doraemonkeys",
      repo: "LangPulse",
      workflowId: "collect-quality.yml",
      ref: "main",
    });

    expect(url).toBe(
      "https://api.github.com/repos/doraemonkeys/LangPulse/actions/workflows/collect-quality.yml/dispatches",
    );
  });
});

describe("dispatchCollectorIfNeeded", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("dispatches the workflow when today's UTC snapshot is not yet published", async () => {
    await insertRun({
      run_id: "prior-day-run",
      observed_date: "2026-04-06",
      status: "complete",
      finished_at: "2026-04-06T00:25:00.000Z",
    });
    await insertPublication("2026-04-06", "prior-day-run", "2026-04-06T00:25:00.000Z");

    const fetchMock = vi.fn<HttpFetch>(async () => new Response(null, { status: 204 }));
    const result = await dispatchCollectorIfNeeded(createDispatchContext({ fetch: fetchMock }));

    expect(result).toEqual({
      action: "dispatched",
      observedDate: TEST_OBSERVED_DATE,
      workflowId: "collect-quality.yml",
      ref: "main",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      "https://api.github.com/repos/doraemonkeys/LangPulse/actions/workflows/collect-quality.yml/dispatches",
    );
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      Accept: GITHUB_API_ACCEPT_HEADER,
      Authorization: "Bearer ghp-test-dispatch-token",
      "Content-Type": "application/json",
      "User-Agent": GITHUB_DISPATCH_USER_AGENT,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
    });
    expect(init?.body).toBe(JSON.stringify({ ref: "main" }));
  });

  it("skips dispatch when today's UTC snapshot is already published", async () => {
    await insertRun({
      run_id: "today-complete-run",
      observed_date: TEST_OBSERVED_DATE,
      status: "complete",
      finished_at: "2026-04-07T00:25:00.000Z",
    });
    await insertPublication(TEST_OBSERVED_DATE, "today-complete-run", "2026-04-07T00:25:00.000Z");

    const fetchMock = vi.fn<HttpFetch>(async () => new Response(null, { status: 204 }));
    const result = await dispatchCollectorIfNeeded(createDispatchContext({ fetch: fetchMock }));

    expect(result).toEqual({
      action: "skipped_published",
      observedDate: TEST_OBSERVED_DATE,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips dispatch when today already has an active running run with a valid lease", async () => {
    await insertRun({
      run_id: "active-run",
      observed_date: TEST_OBSERVED_DATE,
      status: "running",
      lease_expires_at: "2026-04-07T12:05:00.000Z",
    });

    const fetchMock = vi.fn<HttpFetch>(async () => new Response(null, { status: 204 }));
    const result = await dispatchCollectorIfNeeded(createDispatchContext({ fetch: fetchMock }));

    expect(result).toEqual({
      action: "skipped_running",
      observedDate: TEST_OBSERVED_DATE,
      runId: "active-run",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("dispatches a retry when prior attempts failed or their lease already expired", async () => {
    await insertRun({
      run_id: "failed-run",
      observed_date: TEST_OBSERVED_DATE,
      attempt_no: 1,
      status: "failed",
      finished_at: "2026-04-07T00:30:00.000Z",
    });
    await insertRun({
      run_id: "stale-running-run",
      observed_date: TEST_OBSERVED_DATE,
      attempt_no: 2,
      status: "running",
      lease_expires_at: "2026-04-07T11:59:59.000Z",
    });

    const fetchMock = vi.fn<HttpFetch>(async () => new Response(null, { status: 204 }));
    const result = await dispatchCollectorIfNeeded(createDispatchContext({ fetch: fetchMock }));

    expect(result.action).toBe("dispatched");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails fast on missing configuration even when today is already published", async () => {
    await insertRun({
      run_id: "published-run",
      observed_date: TEST_OBSERVED_DATE,
      status: "complete",
    });
    await insertPublication(TEST_OBSERVED_DATE, "published-run", TEST_NOW);

    const env = createDispatchEnv();
    delete env.GITHUB_WORKFLOW_DISPATCH_TOKEN;

    await expect(dispatchCollectorIfNeeded(createDispatchContext({ env }))).rejects.toThrow(
      /GITHUB_WORKFLOW_DISPATCH_TOKEN/,
    );
  });

  it("throws descriptive errors when GitHub returns non-2xx responses", async () => {
    await expect(
      dispatchCollectorIfNeeded(
        createDispatchContext({
          fetch: async () => new Response("Bad credentials", { status: 401 }),
        }),
      ),
    ).rejects.toThrow("GitHub workflow_dispatch failed with HTTP 401: Bad credentials");

    await expect(
      dispatchCollectorIfNeeded(
        createDispatchContext({
          fetch: async () => new Response("", { status: 503 }),
        }),
      ),
    ).rejects.toThrow("GitHub workflow_dispatch failed with HTTP 503");

    const hugeBody = "x".repeat(700);
    await expect(
      dispatchCollectorIfNeeded(
        createDispatchContext({
          fetch: async () => new Response(hugeBody, { status: 500 }),
        }),
      ),
    ).rejects.toThrow(new RegExp(`HTTP 500: ${"x".repeat(512)}\\.\\.\\.$`));

    const brokenResponse = {
      ok: false,
      status: 502,
      text: async () => {
        throw new Error("stream read failure");
      },
    } as unknown as Response;
    await expect(
      dispatchCollectorIfNeeded(
        createDispatchContext({
          fetch: async () => brokenResponse,
        }),
      ),
    ).rejects.toThrow("GitHub workflow_dispatch failed with HTTP 502");
  });

  it("wires scheduled() through createWorker() and invokes dispatchCollectorIfNeeded", async () => {
    const fetchMock = vi.fn<HttpFetch>(async () => new Response(null, { status: 204 }));
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const app = createWorker({
        now: () => new Date(TEST_NOW),
        fetch: fetchMock,
      });
      const controller = createScheduledController({
        cron: "15 0,6 * * *",
        scheduledTime: new Date(TEST_NOW).getTime(),
      });
      const executionContext = createExecutionContext();

      await app.scheduled!(controller, createDispatchEnv(), executionContext);
      await waitOnExecutionContext(executionContext);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(infoSpy).toHaveBeenCalledWith("collector_cron", {
        action: "dispatched",
        observedDate: TEST_OBSERVED_DATE,
        workflowId: "collect-quality.yml",
        ref: "main",
      });
    } finally {
      infoSpy.mockRestore();
    }
  });
});
