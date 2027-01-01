# Resident Slim 第二批（#26、#28、#29）端到端对照

- 基线：`c8eea13aa37b98e724d06a7df779c0866cd0e791`（含 #27）
- 候选：当前 worktree 的 `extensions/lean-tools.ts`
- Pi：`/Users/svan/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent`
- 上下文查看包：`/Users/svan/1developspace/pi-extensions/.tmp/bug-patrol-intake/audit-wfarmeeb/view-010/package`
- 对照脚本：`experiments/resident-slim-batch2/compare.mjs`（同条件实际调用 Pi 1.12.0 read/grep 工具，再经 baseline 与候选的 `tool_result` 处理器）
- 原始结果：`experiments/resident-slim-batch2/compare-result.json`

## 命令

```sh
# 全量测试（含集成套件，0 跳过）
PI_CODING_AGENT_DIR=/Users/svan/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent \
PI_CONTEXT_VIEW_DIR=/Users/svan/1developspace/pi-extensions/.tmp/bug-patrol-intake/audit-wfarmeeb/view-010/package \
npm test

# 同条件基线/候选端到端对照
PI_CODING_AGENT_DIR=/Users/svan/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent \
node experiments/resident-slim-batch2/compare.mjs
```

## 结果

| 场景 | 基线 | 候选 |
| --- | --- | --- |
| #28 普通预览单行超长 UTF-8 | 2304 字节，静默截断，提示 `read offset=2`，续读报 `Offset 2 is beyond end of file` | 3284 字节，明确单行截断与 bash 行余文提示，4 段续读还原原文，每段 ≤3800 字节 |
| #28 Pi 原生 read 已截断（60 KiB 单行） | 原样返回 120 字节上限提示，提示命令 `head -c 51200` 被宽输出守卫拦截 | 248 字节，给出受预算约束的行余文续读命令，22 段还原原文，每段 ≤3800 字节 |
| #28 `file:` URL + 含空格文件名 | — | 普通预览与原生上限场景均解析为本地带引号路径，3/22 段续读还原原文 |
| #27 原有跨行分页 | 3 页，逐行还原一致 | 3 页，逐行还原一致 |
| #29 单文件 grep 大输出 | 28583 字节，未截断 | 3749 字节，保留首行与省略标记 |
| #29 多文件/grep 诊断（读取失败与 limit 提示） | 诊断保留但输出 26572 字节 | 3739 字节，读取失败与 limit 提示均保留 |
| #26 显式上下文（Pi grep `context:1` 大输出） | 3761 字节，上下文行 0 | 3796 字节，上下文行 68 |
| #26 bash `grep -n -A/-B/-C 1` | -A 0 / -B 0 / -C 0 条上下文 | -A 1 / -B 1 / -C 2 条上下文 |
