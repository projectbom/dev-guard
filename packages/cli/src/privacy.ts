/**
 * Sensitive-data masking at write time (0.15).
 *
 * Task text, validation summaries, outcome reasons, observed commands and the
 * documents generated from them used to be stored verbatim. An agent that
 * pasted a QA account's email, a bearer token or a connection string into a
 * task request spread it into the ledger, runtime.json, history, the Handoff
 * and every later prompt.
 *
 * Policy:
 *  - masked when written: the event ledger (each new event), runtime.json,
 *    history / change-log / telemetry rows, hook logs, and every generated
 *    report, prompt and context document;
 *  - never rewritten: records already on disk. The ledger is append-only and
 *    its integrity (checkpoints, rotation hashes, repair plans) depends on
 *    existing lines staying byte-identical. What older versions stored is
 *    masked again whenever it is rendered into a new document, and
 *    `dev-guard privacy scan` reports (counts only) where it remains;
 *  - masking is by pattern, deterministic, and never reveals any part of
 *    the value (no partial characters, no hash of the value);
 *  - identifiers that are part of the work (UUIDs of records, commit SHAs,
 *    deployment ids) are kept: masking them would break the very references
 *    the next agent needs. `privacy.maskUuids: true` masks UUIDs too.
 *
 * Replacements contain no quote or backslash, so masking a serialized JSON
 * line keeps it valid JSON.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type SensitiveKind = "email" | "private-key" | "jwt" | "api-key" | "bearer" | "url-credential" | "secret-assignment" | "uuid";

export interface PrivacyOptions {
  maskUuids?: boolean;
  /**
   * Skip the key-name rule (NAME=value). For serialized JSON, whose keys
   * (`"estimatedTokens": …`) are structure, not prose; the value-shape rules
   * (emails, known key formats, JWTs, credentials in URLs) still apply.
   */
  skipAssignments?: boolean;
}

interface Rule {
  kind: SensitiveKind;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const MASK = (kind: string) => `[redacted:${kind}]`;

/** Ordered: block and structured secrets before the generic shapes they contain. */
const RULES: Rule[] = [
  {
    kind: "private-key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => MASK("private-key")
  },
  {
    kind: "url-credential",
    // scheme://user:password@host — the user name stays (it names the account role), the password goes.
    pattern: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/:@"'<>]{1,128}):([^\s/@"'<>]{1,256})@/gi,
    replace: (_match, scheme: string, user: string) => `${scheme}${user}:${MASK("password")}@`
  },
  {
    kind: "bearer",
    pattern: /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{16,})/g,
    // A credential has digits; "Bearer authentication-required" is prose.
    replace: (match, scheme: string, value: string) => (/[0-9]/.test(value) ? `${scheme} ${MASK("token")}` : match)
  },
  {
    kind: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replace: () => MASK("jwt")
  },
  {
    kind: "api-key",
    pattern: new RegExp(
      [
        "\\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}", // OpenAI / Anthropic
        "\\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}", // Stripe secret / restricted
        "\\bgh[pousr]_[A-Za-z0-9]{30,}", // GitHub tokens
        "\\bgithub_pat_[A-Za-z0-9_]{40,}",
        "\\bglpat-[A-Za-z0-9_-]{20,}", // GitLab
        "\\bxox[abprs]-[A-Za-z0-9-]{10,}", // Slack
        "\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b", // AWS access key id
        "\\bAIza[0-9A-Za-z_-]{35}\\b", // Google API key
        "\\bnpm_[A-Za-z0-9]{36}\\b", // npm
        "\\bsb_secret_[A-Za-z0-9_-]{16,}", // Supabase secret key
        "\\bhf_[A-Za-z0-9]{30,}" // Hugging Face
      ].join("|"),
      "g"
    ),
    replace: () => MASK("api-key")
  },
  {
    kind: "secret-assignment",
    // NAME=value / "name": "value" where the name says it is a secret and the
    // value looks like one (8+ chars with a digit or symbol, not a word).
    pattern: /(?<!\\)\b([A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|pwd|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)([^\s"'&,;)}\]]{8,})/gi,
    replace: (match, name: string, sep: string, value: string) => (looksLikeSecretName(name) && looksSecret(value) ? `${name}${sep}${MASK("secret")}` : match)
  },
  {
    kind: "email",
    pattern: /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})\b/g,
    replace: (match, local: string, domain: string) => (EMAIL_KEEP_LOCAL.test(local) || EMAIL_KEEP_DOMAIN.test(domain) ? match : MASK("email"))
  }
];

/** `git@host:org/repo` and no-reply senders are addresses of systems, not people. */
const EMAIL_KEEP_LOCAL = /^(git|no-?reply|noreply|donotreply)$/i;
/** Machine identities, not people: cloud service accounts and forge no-reply addresses. */
const EMAIL_KEEP_DOMAIN = /(^|\.)(iam\.gserviceaccount\.com|developer\.gserviceaccount\.com|users\.noreply\.github\.com|noreply\.github\.com|noreply\.gitlab\.com)$/i;

const UUID_RULE: Rule = {
  kind: "uuid",
  pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
  replace: () => MASK("uuid")
};

function activeRules(options: PrivacyOptions): Rule[] {
  const rules = options.skipAssignments ? RULES.filter((rule) => rule.kind !== "secret-assignment") : RULES;
  return options.maskUuids ? [...rules, UUID_RULE] : rules;
}

/** A file name (`access-token.ts`, `qa-secret-ack.json`) is a path key of a fingerprint map, not a secret's name. */
function looksLikeSecretName(name: string): boolean {
  return !/\.[A-Za-z][A-Za-z0-9]{0,5}$/.test(name) && !name.includes("/");
}

function looksSecret(value: string): boolean {
  if (/^[0-9a-f]{12,64}$/.test(value)) return false; // a content hash / fingerprint (DevGuard's own, git's)
  if (/[()\\]/.test(value)) return false; // code (a call) or an escaped line break of serialized text
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false; // a member expression (req.headers.token)
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return false; // a SCREAMING_SNAKE constant / env var name
  if (value.startsWith("[redacted:")) return false;
  if (/^\$\{?[A-Z_][A-Z0-9_]*\}?$/.test(value)) return false; // a reference like $TOKEN / ${API_KEY}
  if (/^(?:true|false|null|undefined|none|required|optional|redacted|example|placeholder|changeme)$/i.test(value)) return false;
  if (/^<[^>]+>$/.test(value)) return false; // <token>
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return false; // a count (tokens: 12000)
  if (/^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?$/.test(value)) return false; // a date
  if (/^[a-z]+(?:[-_][a-z]+)*$/.test(value)) return false; // a plain word or kebab/snake name
  return /[0-9]/.test(value) || /[^A-Za-z]/.test(value);
}

/** Masks every sensitive value in `text`. Idempotent: masking masked text changes nothing. */
export function redactSensitive(text: string, options: PrivacyOptions = {}): string {
  if (!text) return text;
  let out = text;
  for (const rule of activeRules(options)) {
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, rule.replace as (substring: string, ...args: string[]) => string);
  }
  return out;
}

