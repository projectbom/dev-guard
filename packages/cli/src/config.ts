import { defaultConfig, type AIConfig, type AIProviderName, type DevGuardConfig } from "@dev-guard/core";
import { CODE_INDEX_LIMITS } from "./code-index-policy.js";
import { fromRoot, readJsonFile, readTextFile, writeTextFile } from "./fs.js";
import { normalizeLocale } from "./locale.js";
import { compileWatchExclude } from "./watch-scope.js";
import { RISK_ACTIONS, type PolicyConfig, type RiskAction } from "./policy.js";

interface PackageJsonConfig {
  devGuard?: DevGuardConfig;
}

// Watch-specific configuration — stored in the `watch` section of config.json.
// All fields are optional; unset fields use hardcoded defaults.
export interface WatchConfig {
  dashboard?: boolean;         // default: true  — open the browser dashboard
  // default: true — allows inactivity-based auto-finalize. Only actually
  // USED as the completion signal while no Claude/Codex Stop hook is
  // runtime-verified for the project (see watch.ts's completionOwner) —
  // once one is, the hook owns completion and this setting has no effect
  // until a restart of `watch`. Explicit `false` (or --manual/
  // --no-auto-complete) always disables the fallback outright, hook or
  // not. Existing projects that already had this at its default `true`
  // get the safer hook-priority behavior automatically — nothing to
  // migrate, since no stored value needs to change for that.
  autoComplete?: boolean;
  autoCompleteDelay?: number;  // default: 8     — grace period in seconds before auto-finalize
  stableAfter?: number;        // default: 20    — seconds of inactivity before "settled"
  poll?: boolean;              // default: false — use polling instead of fs events
  depth?: number;              // default: 8     — chokidar recursive depth
  compact?: boolean;           // default: false — suppress per-event console output
  includeLockfiles?: boolean;  // default: false — include lockfile changes in tracking
  // default: [] — project-relative directories the file watcher never enters
  // (large non-source data inside the project: caches, copies). Edits there
  // are not seen by the watch; see watch-scope.ts for what that means.
  exclude?: string[];
  // default: true — the Git Observer: main + linked worktrees, commits,
  // branch switches, HEAD rewrites, uncommitted changes of separate
  // worktrees. Observations only. `false` turns it off for every watch.
  gitObserver?: boolean;
}

// Defaults for all watch config fields
export const defaultWatchConfig: Required<WatchConfig> = {
  dashboard: true,
  autoComplete: true,
  autoCompleteDelay: 8,
  stableAfter: 20,
  poll: false,
  depth: 8,
  compact: false,
  includeLockfiles: false,
  exclude: [],
  gitObserver: true
};

// Internal: config.json may have both DevGuardConfig fields and a `watch` section.
type ConfigFileShape = DevGuardConfig & {
  watch?: WatchConfig;
  locale?: string;
  policy?: PolicyConfig;
  remote?: RemoteConfig;
  /** Code index budget (0.15): default 2000 files, clamped to 200–20000 (code-index-policy.ts). */
  codeIndex?: { maxFiles?: number };
  /** Record-time masking (0.15): `maskUuids` also masks UUIDs (privacy.ts). */
  privacy?: { maskUuids?: boolean };
};

/** `.devguard/config.json` → `remote` (remote-mcp.ts). Off unless set. */
export interface RemoteConfig {
  /** Loopback by default; anything else needs --allow-non-loopback at start. */
  host?: string;
  port?: number;
  /** Extra Origin values a browser-based client may send (DNS-rebinding protection). */
  allowedOrigins?: string[];
}
export type OpenAIKeySource = "config" | "DEV_GUARD_OPENAI_API_KEY" | "OPENAI_API_KEY" | "none";

export interface ResolvedConfig {
  config: DevGuardConfig;
  watchConfig: WatchConfig;
  source: string;
  warnings: string[];
  env: EnvResolution;
}

export interface EnvResolution {
  apiKey: {
    checked: Array<{ name: "DEV_GUARD_OPENAI_API_KEY" | "OPENAI_API_KEY"; found: boolean }>;
    selectedKey?: OpenAIKeySource;
    found: boolean;
  };
}

