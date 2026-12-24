import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALL_PROVIDERS,
  getProviderUrl,
  resolveProviders,
  resolveStatePath,
} from "./providers.ts";
import {
  fetchResets,
  formatMessage,
  parseConfig,
  pickSample,
  processProvider,
  type FetchResult,
  type ResetEvent,
  type State,
} from "./resets.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ai-news-push-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveProviders", () => {
  test("defaults to all supported providers when unset or blank", () => {
    expect(resolveProviders(undefined).map((p) => p.id)).toEqual([
      "codex",
      "antigravity",
      "claude",
      "grok",
      "minimax",
    ]);
    expect(resolveProviders("   ").map((p) => p.id)).toEqual(
      ALL_PROVIDERS.map((p) => p.id),
    );
    expect(resolveProviders(" , ").map((p) => p.id)).toEqual(
      ALL_PROVIDERS.map((p) => p.id),
    );
  });

  test("resolves subsets, aliases, case-insensitivity, and deduplicates", () => {
    expect(
      resolveProviders("Codex, grok-bot, CLAUDE, grok, agy").map((p) => p.id),
    ).toEqual(["codex", "grok", "claude", "antigravity"]);
  });

  test("supports 'all' and '*'", () => {
    expect(resolveProviders("all").length).toBe(ALL_PROVIDERS.length);
    expect(resolveProviders("*").length).toBe(ALL_PROVIDERS.length);
  });

  test("throws a descriptive error on unknown provider", () => {
    expect(() => resolveProviders("codex,cluade")).toThrow(
      /Unknown provider "cluade"/,
    );
  });
});

describe("getProviderUrl", () => {
  const codex = resolveProviders("codex")[0]!;
  const grok = resolveProviders("grok")[0]!;

  test("builds /recent and full URLs", () => {
    expect(getProviderUrl(codex, { env: {} })).toBe(
      "https://aihot.news/api/v1/codex-resets/recent",
    );
    expect(getProviderUrl(grok, { env: {} })).toBe(
      "https://aihot.news/api/v1/grok-bot-resets/recent",
    );
    expect(getProviderUrl(grok, { full: true, env: {} })).toBe(
      "https://aihot.news/api/v1/grok-bot-resets",
    );
  });

  test("respects per-provider URL overrides and AIHOT_BASE_URL", () => {
    expect(
      getProviderUrl(codex, {
        env: { CODEX_RESETS_URL: "https://example.test/custom-codex" },
      }),
    ).toBe("https://example.test/custom-codex");

    expect(
      getProviderUrl(grok, {
        env: { GROK_BOT_RESETS_URL: "https://example.test/grok-bot" },
      }),
    ).toBe("https://example.test/grok-bot");

    expect(
      getProviderUrl(codex, {
        env: { AIHOT_BASE_URL: "https://mirror.example.test/" },
      }),
    ).toBe("https://mirror.example.test/api/v1/codex-resets/recent");
  });
});

describe("resolveStatePath", () => {
  const codex = resolveProviders("codex")[0]!;
  const grok = resolveProviders("grok")[0]!;

  test("uses STATE_DIR/<stateFileName> by default", () => {
    expect(resolveStatePath(codex, 5, { stateDir: "state" })).toBe(
      join("state", "codex-resets.json"),
    );
    expect(resolveStatePath(grok, 5, { stateDir: "/tmp/s" })).toBe(
      join("/tmp/s", "grok-bot-resets.json"),
    );
  });

  test("allows explicit STATE_FILE for single provider only", () => {
    expect(
      resolveStatePath(codex, 1, {
        stateFile: "/tmp/custom.json",
        stateDir: "state",
      }),
    ).toBe("/tmp/custom.json");

    expect(() =>
      resolveStatePath(codex, 2, {
        stateFile: "/tmp/custom.json",
        stateDir: "state",
      }),
    ).toThrow(/single provider/);
  });
});

