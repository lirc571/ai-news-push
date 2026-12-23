import { join } from "node:path";

export type ProviderId =
  | "codex"
  | "antigravity"
  | "claude"
  | "grok"
  | "minimax";

export type ProviderConfig = {
  /** Canonical provider ID used in RESET_PROVIDERS / --providers and logs */
  readonly id: ProviderId;
  /** Display name shown in Telegram messages and logs */
  readonly name: string;
  /** Path segment under /api/v1/, e.g. "codex-resets" -> /api/v1/codex-resets/recent */
  readonly apiSlug: string;
  /** State filename stored under STATE_DIR */
  readonly stateFileName: string;
  /** Per-provider URL override env vars (checked in order) */
  readonly urlEnvVars: readonly string[];
  /** Accepted lowercased aliases in RESET_PROVIDERS / --providers */
  readonly aliases: readonly string[];
};

export const ALL_PROVIDERS: readonly ProviderConfig[] = [
  {
    id: "codex",
    name: "Codex",
    apiSlug: "codex-resets",
    stateFileName: "codex-resets.json",
    urlEnvVars: ["CODEX_RESETS_URL"],
    aliases: ["codex-resets"],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    apiSlug: "antigravity-resets",
    stateFileName: "antigravity-resets.json",
    urlEnvVars: ["ANTIGRAVITY_RESETS_URL"],
    aliases: ["antigravity-resets", "agy"],
  },
  {
    id: "claude",
    name: "Claude",
    apiSlug: "claude-resets",
    stateFileName: "claude-resets.json",
    urlEnvVars: ["CLAUDE_RESETS_URL"],
    aliases: ["claude-resets"],
  },
  {
    id: "grok",
    name: "Grok Bot",
    apiSlug: "grok-bot-resets",
    stateFileName: "grok-bot-resets.json",
    urlEnvVars: ["GROK_RESETS_URL", "GROK_BOT_RESETS_URL"],
    aliases: ["grok-bot", "grok_bot", "grokbot", "grok-bot-resets"],
  },
  {
    id: "minimax",
    name: "MiniMax",
    apiSlug: "minimax-resets",
    stateFileName: "minimax-resets.json",
    urlEnvVars: ["MINIMAX_RESETS_URL"],
    aliases: ["minimax-resets"],
  },
] as const;

const PROVIDER_LOOKUP = new Map<string, ProviderConfig>();
for (const provider of ALL_PROVIDERS) {
  PROVIDER_LOOKUP.set(provider.id, provider);
  for (const alias of provider.aliases) {
    PROVIDER_LOOKUP.set(alias, provider);
  }
}

export const SUPPORTED_PROVIDER_IDS: readonly ProviderId[] = ALL_PROVIDERS.map(
  (p) => p.id,
);

/**
 * Parse a comma-separated provider list (e.g. "codex,claude,grok" or "all").
 * Empty / unset input defaults to all supported providers.
 */
export function resolveProviders(raw?: string): ProviderConfig[] {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return [...ALL_PROVIDERS];

  const tokens = trimmed
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0) return [...ALL_PROVIDERS];

  const selected: ProviderConfig[] = [];
  const seen = new Set<ProviderId>();

  const add = (provider: ProviderConfig) => {
    if (!seen.has(provider.id)) {
      seen.add(provider.id);
      selected.push(provider);
    }
  };

  for (const token of tokens) {
    if (token === "all" || token === "*") {
      for (const provider of ALL_PROVIDERS) add(provider);
      continue;
    }
    const provider = PROVIDER_LOOKUP.get(token);
    if (!provider) {
      throw new Error(
        `Unknown provider "${token}". Supported providers: ${SUPPORTED_PROVIDER_IDS.join(", ")}, all (alias: grok-bot)`,
      );
    }
    add(provider);
  }

  return selected;
}

export function getProviderUrl(
  provider: ProviderConfig,
  opts: {
    baseUrl?: string;
    full?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): string {
  const env = opts.env ?? process.env;
  for (const envVar of provider.urlEnvVars) {
    const override = env[envVar]?.trim();
    if (override) return override;
  }
  const base = (
    opts.baseUrl ??
    env.AIHOT_BASE_URL ??
    "https://aihot.news"
  ).replace(/\/+$/, "");
  const suffix = opts.full ? "" : "/recent";
  return `${base}/api/v1/${provider.apiSlug}${suffix}`;
}

export function resolveStatePath(
  provider: ProviderConfig,
  providerCount: number,
  opts: { stateFile?: string; stateDir?: string },
): string {
  const explicitFile = opts.stateFile?.trim();
  if (explicitFile) {
    if (providerCount > 1) {
      throw new Error(
        `STATE_FILE / --state ("${explicitFile}") can only be used when a single provider is enabled; use STATE_DIR / --state-dir for multiple providers`,
      );
    }
    return explicitFile;
  }
  const dir = opts.stateDir?.trim() || "state";
  return join(dir, provider.stateFileName);
}
