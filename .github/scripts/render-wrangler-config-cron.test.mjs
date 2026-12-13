import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  renderWranglerConfig,
  resolveRenderOptions,
} from "./render-wrangler-config.mjs";

const TEMPLATE_FIXTURE = [
  'name = "langpulse-worker"',
  'main = "src/index.ts"',
  "",
  "[vars]",
  'INTERNAL_API_TOKEN = "test-internal-token"',
  'RUN_LEASE_DURATION_SECONDS = "300"',
  "",
].join("\n");

function makeSource(overrides = {}) {
  return {
    LANGPULSE_WRANGLER_TEMPLATE: "ignored-in-resolver-tests",
    LANGPULSE_WRANGLER_OUTPUT: "ignored-in-resolver-tests",
    LANGPULSE_WRANGLER_ENV: "production",
    LANGPULSE_D1_DATABASE_NAME: "langpulse",
    LANGPULSE_D1_DATABASE_ID: "00000000-0000-0000-0000-000000000000",
    ...overrides,
  };
}

describe("cron and workflow dispatch rendering", () => {
  let workdir;

  beforeEach(() => {
    workdir = mkdtempSync(path.join(tmpdir(), "langpulse-render-cron-"));
  });

  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true });
  });

  it("parses semicolon-delimited cron schedules without splitting internal commas", () => {
    const options = resolveRenderOptions(
      makeSource({
        LANGPULSE_CRON_SCHEDULES: " 15 0,6 * * * ; ; 30 12 * * 1,3,5 ",
        LANGPULSE_GITHUB_REPOSITORY: "doraemonkeys/LangPulse",
        LANGPULSE_GITHUB_COLLECT_WORKFLOW_ID: "collect-quality.yml",
        LANGPULSE_GITHUB_COLLECT_REF: "main",
      }),
    );

    assert.deepEqual(options.cronSchedules, ["15 0,6 * * *", "30 12 * * 1,3,5"]);
    assert.equal(options.githubRepository, "doraemonkeys/LangPulse");
    assert.equal(options.githubCollectWorkflowId, "collect-quality.yml");
    assert.equal(options.githubCollectRef, "main");
  });

  it("emits env-scoped triggers and dispatch vars when cron schedules are configured", () => {
    const templatePath = path.join(workdir, "wrangler.toml");
    writeFileSync(templatePath, TEMPLATE_FIXTURE);

    const rendered = renderWranglerConfig({
      templatePath,
      outputPath: path.join(workdir, "out.toml"),
      environmentName: "production",
      databaseName: "langpulse",
      databaseId: "00000000-0000-0000-0000-000000000000",
      runLeaseDurationSeconds: "300",
      databaseBinding: "DB",
      cronSchedules: ["15 0,6 * * *"],
      githubRepository: "doraemonkeys/LangPulse",
      githubCollectWorkflowId: "collect-quality.yml",
      githubCollectRef: "main",
    });

    assert.match(rendered, /\[env\.production\.triggers\]/);
    assert.match(rendered, /crons = \["15 0,6 \* \* \*"\]/);
    assert.match(rendered, /GITHUB_REPOSITORY = "doraemonkeys\/LangPulse"/);
    assert.match(rendered, /GITHUB_COLLECT_WORKFLOW_ID = "collect-quality\.yml"/);
    assert.match(rendered, /GITHUB_COLLECT_REF = "main"/);
    assert.equal(rendered.includes("GITHUB_WORKFLOW_DISPATCH_TOKEN"), false);
  });

  it("omits triggers and dispatch vars for environments without cron schedules", () => {
    const templatePath = path.join(workdir, "wrangler.toml");
    writeFileSync(templatePath, TEMPLATE_FIXTURE);

    const rendered = renderWranglerConfig({
      templatePath,
      outputPath: path.join(workdir, "out.toml"),
      environmentName: "smoke",
      databaseName: "langpulse-smoke",
      databaseId: "11111111-1111-1111-1111-111111111111",
      runLeaseDurationSeconds: "300",
      databaseBinding: "DB",
    });

    assert.equal(rendered.includes(".triggers]"), false);
    assert.equal(rendered.includes("GITHUB_REPOSITORY"), false);
    assert.equal(rendered.includes("GITHUB_COLLECT_WORKFLOW_ID"), false);
  });

  it("rejects cron schedules when dispatch target vars are missing", () => {
    const templatePath = path.join(workdir, "wrangler.toml");
    writeFileSync(templatePath, TEMPLATE_FIXTURE);

    assert.throws(
      () =>
        renderWranglerConfig({
          templatePath,
          outputPath: path.join(workdir, "out.toml"),
          environmentName: "production",
          databaseName: "langpulse",
          databaseId: "00000000-0000-0000-0000-000000000000",
          runLeaseDurationSeconds: "300",
          databaseBinding: "DB",
          cronSchedules: ["15 0,6 * * *"],
        }),
      /LANGPULSE_GITHUB_REPOSITORY and LANGPULSE_GITHUB_COLLECT_WORKFLOW_ID/,
    );
  });
});