describe("parseConfig", () => {
  test("prefers --providers over RESET_PROVIDERS over PROVIDERS", () => {
    expect(
      parseConfig(["--providers", "claude"], {
        RESET_PROVIDERS: "codex",
        PROVIDERS: "grok",
      }).providers.map((p) => p.id),
    ).toEqual(["claude"]);

    expect(
      parseConfig([], {
        RESET_PROVIDERS: "",
        PROVIDERS: "grok,minimax",
      }).providers.map((p) => p.id),
    ).toEqual(["grok", "minimax"]);

    expect(
      parseConfig(["--providers=antigravity,minimax"], {}).providers.map(
        (p) => p.id,
      ),
    ).toEqual(["antigravity", "minimax"]);
  });
});

describe("formatMessage", () => {
  test("formats Antigravity event with presentation audience & product", () => {
    const provider = resolveProviders("antigravity")[0]!;
    const event: ResetEvent = {
      id: "reset-1",
      type: "direct_reset",
      label: "全员重置",
      displayLabel: "额度重置",
      status: "confirmed",
      title: "Antigravity 额度重置已完成",
      scope: "",
      url: "https://aihot.news/antigravity-reset",
      confirmedAt: "2026-12-06T06:05:13.000+08:00",
      presentation: {
        audienceZh: "所有 Antigravity 用户",
        productsZh: "Gemini 3.8 Flash",
      },
      posts: [
        {
          author: "_mohansolo",
          stage: "确认完成",
          text: "为所有人重置 <Gemini> 额度！",
          url: "https://x.com/_mohansolo/status/1",
        },
      ],
    };

    const msg = formatMessage(provider, event, "landed");
    expect(msg).toContain("🟢 <b>Antigravity 重置已确认</b>");
    expect(msg).toContain("类型：额度重置");
    expect(msg).toContain("产品：Gemini 3.8 Flash");
    expect(msg).toContain("范围：所有 Antigravity 用户");
    expect(msg).toContain("确认时间：2026-12-06 06:05 北京时间");
    expect(msg).toContain(
      "原文：@_mohansolo 确认完成：「为所有人重置 &lt;Gemini&gt; 额度！」",
    );
    expect(msg).toContain(
      '<a href="https://x.com/_mohansolo/status/1">原帖</a>',
    );
    expect(msg).toContain(
      '<a href="https://aihot.news/antigravity-reset">AIHOT 重置日历</a>',
    );
  });

  test("omits redundant product line when productsZh matches provider name", () => {
    const provider = resolveProviders("codex")[0]!;
    const event: ResetEvent = {
      id: "reset-2",
      type: "direct_reset",
      displayLabel: "额度重置",
      status: "announced",
      url: "https://aihot.news/codex-reset",
      presentation: { productsZh: "Codex" },
    };

    const msg = formatMessage(provider, event, "upcoming");
    expect(msg).toContain("🟡 <b>Codex 重置预告</b>");
    expect(msg).not.toContain("产品：");
    expect(msg).not.toContain(">原帖</a>");
    expect(msg).toContain(">AIHOT 重置日历</a>");
  });
});

describe("pickSample", () => {
  test("selects diverse providers, prioritizing announced then confirmed", () => {
    const [codex, antigravity, claude] = resolveProviders(
      "codex,antigravity,claude",
    ) as [
      (typeof ALL_PROVIDERS)[number],
      (typeof ALL_PROVIDERS)[number],
      (typeof ALL_PROVIDERS)[number],
    ];

    const sample = pickSample(
      [
        {
          provider: codex,
          events: [
            {
              id: "c1",
              status: "confirmed",
              updatedAt: "2026-12-20T00:00:00Z",
            },
          ],
        },
        {
          provider: antigravity,
          events: [],
        },
        {
          provider: claude,
          events: [
            {
              id: "cl-ann",
              status: "announced",
              updatedAt: "2026-12-21T00:00:00Z",
            },
            {
              id: "cl-conf",
              status: "confirmed",
              updatedAt: "2026-12-19T00:00:00Z",
            },
          ],
        },
      ],
      2,
    );

    expect(sample.map((s) => `${s.provider.id}:${s.event.id}`)).toEqual([
      "claude:cl-ann",
      "codex:c1",
    ]);
  });
});

