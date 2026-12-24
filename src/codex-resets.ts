/**
 * 向后兼容入口：保留 `bun run src/codex-resets.ts` / `node src/codex-resets.ts` 调用方式，
 * 实际转发到支持多监控源的 `src/resets.ts`。
 */
import { isMainModule, runCli } from "./resets.ts";

if (isMainModule(import.meta.url)) {
  runCli().catch((err) => {
    console.error(`[resets] fatal: ${String(err)}`);
    process.exitCode = 1;
  });
}
