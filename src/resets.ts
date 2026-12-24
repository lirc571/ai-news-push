/**
 * AI 额度重置监控 → Telegram 提醒
 *
 * 数据源：AIHOT 额度重置监控接口（匿名只读，无需 API Key）
 *   - 支持的监控源（可通过 RESET_PROVIDERS / --providers 配置）：
 *     - codex       -> https://aihot.news/api/v1/codex-resets/recent
 *     - antigravity -> https://aihot.news/api/v1/antigravity-resets/recent
 *     - claude      -> https://aihot.news/api/v1/claude-resets/recent
 *     - grok        -> https://aihot.news/api/v1/grok-bot-resets/recent  (别名: grok-bot)
 *     - minimax     -> https://aihot.news/api/v1/minimax-resets/recent
 *   - 去掉 /recent 可拉取全量历史（或传 --full / USE_FULL_SNAPSHOT=1）
 *   - 文档：https://aihot.news/openapi-v1.json 与 https://aihot.news/api/v1/agent
 *
 * 逻辑：
 *   1. 每个监控源独立保存状态文件（state/<slug>.json），带 If-None-Match 轮询，304 直接跳过。
 *   2. 用 `${event.id}:${event.status}` 去重，保证同一个事件同一阶段只提醒一次
 *      （`announced` = 预告要重置，`confirmed` = 已确认/已落地，各发一条）。
 *   3. 首次运行（某个监控源状态未初始化）只做“基线”，不回放历史；仍在进行中的预告会补发一条。
 *   4. 只有成功推送到 Telegram 的事件才写入状态；推送失败或触发限流溢出时保留旧 ETag，下次重试。
 *
 * 用法：
 *   bun run src/resets.ts                                      # 正常运行（默认启用全部监控源）
 *   RESET_PROVIDERS=codex,claude bun run src/resets.ts         # 只监控指定源
 *   bun run src/resets.ts --providers codex,antigravity --dry-run
 *   bun run src/resets.ts --test --dry-run                     # 自检（不读写状态）
 *   bun run src/resets.ts --test --full --dry-run              # 用全量历史测试消息渲染
 *   bun run src/resets.ts --ping                               # 只测 Telegram 链路
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getProviderUrl,
  resolveProviders,
  resolveStatePath,
  type ProviderConfig,
} from "./providers.ts";

// ---------------------------------------------------------------------------
// 类型（只声明用到的字段，接口新增字段不影响解析）
// ---------------------------------------------------------------------------

export type Post = {
  id?: string;
  author?: string | null;
  url?: string | null;
  publishedAt?: string | null;
  stage?: string | null;
  text?: string | null;
  originalText?: string | null;
};

export type ResetEvent = {
  id: string;
  type?: string | null;
  label?: string | null;
  displayLabel?: string | null;
  status?: string | null; // announced | confirmed
  title?: string | null;
  scope?: string | null;
  url?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  confirmedAt?: string | null;
  occurredOn?: string | null;
  confirmationBasis?: string | null;
  schedule?: {
    precision?: string | null;
    from?: string | null;
    through?: string | null;
    label?: string | null;
  } | null;
  estimate?: {
    from?: string | null;
    through?: string | null;
    basis?: string | null;
    label?: string | null;
    reason?: string | null;
  } | null;
  presentation?: {
    status?: string | null;
    scopeKnown?: boolean | null;
    scopeLabel?: string | null;
    audienceZh?: string | null;
    productsZh?: string | null;
    kindExplicit?: boolean | null;
    timeInferred?: boolean | null;
  } | null;
  posts?: Post[] | null;
};

export type ResetsResponse = {
  schemaVersion?: number;
  timezone?: string;
  checkedAt?: string;
  count?: number;
  events?: ResetEvent[];
  monitor?: { status?: string | null; lastVerifiedAt?: string | null } | null;
};

export type State = {
  version: number;
  initialized: boolean;
  etag: string | null;
  updatedAt?: string;
  /** key = `${event.id}:${event.status}` → 记录时间（ISO） */
  seen: Record<string, string>;
};

export type Kind = "upcoming" | "landed";

export type FetchResult =
  | { notModified: true }
  | { notModified: false; data: ResetsResponse; etag: string | null };