describe("processProvider", () => {
  test("initializes empty provider cleanly and notifies first subsequent confirmed event", async () => {
    const stateDir = await makeTempDir();
    const provider = resolveProviders("antigravity")[0]!;
    const config = parseConfig(["--providers", "antigravity", "--state-dir", stateDir], {});
    const delivered: string[] = [];

    // Run 1: fresh provider, /recent has 0 events
    const res1 = await processProvider(provider, config, {
      remainingBudget: 10,
      now: Date.parse("2026-12-23T08:00:00Z"),
      delayMs: 0,
      fetcher: async (): Promise<FetchResult> => ({
        notModified: false,
        etag: 'W/"etag-empty"',
        data: { count: 0, events: [] },
      }),
      deliverFn: async (text) => {
        delivered.push(text);
        return true;
      },
    });

    expect(res1).toMatchObject({ sent: 0, failures: 0, fetchFailed: false });
    expect(delivered).toHaveLength(0);

    const stateAfter1 = JSON.parse(
      await readFile(join(stateDir, "antigravity-resets.json"), "utf8"),
    ) as State;
    expect(stateAfter1.initialized).toBe(true);
    expect(stateAfter1.etag).toBe('W/"etag-empty"');
    expect(stateAfter1.seen).toEqual({});

    // Run 2: brand new confirmed event arrives -> MUST notify (not swallowed as baseline!)
    const res2 = await processProvider(provider, config, {
      remainingBudget: 10,
      now: Date.parse("2026-12-23T09:00:00Z"),
      delayMs: 0,
      fetcher: async (_url, etag): Promise<FetchResult> => {
        expect(etag).toBe('W/"etag-empty"');
        return {
          notModified: false,
          etag: 'W/"etag-ev1"',
          data: {
            count: 1,
            events: [
              {
                id: "reset-agy-1",
                status: "confirmed",
                displayLabel: "额度重置",
                title: "Antigravity 额度重置已完成",
                updatedAt: "2026-12-23T08:55:00Z",
              },
            ],
          },
        };
      },
      deliverFn: async (text) => {
        delivered.push(text);
        return true;
      },
    });

    expect(res2).toMatchObject({ sent: 1, failures: 0, fetchFailed: false });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Antigravity 重置已确认");

    const stateAfter2 = JSON.parse(
      await readFile(join(stateDir, "antigravity-resets.json"), "utf8"),
    ) as State;
    expect(stateAfter2.etag).toBe('W/"etag-ev1"');
    expect(stateAfter2.seen["reset-agy-1:confirmed"]).toBeDefined();
  });

  test("baselines historical confirmed events without spamming, while notifying active upcoming", async () => {
    const stateDir = await makeTempDir();
    const provider = resolveProviders("minimax")[0]!;
    const config = parseConfig(["--providers", "minimax", "--state-dir", stateDir], {});
    const delivered: string[] = [];
    const now = Date.parse("2026-12-23T08:00:00Z");

    const res = await processProvider(provider, config, {
      remainingBudget: 10,
      now,
      delayMs: 0,
      fetcher: async (): Promise<FetchResult> => ({
        notModified: false,
        etag: 'W/"etag-mm-1"',
        data: {
          count: 2,
          events: [
            {
              id: "old-confirmed",
              status: "confirmed",
              updatedAt: "2026-12-17T06:00:00Z",
            },
            {
              id: "active-upcoming",
              status: "announced",
              updatedAt: "2026-12-23T07:30:00Z",
              estimate: { through: "2026-12-23T12:00:00Z" },
            },
          ],
        },
      }),
      deliverFn: async (text) => {
        delivered.push(text);
        return true;
      },
    });

    expect(res.sent).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("MiniMax 重置预告");

    const state = JSON.parse(
      await readFile(join(stateDir, "minimax-resets.json"), "utf8"),
    ) as State;
    expect(state.seen["old-confirmed:confirmed"]).toBeDefined();
    expect(state.seen["active-upcoming:announced"]).toBeDefined();
  });

  test("preserves old etag when delivery fails or budget overflows", async () => {
    const stateDir = await makeTempDir();
    const provider = resolveProviders("claude")[0]!;
    const config = parseConfig(["--providers", "claude", "--state-dir", stateDir], {});

    // First initialize
    await processProvider(provider, config, {
      remainingBudget: 10,
      delayMs: 0,
      fetcher: async () => ({
        notModified: false,
        etag: 'W/"old-etag"',
        data: { count: 0, events: [] },
      }),
      deliverFn: async () => true,
    });

    // Next run: 2 events arrive, budget is 1 -> 1 sent, 1 overflow -> old etag must be kept
    const res = await processProvider(provider, config, {
      remainingBudget: 1,
      delayMs: 0,
      fetcher: async () => ({
        notModified: false,
        etag: 'W/"new-etag"',
        data: {
          count: 2,
          events: [
            { id: "ev-1", status: "confirmed", updatedAt: "2026-12-23T08:00:00Z" },
            { id: "ev-2", status: "confirmed", updatedAt: "2026-12-23T08:05:00Z" },
          ],
        },
      }),
      deliverFn: async () => true,
    });

    expect(res).toMatchObject({ sent: 1, overflow: 1, failures: 0 });
    const state = JSON.parse(
      await readFile(join(stateDir, "claude-resets.json"), "utf8"),
    ) as State;
    expect(state.etag).toBe('W/"old-etag"');
    expect(state.seen["ev-1:confirmed"]).toBeDefined();
    expect(state.seen["ev-2:confirmed"]).toBeUndefined();
  });
});

