#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_RUN_LEASE_DURATION_SECONDS = "300";
const DEFAULT_DATABASE_BINDING = "DB";
const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

// Cloudflare bindings (vars, d1, ratelimits) are non-inheritable: anything
// declared at the top level is ignored when wrangler deploys with --env=NAME.
// The rate limiter therefore has to be re-emitted under each env scope or
// /api/health will throw at runtime against an undefined binding.
const HEALTH_RATE_LIMITER_NAME = "HEALTH_RATE_LIMITER";
const HEALTH_RATE_LIMITER_NAMESPACE_ID = "1001";
const HEALTH_RATE_LIMITER_LIMIT = 30;
const HEALTH_RATE_LIMITER_PERIOD_SECONDS = 60;

if (isCliEntryPoint(import.meta.url)) {
  writeRenderedWranglerConfig(resolveRenderOptions(process.env));
}

export function resolveRenderOptions(source) {
  return {
    templatePath: requiredEnv("LANGPULSE_WRANGLER_TEMPLATE", source),
    outputPath: requiredEnv("LANGPULSE_WRANGLER_OUTPUT", source),
    environmentName: requiredEnv("LANGPULSE_WRANGLER_ENV", source),
    databaseName: requiredEnv("LANGPULSE_D1_DATABASE_NAME", source),
    databaseId: requiredEnv("LANGPULSE_D1_DATABASE_ID", source),
    runLeaseDurationSeconds:
      source.LANGPULSE_RUN_LEASE_DURATION_SECONDS?.trim() ||
      DEFAULT_RUN_LEASE_DURATION_SECONDS,
    databaseBinding:
      source.LANGPULSE_D1_BINDING?.trim() || DEFAULT_DATABASE_BINDING,
    // Only migration-applying callers need this; other callers (deploy, d1
    // execute, smoke tests) omit it so wrangler skips migration resolution.
    migrationsDir: source.LANGPULSE_MIGRATIONS_DIR?.trim() || undefined,
    // Production deploys pass Cron Triggers and GitHub workflow dispatch target
    // vars; smoke and diagnostic renders omit them so only production triggers
    // daily collection.
    cronSchedules: parseCronSchedules(source.LANGPULSE_CRON_SCHEDULES),
    githubRepository: optionalEnv("LANGPULSE_GITHUB_REPOSITORY", source),
    githubCollectWorkflowId: optionalEnv(
      "LANGPULSE_GITHUB_COLLECT_WORKFLOW_ID",
      source,
    ),
    githubCollectRef: optionalEnv("LANGPULSE_GITHUB_COLLECT_REF", source),
  };
}

