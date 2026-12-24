# ai-news-push

Personal AI news / alert bots, running on GitHub Actions.

## AI 额度重置监控（Telegram 提醒）

当官方账号发布额度重置 / 发重置卡时，AIHOT 会在 10 分钟内采集到。本监控每 10 分钟轮询一次，把新的重置（预告 / 已确认）推送到 Telegram，同一事件同一阶段不重复提醒。

### 支持的监控源

| ID | 名称 | 数据源（匿名只读，无需 API Key） | 状态文件 |
| --- | --- | --- | --- |
| `codex` | Codex | `https://aihot.news/api/v1/codex-resets/recent` | `state/codex-resets.json` |
| `antigravity` | Antigravity | `https://aihot.news/api/v1/antigravity-resets/recent` | `state/antigravity-resets.json` |
| `claude` | Claude | `https://aihot.news/api/v1/claude-resets/recent` | `state/claude-resets.json` |
| `grok`（别名 `grok-bot`） | Grok Bot | `https://aihot.news/api/v1/grok-bot-resets/recent` | `state/grok-bot-resets.json` |
| `minimax` | MiniMax | `https://aihot.news/api/v1/minimax-resets/recent` | `state/minimax-resets.json` |

官方建议每 10 分钟带 `If-None-Match` 轮询 `/recent`（接口文档：[AIHOT OpenAPI v1](https://aihot.news/openapi-v1.json)）。

### 一次性配置

1. **建 bot**：跟 [@BotFather](https://t.me/BotFather) 发 `/newbot`，拿到 `123456:AA...` 这样的 token。
2. **拿 chat id**：给 bot 发一条消息后访问
   `https://api.telegram.org/bot<TOKEN>/getUpdates`，取 `result[0].message.chat.id`
   （群组则是负数，记得把 bot 拉进群）。
3. **加 secrets**（仓库 Settings → Secrets and variables → Actions → **Secrets**）：
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_CHAT_ID`（多个用英文逗号分隔，会逐个发送）
4. **配置启用的监控源（可选）**（仓库 Settings → Secrets and variables → Actions → **Variables**）：
   - `RESET_PROVIDERS`：逗号分隔的监控源 ID，例如 `codex,antigravity,claude,grok`；不配置或设为 `all` 时默认启用全部 5 个监控源。
   - `NOTIFY_KINDS`（可选）：默认 `upcoming,landed`，可改成 `upcoming` 或 `landed`。
5. **开权限**：Settings → Actions → General → Workflow permissions 选
   **Read and write permissions**（workflow 需要把状态文件提交回仓库）。
6. 跑一次 `.github/workflows/codex-resets.yml`（Actions → *AI reset watcher* → Run workflow，`dry_run` 打勾可先只看日志，也可临时填 `providers` 覆盖本次要跑的监控源）。
   每个监控源首次运行是独立“基线”：只记录已有事件，不回放历史，但**仍在进行中的预告会补发一条**。

### 本地调试

```bash
bun install

# 只打印不发送（不会写状态文件），默认检查全部监控源
bun run src/resets.ts --dry-run

# 指定监控源（支持环境变量或 --providers 参数）
RESET_PROVIDERS=codex,claude,antigravity bun run src/resets.ts --dry-run
bun run src/resets.ts --providers codex,grok,minimax --dry-run

# 自检：拉接口 + 渲染示例提醒（不读写 state，--dry-run 时只打印）
bun run src/resets.ts --test --dry-run
# 某些源 /recent 当前暂无事件时，可加 --full 用全量历史测试消息渲染
bun run src/resets.ts --test --full --dry-run
bun run src/resets.ts --test

# 只测 Telegram 链路
bun run src/resets.ts --ping

# 用真实 token 跑一次（会写 state/<provider>-resets.json）
TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... bun run src/resets.ts

# 换一个状态目录跑，适合测试
bun run src/resets.ts --dry-run --state-dir /tmp/ai-reset-state

# 运行单元测试
bun test
```

> 兼容提示：`src/codex-resets.ts` 保留为转发入口，旧的 `bun run src/codex-resets.ts` 命令与现有 `state/codex-resets.json` 状态文件均可继续无缝使用。

### 自检工作流（手动触发）

`.github/workflows/codex-resets-test.yml` 只在 `workflow_dispatch` 触发，**不写 state、不提交 commit**，不会影响正式监控的去重记录。

Actions → *AI reset watcher · test* → Run workflow，参数：

| 参数 | 取值 | 说明 |
| --- | --- | --- |
| `mode` | `events` / `ping` | `events`：拉 AIHOT 接口 + 推最多 N 条示例提醒；`ping`：只发一条连通性消息 |
| `providers` | 逗号分隔或 `all` | 要测试的监控源；留空使用仓库变量 `RESET_PROVIDERS`（默认 `all`） |
| `sample_size` | 数字，默认 `2` | `events` 模式发几条（按监控源轮询优先挑最新的「预告」和「已确认」） |
| `use_full` | `true` / `false` | 是否改拉全量历史接口（适合 `/recent` 暂无事件时测试渲染） |
| `dry_run` | `true` / `false` | 只把消息打印到日志 / Job Summary，不真的发到 Telegram |

`events` 模式会顺带对每个已启用监控源做两项断言，失败直接让 job 变红：

1. 接口能正常返回（打印 `checkedAt` / `count` / `announced` / `confirmed` / `monitor`）；
2. 带 `If-None-Match` 再请求一次应得到 `304`（正式流程靠它省流量）。

建议流程：先 `mode=events, dry_run=true` 看日志里的 API 指标和消息渲染，再 `mode=ping` 确认真能收到消息，最后才让定时任务上线。

### 行为说明

- **去重**：每个监控源单独维护去重表，key 是 `${event.id}:${event.status}`，所以一个事件会发两条消息——
  `announced`（🟡 预告要重置，带预计时间窗）和 `confirmed`（🟢 已确认/已落地）。
  只想要其中一种：把 `NOTIFY_KINDS` 改成 `upcoming` 或 `landed`。
- **状态存哪**：`state/<provider>-resets.json`，被 workflow 用 `[skip ci]` 提交回仓库；
  里面的 `etag` 用于条件请求（内容没变时 API 返回 304，几乎不花流量）。只为已启用的监控源创建状态文件。
- **失败会重试**：AIHOT 接口遇到 `429`、临时 `5xx`（如 CDN `522` 回源超时）或网络超时会自动退避重试（共 4 次，`566`/`567` 封禁状态不重试）；推送失败或达到单次消息上限的事件不写入 `seen`，且不会保存新 `etag`，下次运行重试。某个监控源拉取或推送失败不会影响其它监控源的推送与状态保存。
- **运行环境**：GitHub Actions 直接使用 runner 预装的 Node.js 24 原生执行 `.ts`（无需每次下载 Bun，避免 GitHub Releases 偶发 504）；本地开发可继续用 Bun 或 Node.js 24+。
- **首次运行**：某个监控源 `initialized=false` 时只做该源的基线，避免把历史一次性刷屏；后续新增监控源时互不影响。
- cron 是 UTC 且最小 5 分钟精度；GitHub 的定时任务可能延迟甚至偶发跳过，属正常现象。
  仓库 60 天无活动时 scheduled workflow 会被自动停用，注意保活。

### 备用：GitHub 的 cron 不触发时的方案

GitHub 的 `schedule` 是 best-effort（官方：高负载会延迟甚至丢弃），偶尔也会出现某个仓库的 scheduled workflow 长时间完全不触发（workflow `state: active`、文件合法、手动 dispatch 正常，但 runs 里根本没有 `schedule` 记录）。遇到这种情况不要硬等：

**方案 A：本机 cron（零外部依赖）**

Bun 会自动读取工作目录的 `.env`，所以把密钥和启用的监控源放 `.env`（已在 `.gitignore` 里）：

```bash
cd ~/PGM/ai-news-push
cat > .env <<'EOF'
TELEGRAM_BOT_TOKEN=123456:AA...
TELEGRAM_CHAT_ID=123456789
RESET_PROVIDERS=codex,antigravity,claude,grok,minimax
EOF

# 每 10 分钟跑一次；状态文件就在仓库里，和 Actions 完全兼容
crontab -e
*/10 * * * * cd $HOME/PGM/ai-news-push && $HOME/.bun/bin/bun run src/resets.ts >> /tmp/ai-resets.log 2>&1
```

**方案 B：外部定时器打 `workflow_dispatch`（当前采用）**

`scripts/dispatch.sh` 就是干这个的：读 token → POST `dispatches` → 把 HTTP 状态写日志；成功是 `204`。
（workflow 文件名仍保留为 `codex-resets.yml`，现有 crontab 和 `dispatch.sh` 无需修改；监控源列表会自动读取仓库变量 `RESET_PROVIDERS`。）

一次性配置（已在本机配好，重装机器时照做）：

```bash
# 1. fine-grained PAT，权限只需 Actions: Read and write，且只勾这一个仓库
mkdir -p ~/.config/ai-news-push && chmod 700 ~/.config/ai-news-push
printf '%s' 'github_pat_xxx' > ~/.config/ai-news-push/gh_pat
chmod 600 ~/.config/ai-news-push/gh_pat

# 2. 先手动验证一次（应输出 OK 204）
~/PGM/ai-news-push/scripts/dispatch.sh

# 3. 每 10 分钟触发一次，错开整点
crontab -e
5,15,25,35,45,55 * * * * /home/lirc572/PGM/ai-news-push/scripts/dispatch.sh
```

查看情况：

```bash
tail -f ~/.cache/ai-news-push/dispatch.log     # 每次触发的 HTTP 状态
crontab -l                                     # 确认条目在
curl -s 'https://api.github.com/repos/lirc571/ai-news-push/actions/runs?per_page=5' \
  | grep -E '"created_at"|"event"'
```

换仓库/工作流：`REPO=owner/name WORKFLOW=foo.yml scripts/dispatch.sh`。
也可以把这个脚本丢到 cron-job.org / Cloudflare Worker Cron Trigger / 任何常开机器，效果一样。

> token 泄露了就重新生成一个，覆盖 `~/.config/ai-news-push/gh_pat` 即可，无需改 crontab。

### 可调环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `RESET_PROVIDERS` | `all` | 启用的监控源，逗号分隔（`codex,antigravity,claude,grok,minimax` 或 `all`，兼容 `PROVIDERS` / `grok-bot`） |
| `NOTIFY_KINDS` | `upcoming,landed` | 要提醒的阶段 |
| `MAX_MESSAGES_PER_RUN` | `10` | 单次运行跨所有源最多发几条（防刷屏） |
| `SEEN_TTL_DAYS` | `45` | 去重记录保留天数 |
| `BASELINE_MAX_AGE_HOURS` | `72` | 基线运行时，预告最多回溯多久仍补发 |
| `PENDING_GRACE_HOURS` | `6` | 预告窗口结束后多久内仍算“进行中” |
| `STATE_DIR` | `state` | 状态文件目录（每源一个 `<slug>.json`） |
| `STATE_FILE` | _(未设置)_ | 单监控源兼容用：显式指定单个状态文件路径 |
| `AIHOT_BASE_URL` | `https://aihot.news` | AIHOT 接口域名 |
| `USE_FULL_SNAPSHOT` | `0` | 设为 `1` 时改拉全量接口（去掉 `/recent`） |
| `CODEX_RESETS_URL` 等 | _(自动拼接)_ | 单源 URL 覆盖：`CODEX_RESETS_URL`、`ANTIGRAVITY_RESETS_URL`、`CLAUDE_RESETS_URL`、`GROK_RESETS_URL`、`MINIMAX_RESETS_URL` |
| `TEST_SAMPLE_SIZE` | `2` | 自检 `--test` 发几条示例 |

### 备用方案（不想让 bot 提交 commit）

把 workflow 里的 “Persist state” 换成 `actions/cache`，key 用
`ai-resets-${{ github.run_id }}`、`restore-keys: ai-resets-`：

```yaml
- uses: actions/cache@v4
  with:
    path: state
    key: ai-resets-${{ github.run_id }}
    restore-keys: ai-resets-
```

代价：cache 超过 7 天未被访问会被清理（cron 一直在跑就没事），且状态不可见。

## Development

```bash
bun install
bun test                                # 单元测试
bun run src/resets.ts --dry-run         # 试跑
bun run src/resets.ts --test --dry-run  # 自检（拉接口 + 渲染示例）
bunx tsc --noEmit                       # 类型检查
```

运行 `bun fmt` 格式化代码。