const configCandidates = [".devguard/config.json", ".devguardrc", "devguard.config.json"];

export async function loadConfig(root: string, cliAI: Partial<AIConfig> = {}): Promise<ResolvedConfig> {
  const warnings: string[] = [];
  const local = await loadLocalConfig(root, warnings);
  const envResolution = resolveOpenAIEnv();
  const env = envConfig(envResolution);
  const keyResolution = resolveConfiguredOpenAIKey(local.config, envResolution);
  const merged = mergeDevGuardConfig(defaultConfig, env, local.config, { ai: cliAI });
  if (keyResolution.found) {
    merged.ai = {
      ...(merged.ai ?? {}),
      provider: "openai",
      model: merged.ai?.model ?? defaultConfig.ai.model
    };
    if (keyResolution.source === "config" && keyResolution.apiKey) {
      merged.ai.apiKey = keyResolution.apiKey;
    }
  }

  return {
    config: merged,
    watchConfig: local.watchConfig,
    source: sourceLabel(local.source, env),
    warnings,
    env: {
      apiKey: {
        checked: envResolution.apiKey.checked,
        selectedKey: keyResolution.source === "none" ? undefined : keyResolution.source,
        found: keyResolution.found
      }
    }
  };
}

export async function loadWatchConfig(root: string): Promise<WatchConfig> {
  const { watchConfig } = await loadConfig(root);
  return watchConfig;
}