export function renderWranglerConfig(options) {
  validateEnvironmentName(options.environmentName);

  // The rendered config is CI-only: strip the dev-only top-level [vars] block
  // so wrangler doesn't warn "vars.INTERNAL_API_TOKEN exists at the top level,
  // but not on env.NAME.vars" (top-level vars aren't inherited to envs). The
  // deploy workflow pushes INTERNAL_API_TOKEN as a Worker secret, and
  // RUN_LEASE_DURATION_SECONDS is re-emitted per env below.
  const template = stripTopLevelVarsBlock(
    readFileSync(options.templatePath, "utf8"),
  ).trimEnd();

  // `migrations_dir` is a field of each [[d1_databases]] entry — wrangler
  // rejects it at the top level and ignores it outside the D1 binding. CI
  // passes an absolute path; the rendered config itself lives next to the
  // template inside worker/ so wrangler's other relative paths (main,
  // assets.directory) also resolve correctly.
  const d1DatabaseBlock = [
    `[[env.${options.environmentName}.d1_databases]]`,
    `binding = ${quoteTomlString(options.databaseBinding)}`,
    `database_name = ${quoteTomlString(options.databaseName)}`,
    `database_id = ${quoteTomlString(options.databaseId)}`,
  ];
  if (options.migrationsDir) {
    d1DatabaseBlock.push(
      `migrations_dir = ${quoteTomlString(options.migrationsDir)}`,
    );
  }

  const cronSchedules = options.cronSchedules ?? [];
  if (
    cronSchedules.length > 0 &&
    (!options.githubRepository || !options.githubCollectWorkflowId)
  ) {
    throw new Error(
      "LANGPULSE_GITHUB_REPOSITORY and LANGPULSE_GITHUB_COLLECT_WORKFLOW_ID are required when cron schedules are configured",
    );
  }

  const varsBlock = [
    `[env.${options.environmentName}.vars]`,
    `RUN_LEASE_DURATION_SECONDS = ${quoteTomlString(options.runLeaseDurationSeconds)}`,
  ];
  if (options.githubRepository) {
    varsBlock.push(
      `GITHUB_REPOSITORY = ${quoteTomlString(options.githubRepository)}`,
    );
  }
  if (options.githubCollectWorkflowId) {
    varsBlock.push(
      `GITHUB_COLLECT_WORKFLOW_ID = ${quoteTomlString(options.githubCollectWorkflowId)}`,
    );
  }
  if (options.githubCollectRef) {
    varsBlock.push(
      `GITHUB_COLLECT_REF = ${quoteTomlString(options.githubCollectRef)}`,
    );
  }

  const triggersBlock =
    cronSchedules.length > 0
      ? [
          "",
          `[env.${options.environmentName}.triggers]`,
          `crons = [${cronSchedules.map(quoteTomlString).join(", ")}]`,
        ]
      : [];

  // INTERNAL_API_TOKEN and GITHUB_WORKFLOW_DISPATCH_TOKEN are pushed as Worker
  // secrets by the deploy workflow (explicit `wrangler secret put` steps
  // against this rendered config) so secrets never appear as plaintext `[vars]`.
  return [
    template,
    "",
    `# CI appends deploy-time bindings so each environment resolves the worker`,
    `# lease duration and D1 database from the same configuration.`,
    ...varsBlock,
    "",
    ...d1DatabaseBlock,
    "",
    `[[env.${options.environmentName}.ratelimits]]`,
    `name = ${quoteTomlString(HEALTH_RATE_LIMITER_NAME)}`,
    `namespace_id = ${quoteTomlString(HEALTH_RATE_LIMITER_NAMESPACE_ID)}`,
    `simple = { limit = ${HEALTH_RATE_LIMITER_LIMIT}, period = ${HEALTH_RATE_LIMITER_PERIOD_SECONDS} }`,
    ...triggersBlock,
    "",
  ].join("\n");
}

export function writeRenderedWranglerConfig(options) {
  const renderedConfig = renderWranglerConfig(options);
  mkdirSync(path.dirname(options.outputPath), { recursive: true });
  writeFileSync(options.outputPath, renderedConfig, "utf8");
  return options.outputPath;
}

function optionalEnv(name, source) {
  const value = source[name]?.trim();
  return value ? value : undefined;
}

function parseCronSchedules(raw) {
  if (!raw?.trim()) {
    return [];
  }
  // Semicolon-delimited because standard 5-field cron expressions use commas
  // within a single field (for example "15 0,6 * * *").
  return raw
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function requiredEnv(name, source) {
  const value = source[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function validateEnvironmentName(environmentName) {
  if (!ENVIRONMENT_NAME_PATTERN.test(environmentName)) {
    throw new Error(
      `LANGPULSE_WRANGLER_ENV must contain only letters, digits, "_" or "-": ${environmentName}`,
    );
  }
}

function isCliEntryPoint(moduleUrl) {
  if (!process.argv[1]) {
    return false;
  }

  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(moduleUrl));
}

function quoteTomlString(value) {
  return JSON.stringify(value);
}

function stripTopLevelVarsBlock(body) {
  const lines = body.split("\n");
  const out = [];
  let insideVars = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!insideVars && trimmed === "[vars]") {
      insideVars = true;
      continue;
    }
    if (insideVars && trimmed.startsWith("[")) {
      insideVars = false;
    }
    if (!insideVars) {
      out.push(line);
    }
  }
  return out.join("\n");
}
