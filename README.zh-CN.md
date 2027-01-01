# pi-resident-slim

[English](README.md) | 简体中文

缩小 Pi 的常驻面：内置文档指引与低频可选工具不进入普通请求，Godot 项目会过滤与项目无关的 skill，同时减少常见的工具输出浪费。

## 功能

- 按需提供文档指引：普通请求中移除 Pi 的内置文档指引。`/pi <request>` 在 `message_end` 时把当前宿主渲染的原生 Pi 文档指引一次性写入该用户消息（`<pi_docs>` 内），由 Pi 持久化进 transcript，供该次运行的工具轮次使用，后续轮次看到的是同一条历史消息。系统提示词前缀保持不变，普通用户消息不会获得指引；自定义或项目文档以及代码块中的示例会保留；强制提示词会在发送前清理。
- 延迟加载可选工具：首次启动或 `new_session` 时，从 active 工具列表移除 `mcp`、`web_access`，以及 `ctx_batch`、`ctx_batch_execute`、`ctx_execute_file`、`ctx_fetch_and_index`、`ctx_index`、`ctx_resume`、`ctx_stats`、`ctx_doctor`、`ctx_upgrade`、`ctx_purge`、`ctx_insight`；恢复、分支与 reload 时，保留 transcript 声明为 active 的可选工具，裁剪未声明的可选工具。`ctx_execute` 与 `ctx_search` 保持 active。显式传入 `--tools` 会关闭这次裁剪。
- 按需加载器：注册 `load_tools`，按工具名或子串把匹配且可用的可选工具加入 active 列表。它只覆盖上一项列出的可选工具集（如 `ctx_stats`），不包含 `grep`、`find`、`ls`。加载后的工具在本次会话余下时间保持 active；其他扩展（如 `tool-curfew` 对 `ctx_stats`）的后续裁剪仍会生效。
- 原生工具发现：使用 Pi 内置工具定义，以 `deferred` exposure 注册 `grep`、`find`、`ls`，三项工具的 schema 不进入直接工具声明，直到 Pi 原生的 `tool_search` 找到并激活它们。`load_tools` 既不列出也不加载这三项。激活后它们直接声明，保留原有 schema 与执行器；后续回合、恢复与会话分支中的激活状态遵循 Pi 原生的 active 工具状态语义。空查询、无匹配、重复查询和未注册查询维持 Pi 原生处理，不会激活其他工具。
- Codemode：启用 Pi 的 `codemode` 后，脚本只能调用 `grep`、`find`、`ls`；脚本调用其他任何工具（包括已激活或动态注册的工具）都会在执行前被拒绝并返回错误，被拒绝工具的执行器不会运行。三项工具在 `tool_search` 激活直调前即可从脚本调用，并保留原有 schema 与结果处理：被允许的 `grep` 调用仍执行输出规范化、宽结果上限与多文件轮转。发往模型的 `codemode` 工具描述会改写为：脚本只能调用 `grep`、`find`、`ls`，`read`、`bash` 和其他正常工具应在脚本外调用；已有脚本名称和签名时可直接调用，`return await api(...)` 用于查询缺失的 API 信息；其他工具的描述不变。
- Godot skill 过滤：在 Godot 项目中，于构建提示词前移除配置指定的 skill 名称。配置位于 agent 级而非项目级；仅当当前目录或向上到最近 `.git` 边界之前存在 `project.godot` 时执行过滤。
- 紧凑 skill 列表：至少有四个可见 skill 且紧凑形式更短时，用按组排列的名称和完整描述替换 Pi 的冗长 XML 列表。常规的 `<root>/<name>/SKILL.md` 路径按 root 分组，其他路径保持显式列出。`alwaysSkills` 中的技能保留完整描述文本（CRLF 统一为 LF），其余仍按单行紧凑格式。渲染逐字节确定：稳定排序并带平局键、换行统一，且单个条目的格式不受目录遍历顺序、mtime 或无关条目的影响。压缩结果直接写入 Pi 的结构化 `skills` section，因此 Pi 的 `appendSystemPrompt` / `contextFiles` 合并顺序不会把它回滚成冗长版本。以下情况跳过压缩：Codex transport、强制提示词、自定义提示词已包含 `<available_skills>`、其他扩展已占用 `skills` section、没有 sections 对象，或没有可读取 skill 的工具。
- 批量引导：当所选工具（默认选择同时包含两者）包含 `read` 或 `bash` 时添加结构化 `tool_batching` section，除非使用了强制提示词或该 section 已被占用。独立的只读探索批量发出；有依赖的调用和写操作保持顺序；小范围修改优先使用 edit，而不是整文件写入。
- 宽输出守卫：当 bash 命令的输出很可能超过 context-mode 固定的 4,096 字节切点时，在执行前拦截，包括过宽的 `sed`/`awk` 范围、整文件 `cat` 类读取、超过 80 行或 4,096 字节的 `head`/`tail`，以及未传行数上限（`--head-lines`、`--tail-lines`、`--max-lines` 或 `-m`）或上限超过 80 行的 `rtk read`。拦截原因会引导改用更窄的 `read` 或 `ctx_execute`。重定向标准输出、末尾带限制性过滤命令，或可 `stat` 的输入文件不受拦截：单文件精确输出（无参数的 `cat`/`tac`、不带 `--verbose` 的 `head`/`tail`、静默 `sed -n`、默认 `rtk read`）上限 4,096 字节，带转换或跨文件命令合计低于 3,500 字节；显式、类似文件路径的不存在目标按短错误处理，不当作大输出拦截。
- 命令输出规范化：单文本 `bash`、`grep` 与 `ctx_execute` 结果做无损规范化：去除 ANSI 转义、进度行只保留最终状态、相邻重复行折叠为 `line (Nx)`、grep 风格上下文行统一为 `path:line: text`。不像 grep 行的混合输出保持原样；`read` 结果从不规范化。
- 宽结果上限：对超过 4,096 字节的单文本 `read` 结果，将内容截到最多 3,800 字节，保留带行号的头尾片段和续读提示。成功的 `read` 结果偏重头部；失败结果采用尾部优先的 25/75 头尾预算，以保留位于末尾的诊断信息。`ctx_execute` 结果从不截断，也不写临时文件，只做命令输出规范化后原样返回。多块和图片结果原样通过。
- 多文件 grep 轮转：当 `grep` 结果跨多个文件且发生截断（触达工具上限/截断标记，或超过 4,096 字节守卫触发）时，按文件分组后在同样的 3,800 字节上限内轮流保留命中（每轮每文件取一条），避免后面的文件被整段挤掉。命中保持既有的 `path:line: text` 格式，超预算时提示省略了多少文件和行。未截断结果、单文件结果和非 grep 工具保持原样；`read` 输出不变。