/** Deep copy with every string masked (object keys are kept). */
export function redactDeep<T>(value: T, options: PrivacyOptions = {}): T {
  if (typeof value === "string") return redactSensitive(value, options) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, options)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redactDeep(item, options);
    return out as T;
  }
  return value;
}

/** Counts per kind, never the values: for `dev-guard privacy scan` and tests. */
export function findSensitive(text: string, options: PrivacyOptions = {}): Partial<Record<SensitiveKind, number>> {
  const counts: Partial<Record<SensitiveKind, number>> = {};
  if (!text) return counts;
  let rest = text;
  for (const rule of activeRules(options)) {
    rule.pattern.lastIndex = 0;
    rest = rest.replace(rule.pattern, (...args: string[]) => {
      const match = args[0];
      const replaced = (rule.replace as (...a: string[]) => string)(...args);
      if (replaced !== match) counts[rule.kind] = (counts[rule.kind] ?? 0) + 1;
      return replaced;
    });
  }
  return counts;
}

/**
 * Project privacy options from config.json `privacy`. Read synchronously and
 * cached briefly per root: masking runs inside hot write paths.
 */
const optionCache = new Map<string, { at: number; options: PrivacyOptions }>();
const OPTION_TTL_MS = 5_000;

export function privacyOptionsFromConfig(config: unknown): PrivacyOptions {
  const privacy = (config as { privacy?: { maskUuids?: unknown } } | undefined)?.privacy;
  return { maskUuids: privacy?.maskUuids === true };
}

export function cachedPrivacyOptions(root: string, load: () => PrivacyOptions): PrivacyOptions {
  const hit = optionCache.get(root);
  const now = Date.now();
  if (hit && now - hit.at < OPTION_TTL_MS) return hit.options;
  let options: PrivacyOptions = {};
  try {
    options = load();
  } catch {
    options = {};
  }
  optionCache.set(root, { at: now, options });
  return options;
}

/** The project's privacy options (`.devguard/config.json` → `privacy`), cached for a few seconds. */
export function projectPrivacyOptions(root: string): PrivacyOptions {
  return cachedPrivacyOptions(root, () => {
    let text = "";
    try {
      text = readFileSync(join(root, ".devguard", "config.json"), "utf8");
    } catch {
      return {};
    }
    try {
      return privacyOptionsFromConfig(JSON.parse(text));
    } catch {
      return {};
    }
  });
}

/** DevGuard's generated documents: masked whenever they are (re)written. */
const GENERATED_DOCUMENT = /(?:^|[\\/])\.devguard[\\/](?:(?:reports|prompts|context)[\\/][^\\/]+\.(?:md|json)|AI_CONTEXT\.md|task\.md|project-map\.md)$/;

/** `content` masked when `path` is a generated DevGuard document; unchanged otherwise. */
export function redactGeneratedDocument(path: string, content: string): string {
  if (!GENERATED_DOCUMENT.test(path)) return content;
  const marker = path.search(/[\\/]\.devguard[\\/]/);
  const root = marker > 0 ? path.slice(0, marker) : ".";
  const options = projectPrivacyOptions(root);
  return redactSensitive(content, path.endsWith(".json") ? { ...options, skipAssignments: true } : options);
}