describe("fetchResets", () => {
  test("retries transient 522 / 5xx responses and succeeds when upstream recovers", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl = (async () => {
      calls++;
      if (calls <= 2) {
        return new Response("", { status: 522 });
      }
      return new Response(JSON.stringify({ count: 0, events: [] }), {
        status: 200,
        headers: { etag: 'W/"ok-after-522"' },
      });
    }) as unknown as typeof fetch;

    const result = await fetchResets(
      "https://aihot.news/api/v1/antigravity-resets/recent",
      null,
      "test-agent",
      "test",
      {
        fetchImpl,
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        backoffMs: [2_000, 5_000, 10_000],
      },
    );

    expect(calls).toBe(3);
    expect(sleeps).toEqual([2_000, 5_000]);
    expect(result).toEqual({
      notModified: false,
      data: { count: 0, events: [] },
      etag: 'W/"ok-after-522"',
    });
  });

  test("throws after exhausting retries on persistent 522", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl = (async () => {
      calls++;
      return new Response("", { status: 522 });
    }) as unknown as typeof fetch;

    await expect(
      fetchResets(
        "https://aihot.news/api/v1/antigravity-resets/recent",
        null,
        "test-agent",
        "test",
        {
          fetchImpl,
          maxAttempts: 4,
          sleepFn: async (ms) => {
            sleeps.push(ms);
          },
          backoffMs: [2_000, 5_000, 10_000],
        },
      ),
    ).rejects.toThrow(/AIHOT API 522/);

    expect(calls).toBe(4);
    expect(sleeps).toEqual([2_000, 5_000, 10_000]);
  });

  test("retries transient network / timeout errors", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) {
        throw new DOMException("The operation timed out", "TimeoutError");
      }
      return new Response(null, { status: 304 });
    }) as unknown as typeof fetch;

    const result = await fetchResets(
      "https://aihot.news/api/v1/codex-resets/recent",
      'W/"prev"',
      "test-agent",
      "test",
      {
        fetchImpl,
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      },
    );

    expect(calls).toBe(2);
    expect(sleeps).toEqual([2_000]);
    expect(result).toEqual({ notModified: true });
  });

  test("honours Retry-After on 429 and does not retry 566/567 or 404", async () => {
    let calls429 = 0;
    const sleeps: number[] = [];
    const fetch429 = (async () => {
      calls429++;
      if (calls429 === 1) {
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "7" },
        });
      }
      return new Response(JSON.stringify({ count: 0, events: [] }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    await fetchResets("https://example.test/api", null, "test-agent", "test", {
      fetchImpl: fetch429,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(calls429).toBe(2);
    expect(sleeps).toEqual([7_000]);

    for (const status of [404, 566, 567]) {
      let calls = 0;
      const fetchFatal = (async () => {
        calls++;
        return new Response("blocked", { status });
      }) as unknown as typeof fetch;

      await expect(
        fetchResets("https://example.test/api", null, "test-agent", "test", {
          fetchImpl: fetchFatal,
          sleepFn: async () => {},
        }),
      ).rejects.toThrow(new RegExp(`AIHOT API ${status}`));
      expect(calls).toBe(1);
    }
  });
});
