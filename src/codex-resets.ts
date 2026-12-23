/**
 * 向后兼容入口：保留 `bun run src/codex-resets.ts` 调用方式，
 * 实际转发到支持多监控源的 `src/resets.ts`。
 */
import { runCli } from "./resets.ts";

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(`[resets] fatal: ${String(err)}`);
    process.exitCode = 1;
  });
}