export async function writeConfigValue(root: string, key: string, value: string): Promise<ConfigFileShape> {
  const configPath = fromRoot(root, ".devguard/config.json");
  const current = await readJsonFile<ConfigFileShape>(configPath, defaultConfig);
  const next = applyConfigValue(current, key, value);
  await writeTextFile(configPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export async function writeOpenAIApiKey(root: string, apiKey: string | undefined): Promise<ConfigFileShape> {
  const configPath = fromRoot(root, ".devguard/config.json");
  const current = await readJsonFile<ConfigFileShape>(configPath, defaultConfig);
  const ai = { ...(current.ai ?? {}) };
  if (apiKey?.trim()) {
    ai.apiKey = apiKey.trim();
    ai.provider = "openai";
    ai.model = ai.model ?? defaultConfig.ai.model;
  } else {
    delete ai.apiKey;
  }
  const next: ConfigFileShape = { ...current, ai };
  await writeTextFile(configPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function printConfigSummary(label: string, resolved: ResolvedConfig): void {
  const ai = resolved.config.ai ?? {};
  const watch = resolved.watchConfig;
  console.log(label);
  console.log("AI:");
  console.log(`- provider: ${ai.provider ?? defaultConfig.ai.provider}`);
  console.log(`- model: ${ai.model ?? defaultConfig.ai.model}`);
  console.log(`- temperature: ${ai.temperature ?? defaultConfig.ai.temperature}`);
  console.log(`- maxTokens: ${ai.maxTokens ?? defaultConfig.ai.maxTokens}`);
  if (ai.reasoningEffort) {
    console.log(`- reasoning effort: ${ai.reasoningEffort}`);
  }
  if (ai.baseURL) {
    console.log(`- baseURL: ${ai.baseURL}`);
  }
  console.log(`- OpenAI API key: ${resolved.env.apiKey.found ? "configured" : "not configured"}`);
  console.log("Watch:");
  console.log(`- dashboard: ${watch.dashboard ?? defaultWatchConfig.dashboard}`);
  console.log(`- autoComplete: ${watch.autoComplete ?? defaultWatchConfig.autoComplete}`);
  console.log(`- autoCompleteDelay: ${watch.autoCompleteDelay ?? defaultWatchConfig.autoCompleteDelay}s`);
  console.log(`- stableAfter: ${watch.stableAfter ?? defaultWatchConfig.stableAfter}s`);
  console.log(`- poll: ${watch.poll ?? defaultWatchConfig.poll}`);
  console.log(`- depth: ${watch.depth ?? defaultWatchConfig.depth}`);
  console.log(`- compact: ${watch.compact ?? defaultWatchConfig.compact}`);
  console.log(`- includeLockfiles: ${watch.includeLockfiles ?? defaultWatchConfig.includeLockfiles}`);
  console.log(`- gitObserver: ${watch.gitObserver ?? defaultWatchConfig.gitObserver}`);
  const exclude = compileWatchExclude(watch.exclude);
  console.log(`- exclude: ${exclude.paths.length > 0 ? exclude.paths.join(", ") : "none"}${exclude.paths.length > 0 ? " (the file watcher does not see edits there)" : ""}`);
  for (const rejected of exclude.rejected) console.log(`- warning: watch.exclude entry "${rejected.entry}" ignored: ${rejected.reason}`);
  console.log(`- locale: ${(resolved.config as ConfigFileShape).locale ?? "auto"}`);
  console.log("Source:");
  console.log(`- config source: ${resolved.source}`);
  console.log(`- env DEV_GUARD_OPENAI_API_KEY: ${resolved.env.apiKey.checked[0]?.found ? "found" : "missing"}`);
  console.log(`- env OPENAI_API_KEY: ${resolved.env.apiKey.checked[1]?.found ? "found" : "missing"}`);
  console.log(`- selected API key source: ${resolved.env.apiKey.selectedKey ?? "none"}`);
  for (const warning of resolved.warnings) {
    console.log(`- warning: ${warning}`);
  }
}

async function loadLocalConfig(root: string, warnings: string[]): Promise<{ config: DevGuardConfig; watchConfig: WatchConfig; source: string }> {
  for (const path of configCandidates) {
    const text = await readTextFile(fromRoot(root, path));
    if (!text.trim()) {
      continue;
    }
    try {
      const parsed = JSON.parse(text) as ConfigFileShape;
      const { watch, ...devGuardConfig } = parsed;
      return { config: devGuardConfig as DevGuardConfig, watchConfig: watch ?? {}, source: path };
    } catch (error) {
      warnings.push(`${path} is invalid JSON; ignored (${errorMessage(error)})`);
      continue;
    }
  }

  const packageJson = await readJsonFile<PackageJsonConfig>(fromRoot(root, "package.json"), {});
  if (packageJson.devGuard) {
    return { config: packageJson.devGuard, watchConfig: {}, source: "package.json#devGuard" };
  }

  return { config: {}, watchConfig: {}, source: "defaults/env" };
}

function envConfig(envResolution: EnvResolution): DevGuardConfig {
  const ai: AIConfig = {};
  if (process.env.DEV_GUARD_PROVIDER === "openai" || process.env.DEV_GUARD_PROVIDER === "none") {
    ai.provider = process.env.DEV_GUARD_PROVIDER;
  }
  if (envResolution.apiKey.found) {
    ai.provider = "openai";
  }
  if (process.env.DEV_GUARD_MODEL) {
    ai.model = process.env.DEV_GUARD_MODEL.trim();
  }
  if (process.env.DEV_GUARD_TEMPERATURE) {
    ai.temperature = Number(process.env.DEV_GUARD_TEMPERATURE);
  }
  if (process.env.DEV_GUARD_MAX_TOKENS) {
    ai.maxTokens = Number(process.env.DEV_GUARD_MAX_TOKENS);
  }
  if (process.env.DEV_GUARD_REASONING_EFFORT) {
    ai.reasoningEffort = process.env.DEV_GUARD_REASONING_EFFORT;
  }
  if (process.env.DEV_GUARD_BASE_URL) {
    ai.baseURL = process.env.DEV_GUARD_BASE_URL;
  }
  return Object.keys(ai).length > 0 ? { ai } : {};
}

export function resolveOpenAIEnv(env: NodeJS.ProcessEnv = process.env): EnvResolution {
  const checked = [
    { name: "DEV_GUARD_OPENAI_API_KEY" as const, found: hasNonEmptyEnv(env.DEV_GUARD_OPENAI_API_KEY) },
    { name: "OPENAI_API_KEY" as const, found: hasNonEmptyEnv(env.OPENAI_API_KEY) }
  ];
  const selected = checked.find((entry) => entry.found);
  return {
    apiKey: {
      checked,
      selectedKey: selected?.name,
      found: Boolean(selected)
    }
  };
}

export async function resolveOpenAIApiKey(root: string, env: NodeJS.ProcessEnv = process.env): Promise<{
  apiKey?: string;
  source: OpenAIKeySource;
  configured: boolean;
}> {
  const local = await readJsonFile<ConfigFileShape>(fromRoot(root, ".devguard/config.json"), {});
  const configKey = local.ai?.apiKey?.trim();
  if (configKey) {
    return { apiKey: configKey, source: "config", configured: true };
  }
  const devGuardKey = env.DEV_GUARD_OPENAI_API_KEY?.trim();
  if (devGuardKey) {
    return { apiKey: devGuardKey, source: "DEV_GUARD_OPENAI_API_KEY", configured: true };
  }
  const openAIKey = env.OPENAI_API_KEY?.trim();
  if (openAIKey) {
    return { apiKey: openAIKey, source: "OPENAI_API_KEY", configured: true };
  }
  return { source: "none", configured: false };
}

/** Shared wording for AI-only commands run without the optional OpenAI setup. */
export const AI_OPTIONAL_NOTICE = "OpenAI API is optional — DevGuard's core workflow does not need it. This command requires AI assistance.";

export interface AIAssistOptIn {
  /** True only when the user explicitly enabled OpenAI for DevGuard. */
  enabled: boolean;
  /** How it was enabled; "none" when it was not. */
  via: "config-provider" | "DEV_GUARD_OPENAI_API_KEY" | "none";
  apiKey?: string;
}

/**
 * API-keyless contract: DevGuard's default workflow (setup, watch, MCP,
 * done, reports) never calls OpenAI. Optional AI assistance inside that
 * workflow (the Quality Report summary on `done`) runs only after an
 * explicit opt-in — `ai.provider: "openai"` in .devguard/config.json (set by
 * `dev-guard configure ai --provider openai` or `dev-guard config set
 * openaiApiKey <key>`) or the DevGuard-specific DEV_GUARD_OPENAI_API_KEY.
 * A shell-wide OPENAI_API_KEY alone is not an opt-in: it is commonly set
 * for unrelated tools, and must not make DevGuard send diffs to OpenAI.
 */
export async function resolveAIAssistOptIn(root: string, env: NodeJS.ProcessEnv = process.env): Promise<AIAssistOptIn> {
  const local = await readJsonFile<ConfigFileShape>(fromRoot(root, ".devguard/config.json"), {});
  const key = await resolveOpenAIApiKey(root, env);
  if (local.ai?.provider === "openai") return { enabled: true, via: "config-provider", apiKey: key.apiKey };
  if (env.DEV_GUARD_OPENAI_API_KEY?.trim()) return { enabled: true, via: "DEV_GUARD_OPENAI_API_KEY", apiKey: key.apiKey };
  return { enabled: false, via: "none" };
}

export async function readOpenAIApiKeyForRoot(root: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  return (await resolveOpenAIApiKey(root, env)).apiKey;
}

function resolveConfiguredOpenAIKey(config: DevGuardConfig, envResolution: EnvResolution): {
  apiKey?: string;
  source: OpenAIKeySource;
  found: boolean;
} {
  const configKey = config.ai?.apiKey?.trim();
  if (configKey) {
    return { apiKey: configKey, source: "config", found: true };
  }
  if (envResolution.apiKey.selectedKey) {
    return { source: envResolution.apiKey.selectedKey, found: true };
  }
  return { source: "none", found: false };
}

function hasNonEmptyEnv(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

function sourceLabel(localSource: string, env: DevGuardConfig): string {
  if (Object.keys(env.ai ?? {}).length === 0) {
    return localSource;
  }
  return localSource.includes("env") ? localSource : `${localSource}+env`;
}

function mergeDevGuardConfig(...configs: DevGuardConfig[]): DevGuardConfig {
  return configs.reduce<DevGuardConfig>((merged, config) => ({
    ...merged,
    ...config,
    ai: {
      ...(merged.ai ?? {}),
      ...(config.ai ?? {})
    }
  }), {});
}

function applyConfigValue(config: ConfigFileShape, key: string, value: string): ConfigFileShape {
  // Handle watch.* keys
  if (key.startsWith("watch.")) {
    const watchKey = key.slice("watch.".length);
    return applyWatchConfigValue(config, watchKey, value);
  }
  if (key.startsWith("policy.")) return applyPolicyConfigValue(config, key.slice("policy.".length), value);
  if (key.startsWith("remote.")) return applyRemoteConfigValue(config, key.slice("remote.".length), value);

  if (key === "codeIndex.maxFiles") {
    if (value === "default" || value === "unset") {
      const { codeIndex: _drop, ...rest } = config;
      return rest;
    }
    const maxFiles = Number(value);
    if (!Number.isInteger(maxFiles) || maxFiles < CODE_INDEX_LIMITS.minMaxFiles || maxFiles > CODE_INDEX_LIMITS.maxMaxFiles) {
      throw new Error(`codeIndex.maxFiles must be an integer from ${CODE_INDEX_LIMITS.minMaxFiles} to ${CODE_INDEX_LIMITS.maxMaxFiles} (or "default").`);
    }
    return { ...config, codeIndex: { ...(config.codeIndex ?? {}), maxFiles } };
  }
  if (key === "privacy.maskUuids") {
    if (value !== "true" && value !== "false") throw new Error("privacy.maskUuids must be true or false.");
    return { ...config, privacy: { ...(config.privacy ?? {}), maskUuids: value === "true" } };
  }

  if (key === "locale") {
    const locale = normalizeLocale(value);
    if (!locale) {
      throw new Error("locale 값은 en-US 또는 ko-KR만 지원합니다.");
    }
    return { ...config, locale };
  }

  // Handle AI keys (legacy flat keys for backward compatibility)
  const ai = { ...(config.ai ?? {}) };
  if (key === "provider") {
    if (value !== "openai" && value !== "none") {
      throw new Error("provider 값은 openai 또는 none만 지원합니다.");
    }
    ai.provider = value as AIProviderName;
  } else if (key === "model") {
    ai.model = value;
  } else if (key === "temperature") {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue)) {
      throw new Error("temperature 값은 숫자여야 합니다.");
    }
    ai.temperature = numberValue;
  } else if (key === "maxTokens") {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || numberValue <= 0) {
      throw new Error("maxTokens 값은 양수여야 합니다.");
    }
    ai.maxTokens = numberValue;
  } else if (key === "reasoningEffort") {
    ai.reasoningEffort = value;
  } else if (key === "baseURL") {
    ai.baseURL = value;
  } else if (key === "openaiApiKey" || key === "openai.apiKey" || key === "ai.apiKey") {
    if (!value.trim() || value === "none" || value === "unset") {
      delete ai.apiKey;
    } else {
      ai.apiKey = value.trim();
      ai.provider = "openai";
      ai.model = ai.model ?? defaultConfig.ai.model;
    }
  } else {
    throw new Error(
      "지원하는 config key: provider, model, temperature, maxTokens, reasoningEffort, baseURL, openaiApiKey, openai.apiKey, locale, " +
      "watch.dashboard, watch.autoComplete, watch.autoCompleteDelay, watch.stableAfter, " +
      "watch.poll, watch.depth, watch.compact, watch.includeLockfiles, watch.exclude, watch.gitObserver, " +
      "policy.mode, policy.protectedBranches, policy.requireApproval, policy.block, policy.massDeleteThreshold, policy.allow, policy.writableOutside, policy.approvalTtlMinutes, policy.approvalMaxUses, " +
      "remote.host, remote.port, remote.allowedOrigins, codeIndex.maxFiles, privacy.maskUuids"
    );
  }

  return { ...config, ai };
}

function listValue(value: string): string[] {
  return value.trim() === "" || value.trim() === "none" ? [] : value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function applyPolicyConfigValue(config: ConfigFileShape, key: string, value: string): ConfigFileShape {
  const policy: PolicyConfig = { ...(config.policy ?? {}) };
  if (key === "mode") {
    if (value !== "observe" && value !== "guard" && value !== "strict") throw new Error("policy.mode must be observe, guard or strict.");
    policy.mode = value;
  } else if (key === "protectedBranches" || key === "allow") {
    const list = listValue(value);
    if (list.length) policy[key] = list;
    else delete policy[key];
  } else if (key === "requireApproval" || key === "block") {
    const list = listValue(value);
    const unknown = list.filter((entry) => !RISK_ACTIONS.includes(entry as RiskAction));
    if (unknown.length) throw new Error(`policy.${key}: unknown action ${unknown.join(", ")}. Known: ${RISK_ACTIONS.join(", ")}`);
    policy[key] = list as RiskAction[];
  } else if (key === "writableOutside") {
    const list = listValue(value);
    const relativeEntries = list.filter((entry) => !entry.startsWith("/"));
    if (relativeEntries.length) throw new Error(`policy.writableOutside needs absolute paths: ${relativeEntries.join(", ")}`);
    if (list.length) policy.writableOutside = list;
    else delete policy.writableOutside;
  } else if (key === "massDeleteThreshold" || key === "approvalTtlMinutes" || key === "approvalMaxUses") {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || numberValue <= 0) throw new Error(`policy.${key} must be a positive number.`);
    policy[key] = Math.floor(numberValue);
  } else {
    throw new Error("Supported policy keys: mode, protectedBranches, requireApproval, block, massDeleteThreshold, allow, writableOutside, approvalTtlMinutes, approvalMaxUses");
  }
  return { ...config, policy };
}

function applyRemoteConfigValue(config: ConfigFileShape, key: string, value: string): ConfigFileShape {
  const remote: RemoteConfig = { ...(config.remote ?? {}) };
  if (key === "host") remote.host = value.trim();
  else if (key === "port") {
    const port = Number(value);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error("remote.port must be 1-65535.");
    remote.port = port;
  } else if (key === "allowedOrigins") {
    const list = listValue(value);
    const bad = list.filter((entry) => !/^https?:\/\/[^/\s]+$/.test(entry));
    if (bad.length) throw new Error(`remote.allowedOrigins needs origins like https://example.com: ${bad.join(", ")}`);
    if (list.length) remote.allowedOrigins = list;
    else delete remote.allowedOrigins;
  } else {
    throw new Error("Supported remote keys: host, port, allowedOrigins");
  }
  return { ...config, remote };
}

function applyWatchConfigValue(config: ConfigFileShape, key: string, value: string): ConfigFileShape {
  const watch = { ...(config.watch ?? {}) };
  if (key === "dashboard" || key === "autoComplete" || key === "poll" || key === "compact" || key === "includeLockfiles" || key === "gitObserver") {
    if (value !== "true" && value !== "false") {
      throw new Error(`watch.${key} 값은 true 또는 false여야 합니다.`);
    }
    (watch as Record<string, unknown>)[key] = value === "true";
  } else if (key === "autoCompleteDelay" || key === "stableAfter" || key === "depth") {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || numberValue <= 0) {
      throw new Error(`watch.${key} 값은 양수여야 합니다.`);
    }
    (watch as Record<string, unknown>)[key] = numberValue;
  } else if (key === "exclude") {
    // Comma-separated project-relative paths; "none" (or empty) clears the list.
    const entries = value.trim() === "" || value.trim() === "none" ? [] : value.split(",").map((entry) => entry.trim()).filter(Boolean);
    const compiled = compileWatchExclude(entries);
    if (compiled.rejected.length > 0) {
      throw new Error(`watch.exclude: ${compiled.rejected.map((rejected) => `"${rejected.entry}" — ${rejected.reason}`).join("; ")}`);
    }
    if (compiled.paths.length === 0) delete watch.exclude;
    else watch.exclude = compiled.paths;
  } else {
    throw new Error(
      "지원하는 watch config key: dashboard, autoComplete, autoCompleteDelay, stableAfter, poll, depth, compact, includeLockfiles, exclude, gitObserver"
    );
  }
  return { ...config, watch };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