export type RuntimeConfig = {
  providers: ProviderConfig[];
  useFullSnapshot: boolean;
  baseUrl?: string;
  userAgent: string;
  telegramToken: string;
  telegramChats: string[];
  notifyKinds: Set<string>;
  maxMessagesPerRun: number;
  seenTtlDays: number;
  baselineMaxAgeHours: number;
  pendingGraceHours: number;
  dryRun: boolean;
  testMode: boolean;
  pingMode: boolean;
  testSampleSize: number;
  stateDir: string;
  stateFile?: string;
  env: Record<string, string | undefined>;
};

export type ProviderRunResult = {
  provider: ProviderConfig;
  sent: number;
  failures: number;
  overflow: number;
  fetchFailed: boolean;
};

// ---------------------------------------------------------------------------
// 配置解析
// ---------------------------------------------------------------------------

function argValue(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flag) return argv[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function hasFlag(argv: readonly string[], flag: string): boolean {
  return argv.includes(flag);
}

function parsePositiveNumber(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function parseConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const providersRaw =
    argValue(argv, "--providers")?.trim() ||
    env.RESET_PROVIDERS?.trim() ||
    env.PROVIDERS?.trim() ||
    undefined;
  const providers = resolveProviders(providersRaw);

  const notifyKinds = new Set(
    (env.NOTIFY_KINDS ?? "upcoming,landed")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  return {
    providers,
    useFullSnapshot:
      hasFlag(argv, "--full") || env.USE_FULL_SNAPSHOT === "1",
    baseUrl: env.AIHOT_BASE_URL?.trim() || undefined,
    userAgent:
      env.USER_AGENT ?? "ai-news-push-reset-watcher/2.0 (+github actions)",
    telegramToken: (env.TELEGRAM_BOT_TOKEN ?? "").trim(),
    telegramChats: (env.TELEGRAM_CHAT_ID ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    notifyKinds,
    maxMessagesPerRun: parsePositiveNumber(env.MAX_MESSAGES_PER_RUN, 10),
    seenTtlDays: parsePositiveNumber(env.SEEN_TTL_DAYS, 45),
    baselineMaxAgeHours: parsePositiveNumber(env.BASELINE_MAX_AGE_HOURS, 72),
    pendingGraceHours: parsePositiveNumber(env.PENDING_GRACE_HOURS, 6),
    dryRun: hasFlag(argv, "--dry-run") || env.DRY_RUN === "1",
    testMode: hasFlag(argv, "--test") || env.TEST_MODE === "1",
    pingMode: hasFlag(argv, "--ping") || env.PING_MODE === "1",
    testSampleSize: Math.max(1, parsePositiveNumber(env.TEST_SAMPLE_SIZE, 2)),
    stateDir: argValue(argv, "--state-dir") ?? env.STATE_DIR ?? "state",
    stateFile: argValue(argv, "--state") ?? env.STATE_FILE ?? undefined,
    env,
  };
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function log(scope: string, ...args: unknown[]): void {
  console.log(`[${scope}]`, ...args);
}

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escAttr(s: string): string {
  return esc(s).replace(/"/g, "&quot;");
}

export function truncate(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

export function ts(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const t = Date.parse(value);
  return Number.isNaN(t) ? Number.NaN : t;
}

export function classify(event: ResetEvent): Kind | null {
  if (event.status === "announced") return "upcoming";
  if (event.status === "confirmed") return "landed";
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return fileURLToPath(metaUrl) === resolve(entry);
}

export function formatBeijing(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const d = new Date(t + 8 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(
    d.getUTCHours(),
  )}:${p(d.getUTCMinutes())} 北京时间`;
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

export async function loadState(
  stateFile: string,
  logScope = "resets",
): Promise<State> {
  try {
    const raw = await readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<State>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.seen !== "object") {
      throw new Error("state file has unexpected shape");
    }
    return {
      version: parsed.version ?? 1,
      initialized: parsed.initialized === true,
      etag: typeof parsed.etag === "string" ? parsed.etag : null,
      updatedAt: parsed.updatedAt,
      seen: Object.fromEntries(
        Object.entries(parsed.seen ?? {}).filter(
          ([, v]) => typeof v === "string",
        ),
      ),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      log(logScope, `state file ${stateFile} not found, starting fresh`);
      return { version: 1, initialized: false, etag: null, seen: {} };
    }
    log(logScope, `could not read state (${String(err)}), starting fresh`);
    return { version: 1, initialized: false, etag: null, seen: {} };
  }
}

export function pruneSeen(
  seen: Record<string, string>,
  seenTtlDays: number,
  now = Date.now(),
): Record<string, string> {
  const cutoff = now - seenTtlDays * 86_400_000;
  const entries = Object.entries(seen)
    .filter(([, when]) => {
      const t = Date.parse(when);
      return Number.isNaN(t) || t >= cutoff;
    })
    .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
    .slice(0, 500);
  return Object.fromEntries(entries);
}

export async function saveState(
  stateFile: string,
  state: State,
  opts: { dryRun: boolean; seenTtlDays: number; logScope?: string },
): Promise<void> {
  const logScope = opts.logScope ?? "resets";
  if (opts.dryRun) {
    log(logScope, `[dry-run] skip writing state (${stateFile})`);
    return;
  }
  const next: State = {
    version: 1,
    initialized: true,
    etag: state.etag ?? null,
    updatedAt: new Date().toISOString(),
    seen: pruneSeen(state.seen, opts.seenTtlDays),
  };
  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(stateFile, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  log(
    logScope,
    `state saved to ${stateFile} (${Object.keys(next.seen).length} tracked keys)`,
  );
}

// ---------------------------------------------------------------------------
// 网络
// ---------------------------------------------------------------------------

const DEFAULT_FETCH_ATTEMPTS = 4;
const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_BACKOFF_MS = [2_000, 5_000, 10_000] as const;

export type FetchResetsOptions = {
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  timeoutMs?: number;
  backoffMs?: readonly number[];
};

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.min(Math.max(seconds, 1), 60) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const deltaSec = Math.ceil((dateMs - Date.now()) / 1000);
    return Math.min(Math.max(deltaSec, 1), 60) * 1000;
  }
  return null;
}

function isRetryableStatus(status: number): boolean {
  if (status === 429) return true;
  // 566/567 为 AIHOT 每小时 IP 限流封禁（持续 1 小时），重试无意义
  if (status === 566 || status === 567) return false;
  return status >= 500 && status < 600;
}

export async function fetchResets(
  url: string,
  etag: string | null,
  userAgent: string,
  logScope = "resets",
  opts: FetchResetsOptions = {},
): Promise<FetchResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleepFn = opts.sleepFn ?? sleep;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_FETCH_ATTEMPTS);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Accept-Encoding": "gzip, br",
    "User-Agent": userAgent,
  };
  if (etag) headers["If-None-Match"] = etag;

  let lastError: Error | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const hasRetry = attempt < maxAttempts - 1;
    const defaultWaitMs =
      backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 5_000;

    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastError = new Error(`AIHOT API network error (${url}): ${String(err)}`);
      if (hasRetry) {
        log(
          logScope,
          `attempt ${attempt + 1}/${maxAttempts} failed (${String(err)}), retrying in ${defaultWaitMs / 1000}s`,
        );
        await sleepFn(defaultWaitMs);
        continue;
      }
      throw lastError;
    }

    if (res.status === 304) return { notModified: true };

    if (isRetryableStatus(res.status)) {
      const body = await res.text().catch(() => "");
      const detail = truncate(body, 300);
      lastError = new Error(
        `AIHOT API ${res.status} (${url})${detail ? `: ${detail}` : ""}`,
      );
      if (hasRetry) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        const waitMs =
          retryAfterMs ?? (res.status === 429 ? 10_000 : defaultWaitMs);
        log(
          logScope,
          `HTTP ${res.status} (attempt ${attempt + 1}/${maxAttempts}), retrying in ${waitMs / 1000}s`,
        );
        await sleepFn(waitMs);
        continue;
      }
      throw lastError;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const detail = truncate(body, 300);
      throw new Error(
        `AIHOT API ${res.status} (${url})${detail ? `: ${detail}` : ""}`,
      );
    }

    try {
      const data = (await res.json()) as ResetsResponse;
      return { notModified: false, data, etag: res.headers.get("etag") };
    } catch (err) {
      lastError = new Error(
        `AIHOT API invalid JSON (${url}): ${String(err)}`,
      );
      if (hasRetry) {
        log(
          logScope,
          `body read/parse failed (attempt ${attempt + 1}/${maxAttempts}: ${String(err)}), retrying in ${defaultWaitMs / 1000}s`,
        );
        await sleepFn(defaultWaitMs);
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error(`AIHOT API failed after ${maxAttempts} attempts (${url})`);
}

async function sendTelegram(
  config: Pick<RuntimeConfig, "telegramToken" | "telegramChats">,
  text: string,
): Promise<void> {
  if (config.telegramChats.length === 0) {
    throw new Error("TELEGRAM_CHAT_ID is empty");
  }
  for (const chatId of config.telegramChats) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let res: Response;
      try {
        res = await fetch(
          `https://api.telegram.org/bot${config.telegramToken}/sendMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text,
              parse_mode: "HTML",
              disable_web_page_preview: true,
            }),
            signal: AbortSignal.timeout(15_000),
          },
        );
      } catch (err) {
        if (attempt < 2) {
          await sleep(2_000 * (attempt + 1));
          continue;
        }
        throw new Error(`Telegram network error: ${String(err)}`);
      }

      if (res.ok) break;

      const body = await res.text().catch(() => "");
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        let waitMs = 3_000;
        if (res.status === 429) {
          try {
            const parsed = JSON.parse(body) as {
              parameters?: { retry_after?: number };
            };
            waitMs = (parsed.parameters?.retry_after ?? 3) * 1000;
          } catch {
            /* ignore */
          }
        }
        await sleep(waitMs);
        continue;
      }
      throw new Error(`Telegram ${res.status}: ${truncate(body, 300)}`);
    }
  }
}