## 安装

从 npm 安装：

```bash
pi install npm:@shawn-svan/pi-resident-slim
```

或从 GitHub 安装：

```bash
pi install git:github.com/SHAWNSVAN/pi-resident-slim
```

只使用其中一个来源，且不要保留其他注册 `/pi` 命令的插件。

## 要求

- Pi `>=1.12.0`（`@earendil-works/pi-coding-agent`）。本文描述的原生发现与 codemode 行为已按 Pi 1.12.0 验证。
- Node.js `>=20.6.0`
- 没有其他注册冲突 `/pi` 命令的插件

## 用法

- 运行普通请求时，提示词中不含 Pi 的内置文档指引。
- 运行 `/pi <request>`，为该次请求附加 Pi 的文档指引：

```text
/pi explain how extensions are structured
```

`/pi` 需要非空请求，且 agent 必须处于空闲状态；否则会拒绝发送。实际附带指引时，transcript 会为该次运行记录一条 `pi-docs` 标记。

- 模型需要某个延迟加载的可选工具时，调用 `load_tools` 并传入工具名或子串，例如 `ctx_stats`。只会加入该可选工具集中可用且匹配的工具；`grep`、`find`、`ls` 不在其中。`ctx_stats` 无法通过 `tool_search` 发现，仍受现有 `tool-curfew` 裁剪影响；即使处于 active 状态，在 `codemode` 脚本中仍会被拒绝。
- `grep`、`find`、`ls` 由 Pi 原生的 `tool_search` 按需激活为直接调用工具。

## 配置

skill 过滤与 skill 列表渲染读取 `<agent-dir>/pi-docs-slim/config.json`。`<agent-dir>` 默认为 `~/.pi/agent`，并遵循 `PI_CODING_AGENT_DIR`。当前配置路径仍使用 `pi-docs-slim` 目录名；配置在本次会话首次运行时加载一次（非 Godot 项目也会加载），不读取项目内的配置文件。

```json
{
  "filteredSkills": ["modern-web-guidance", "chrome-extensions"],
  "alwaysSkills": ["behavior-rule-skill"]
}
```

- 文件缺失或无效时，`filteredSkills` 默认为 `modern-web-guidance` 与 `chrome-extensions`，`alwaysSkills` 默认为空。
- 空数组会关闭过滤（`{"filteredSkills": []}`），或让所有技能维持现有紧凑渲染（`{"alwaysSkills": []}`）。
- `alwaysSkills` 保留这些技能的完整描述格式，其余可见技能使用单行紧凑形式。两个字段分别校验，一个列表无效不会丢弃另一个。
- `filteredSkills` 仅在 Godot 项目中生效；`alwaysSkills` 对所有项目生效。

## 上游与本 fork 的改动

上游链：[robzolkos/pi-slim](https://github.com/robzolkos/pi-slim) → [kunkun9527/pi-docs-slim](https://github.com/kunkun9527/pi-docs-slim) → [SHAWNSVAN/pi-resident-slim](https://github.com/SHAWNSVAN/pi-resident-slim)。

本 fork 保留该上游链的内置文档移除与 `/pi` 命令，并结合功能一节列出的常驻面裁剪与工具输出保护。紧凑 skill 列表格式借鉴 [pi-cache-optimizer](https://github.com/jiangge/pi-cache-optimizer)（MIT）。

## 开发

运行标准测试套件：

```bash
npm test
# 或
npm run check
```

该套件覆盖 integration gate、skill 列表压缩、宽输出守卫以及批量与结果上限行为。缺少全局 Pi `>=1.12.0` 或受支持的 `pi-context-view`（`0.6.0` 或 `0.8.x`–`0.10.x`）时，集成测试会跳过。

对真实 Pi 二进制运行端到端检查：

```bash
node tests/host-e2e.mjs <pi-binary> [extra pi args...]
```

## 许可证

MIT。见 [LICENSE](LICENSE)。原版 pi-slim © Rob Zolkos；lean fork © kunkun9527；skill 列表格式借鉴 pi-cache-optimizer © jiangge。