/** 发送一条消息（dry-run 时只打印），返回是否成功 */
async function deliver(
  config: RuntimeConfig,
  text: string,
  label: string,
  logScope = "resets",
): Promise<boolean> {
  if (config.dryRun) {
    log(logScope, `[dry-run] would send ${label}:\n---\n${text}\n---`);
    return true;
  }
  try {
    await sendTelegram(config, text);
    log(logScope, `sent ${label}`);
    return true;
  } catch (err) {
    console.error(`[${logScope}] send failed for ${label}: ${String(err)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 文案
// ---------------------------------------------------------------------------

export function formatMessage(
  provider: Pick<ProviderConfig, "id" | "name">,
  event: ResetEvent,
  kind: Kind,
): string {
  const lines: string[] = [];
  const kindLabel =
    event.displayLabel?.trim() ||
    (event.type === "reset_credit" ? "重置卡" : (event.label ?? "重置"));

  if (kind === "upcoming") {
    lines.push(`🟡 <b>${esc(provider.name)} 重置预告</b>`);
  } else {
    lines.push(`🟢 <b>${esc(provider.name)} 重置已确认</b>`);
  }

  lines.push(`类型：${esc(kindLabel)}`);

  const products = event.presentation?.productsZh?.trim();
  if (products && products.toLowerCase() !== provider.name.toLowerCase()) {
    lines.push(`产品：${esc(truncate(products, 120))}`);
  }

  const scope =
    event.presentation?.audienceZh?.trim() ||
    event.scope?.trim() ||
    event.presentation?.scopeLabel?.trim();
  if (scope) lines.push(`范围：${esc(truncate(scope, 120))}`);

  if (event.title) lines.push(`标题：${esc(truncate(event.title, 120))}`);

  const scheduleLabel = event.schedule?.label;
  const estimateLabel = event.estimate?.label;
  if (scheduleLabel) lines.push(`预告时间：${esc(scheduleLabel)}`);
  if (estimateLabel && estimateLabel !== scheduleLabel) {
    lines.push(`预计窗口：${esc(estimateLabel)}`);
  }
  if (event.confirmedAt) {
    lines.push(`确认时间：${esc(formatBeijing(event.confirmedAt))}`);
  }
  if (event.occurredOn) lines.push(`核实日期：${esc(event.occurredOn)}`);

  const quote = event.posts?.find((p) => p.text ?? p.originalText);
  if (quote) {
    const author = quote.author ? `@${quote.author} ` : "";
    const stage = quote.stage ? `${quote.stage}：` : "";
    lines.push(
      `原文：${esc(author)}${esc(stage)}「${esc(truncate(quote.text ?? quote.originalText ?? "", 300))}」`,
    );
  }

  const postLink = quote?.url?.trim();
  const calendarLink = event.url?.trim();
  if (postLink && postLink !== calendarLink) {
    lines.push(`<a href="${escAttr(postLink)}">原帖</a>`);
  }
  if (calendarLink) {
    lines.push(`<a href="${escAttr(calendarLink)}">AIHOT 重置日历</a>`);
  }
  lines.push(`<i>AIHOT · 每 10 分钟检查</i>`);

  return lines.join("\n");
}

/** 基线运行时：只对“看起来仍然有效”的预告补发提醒 */
export function isWorthNotifyingOnBaseline(
  event: ResetEvent,
  kind: Kind,
  now: number,
  opts: { pendingGraceHours: number; baselineMaxAgeHours: number },
): boolean {
  if (kind !== "upcoming") return false;

  const through = ts(event.estimate?.through) || ts(event.schedule?.through);
  if (Number.isFinite(through)) {
    return through + opts.pendingGraceHours * 3_600_000 >= now;
  }
  const updated = ts(event.updatedAt) || ts(event.createdAt);
  if (Number.isFinite(updated)) {
    return now - updated <= opts.baselineMaxAgeHours * 3_600_000;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 单监控源处理
// ---------------------------------------------------------------------------

export async function processProvider(
  provider: ProviderConfig,
  config: RuntimeConfig,
  opts: {
    remainingBudget: number;
    now?: number;
    fetcher?: (url: string, etag: string | null) => Promise<FetchResult>;
    deliverFn?: (text: string, label: string) => Promise<boolean>;
    delayMs?: number;
  },
): Promise<ProviderRunResult> {
  const scope = `resets:${provider.id}`;
  const stateFile = resolveStatePath(provider, config.providers.length, {
    stateFile: config.stateFile,
    stateDir: config.stateDir,
  });
  const url = getProviderUrl(provider, {
    baseUrl: config.baseUrl,
    full: config.useFullSnapshot,
    env: config.env,
  });

  const state = await loadState(stateFile, scope);

  let result: FetchResult;
  try {
    result = opts.fetcher
      ? await opts.fetcher(url, state.etag ?? null)
      : await fetchResets(url, state.etag ?? null, config.userAgent, scope);
  } catch (err) {
    console.error(`[${scope}] fetch failed: ${String(err)}`);
    return {
      provider,
      sent: 0,
      failures: 0,
      overflow: 0,
      fetchFailed: true,
    };
  }

  if (result.notModified) {
    log(scope, "304 Not Modified, nothing to do");
    return {
      provider,
      sent: 0,
      failures: 0,
      overflow: 0,
      fetchFailed: false,
    };
  }

  const data = result.data;
  const events = Array.isArray(data.events) ? data.events : [];
  log(
    scope,
    `checkedAt=${data.checkedAt ?? "?"} events=${events.length} monitor=${
      data.monitor?.status ?? "?"
    }`,
  );

  // 注意：只用 !state.initialized 判断基线，不能检查 seen 为空，
  // 否则 /recent 当前为 0 条事件的新源在初始化后的首条确认事件会被误判为基线而跳过。
  const baseline = !state.initialized;
  if (baseline) {
    log(scope, "baseline run: recording existing events without replaying them");
  }

  const now = opts.now ?? Date.now();
  const seen: Record<string, string> = { ...state.seen };
  const queue: { key: string; event: ResetEvent; kind: Kind }[] = [];
  let skippedByConfig = 0;
  let skippedStale = 0;
  // seen 或初始化标志真的变了才写文件，避免 etag 每次变化都产生空提交
  let stateChanged = !state.initialized;

  for (const event of events) {
    if (!event?.id) continue;
    const kind = classify(event);
    if (!kind) continue;

    const key = `${event.id}:${event.status}`;
    if (seen[key]) continue;

    if (!config.notifyKinds.has(kind)) {
      seen[key] = new Date(now).toISOString();
      stateChanged = true;
      skippedByConfig++;
      continue;
    }
    if (
      baseline &&
      !isWorthNotifyingOnBaseline(event, kind, now, {
        pendingGraceHours: config.pendingGraceHours,
        baselineMaxAgeHours: config.baselineMaxAgeHours,
      })
    ) {
      seen[key] = new Date(now).toISOString();
      stateChanged = true;
      skippedStale++;
      continue;
    }
    queue.push({ key, event, kind });
  }

  queue.sort((a, b) => {
    const ta = ts(a.event.updatedAt) || ts(a.event.createdAt) || 0;
    const tb = ts(b.event.updatedAt) || ts(b.event.createdAt) || 0;
    return ta - tb;
  });

  const budget = Math.max(0, opts.remainingBudget);
  const overflow = queue.splice(budget);
  for (const item of overflow) {
    log(scope, `over per-run cap, will retry next run: ${item.key}`);
  }

  log(
    scope,
    `to notify: ${queue.length} (skipped: config=${skippedByConfig}, stale=${skippedStale}, overflow=${overflow.length})`,
  );

  let sent = 0;
  let failures = 0;
  const delayMs = opts.delayMs ?? 300;
  for (const item of queue) {
    const text = formatMessage(provider, item.event, item.kind);
    const label = `${item.key} (${item.kind})`;
    const ok = opts.deliverFn
      ? await opts.deliverFn(text, label)
      : await deliver(config, text, label, scope);
    if (ok) {
      seen[item.key] = new Date(now).toISOString();
      stateChanged = true;
      sent++;
    } else {
      failures++;
    }
    // 轻微间隔，避免触发 Telegram 限流
    if (delayMs > 0) await sleep(delayMs);
  }

  if (!stateChanged) {
    log(scope, "no new events, state untouched");
  } else {
    // 有推送失败或因单次上限截断时保留旧 ETag，否则下次 304 会错过补发
    const keepOldEtag = failures > 0 || overflow.length > 0;
    await saveState(
      stateFile,
      {
        ...state,
        etag: keepOldEtag ? (state.etag ?? null) : result.etag,
        seen,
      },
      {
        dryRun: config.dryRun,
        seenTtlDays: config.seenTtlDays,
        logScope: scope,
      },
    );
  }

  return {
    provider,
    sent,
    failures,
    overflow: overflow.length,
    fetchFailed: false,
  };
}

// ---------------------------------------------------------------------------
// 自检（workflow_dispatch 测试用，不碰去重状态）
// ---------------------------------------------------------------------------

export type SampleCandidate = {
  provider: ProviderConfig;
  event: ResetEvent;
};

/**
 * 挑选最值得展示的样本：按监控源轮询优先挑「预告」与「已确认」，
 * 尽量覆盖多个已启用且有事件的监控源。
 */
export function pickSample(
  groups: readonly { provider: ProviderConfig; events: readonly ResetEvent[] }[],
  size: number,
): SampleCandidate[] {
  const sortedGroups = groups.map(({ provider, events }) => ({
    provider,
    events: [...events].sort(
      (a, b) =>
        (ts(b.updatedAt) || ts(b.createdAt) || 0) -
        (ts(a.updatedAt) || ts(a.createdAt) || 0),
    ),
  }));

  const picked: SampleCandidate[] = [];
  const pickedKeys = new Set<string>();
  const push = (provider: ProviderConfig, event: ResetEvent | undefined) => {
    if (!event || picked.length >= size) return;
    const key = `${provider.id}:${event.id}:${event.status ?? ""}`;
    if (pickedKeys.has(key)) return;
    pickedKeys.add(key);
    picked.push({ provider, event });
  };

  // 第 1 轮：各源最新的「预告」
  for (const g of sortedGroups) {
    push(g.provider, g.events.find((e) => e.status === "announced"));
  }
  // 第 2 轮：各源最新的「已确认」
  for (const g of sortedGroups) {
    push(g.provider, g.events.find((e) => e.status === "confirmed"));
  }
  // 第 3 轮：按轮询补齐剩余名额
  const maxLen = Math.max(0, ...sortedGroups.map((g) => g.events.length));
  for (let i = 0; i < maxLen && picked.length < size; i++) {
    for (const g of sortedGroups) {
      push(g.provider, g.events[i]);
    }
  }

  return picked;
}

async function ping(config: RuntimeConfig): Promise<void> {
  const providerList = config.providers.map((p) => p.name).join("、");
  const text = [
    "🧪 <b>测试消息</b>",
    "来自 ai-news-push 的 AI 重置监控，Telegram 链路正常。",
    `已启用监控：${esc(providerList)}`,
    `时间：${formatBeijing(new Date().toISOString())}`,
  ].join("\n");

  const ok = await deliver(config, text, "ping", "resets");
  if (!ok) {
    process.exitCode = 1;
    console.error("[resets] ping failed");
    return;
  }
  log("resets", "=== self test: PASS (telegram only) ===");
}

async function selfTest(config: RuntimeConfig): Promise<void> {
  log(
    "resets",
    `=== self test: start (providers=${config.providers.map((p) => p.id).join(",")}, full=${config.useFullSnapshot}) ===`,
  );

  const groups: { provider: ProviderConfig; events: ResetEvent[] }[] = [];
  let apiFailures = 0;

  for (const provider of config.providers) {
    const scope = `resets:${provider.id}`;
    const url = getProviderUrl(provider, {
      baseUrl: config.baseUrl,
      full: config.useFullSnapshot,
      env: config.env,
    });
    try {
      const result = await fetchResets(url, null, config.userAgent, scope);
      if (result.notModified) {
        throw new Error("unconditional request returned 304, unexpected");
      }

      const data = result.data;
      const events = (Array.isArray(data.events) ? data.events : []).filter(
        (e) => e?.id,
      );
      const announced = events.filter((e) => e.status === "announced");
      const confirmed = events.filter((e) => e.status === "confirmed");

      log(
        scope,
        `API OK: url=${url} checkedAt=${data.checkedAt ?? "?"} count=${
          data.count ?? events.length
        } events=${events.length} announced=${announced.length} confirmed=${
          confirmed.length
        } monitor=${data.monitor?.status ?? "?"}`,
      );

      if (result.etag) {
        const again = await fetchResets(
          url,
          result.etag,
          config.userAgent,
          scope,
        );
        log(
          scope,
          again.notModified
            ? `conditional request: PASS (304 Not Modified, etag=${result.etag})`
            : "conditional request: WARN (200 instead of 304, etag ignored or data changed mid-run)",
        );
      } else {
        log(scope, "conditional request: SKIP (response has no ETag)");
      }

      if (events.length === 0 && !config.useFullSnapshot) {
        log(
          scope,
          "no recent events in /recent (pass --full to sample full history)",
        );
      }
      groups.push({ provider, events });
    } catch (err) {
      apiFailures++;
      console.error(`[${scope}] API check failed: ${String(err)}`);
    }
    await sleep(150);
  }

  const sample = pickSample(groups, config.testSampleSize);
  let deliveryFailures = 0;

  if (sample.length === 0) {
    log(
      "resets",
      "no events returned across enabled providers; telegram not exercised (use --full or --ping to test delivery)",
    );
  } else {
    for (const { provider, event } of sample) {
      const kind = classify(event) ?? "upcoming";
      const text = [
        "🧪 <b>测试提醒</b>（示例，未写入去重状态）",
        "",
        formatMessage(provider, event, kind),
      ].join("\n");
      const ok = await deliver(
        config,
        text,
        `${provider.id}:${event.id} (${event.status ?? "?"})`,
        `resets:${provider.id}`,
      );
      if (!ok) deliveryFailures++;
      await sleep(300);
    }
  }

  if (apiFailures > 0 || deliveryFailures > 0) {
    process.exitCode = 1;
    console.error(
      `=== self test: FAIL (apiFailures=${apiFailures}, deliveryFailures=${deliveryFailures}) ===`,
    );
    return;
  }
  log(
    "resets",
    `=== self test: PASS (${config.providers.length} provider(s) checked, ${sample.length} sample message(s)) ===`,
  );
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const config = parseConfig(argv, env);

  if (
    !config.dryRun &&
    (!config.telegramToken || config.telegramChats.length === 0)
  ) {
    throw new Error(
      "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are required (or pass --dry-run)",
    );
  }

  if (config.pingMode) return ping(config);
  if (config.testMode) return selfTest(config);

  log(
    "resets",
    `checking ${config.providers.length} provider(s): ${config.providers
      .map((p) => p.id)
      .join(", ")}`,
  );

  let remainingBudget = config.maxMessagesPerRun;
  let totalSent = 0;
  let totalFailures = 0;
  let totalFetchFailures = 0;

  for (let i = 0; i < config.providers.length; i++) {
    const provider = config.providers[i]!;
    const res = await processProvider(provider, config, { remainingBudget });
    totalSent += res.sent;
    totalFailures += res.failures;
    if (res.fetchFailed) totalFetchFailures++;
    remainingBudget = Math.max(0, remainingBudget - res.sent - res.failures);

    if (i < config.providers.length - 1) {
      await sleep(150);
    }
  }

  log(
    "resets",
    `done: providers=${config.providers.length} sent=${totalSent} sendFailures=${totalFailures} fetchFailures=${totalFetchFailures}`,
  );

  if (totalFailures > 0 || totalFetchFailures > 0) {
    process.exitCode = 1;
    console.error(
      `[resets] completed with errors (sendFailures=${totalFailures}, fetchFailures=${totalFetchFailures})`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  runCli().catch((err) => {
    console.error(`[resets] fatal: ${String(err)}`);
    process.exitCode = 1;
  });
}
