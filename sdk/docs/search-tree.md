# SDK 搜索树

搜索树让同一项目的 Agent 共享计划、认领状态、实验结果和证据。创建项目时在 `workflow` 中提供 `searchTree` 即启用，省略则关闭。创建后不能启停或替换根节点。Agent 上下文会带上搜索树信息，后续按变化更新。Agent 用 MCP 工具 `search_tree` 读写，SDK 和 CLI 代表用户操作。

## 在 Workflow JSON 中初始化

下面是可合入 Workflow 的字段。新配置使用 `nodes`，根节点的 ID 固定为 `root`。

```json
{
  "searchTree": {
    "root": { "name": "比较延迟与准确率" },
    "nodes": [
      { "id": "baseline", "parentId": "root", "name": "基线", "required": true },
      {
        "id": "cache", "parentId": "baseline", "name": "复用缓存",
        "hypothesis": "缓存可降低重复请求的耗时",
        "method": "比较相同请求集的 P95 延迟",
        "parameters": { "cacheSize": 128 }, "origin": "suggested"
      },
      { "id": "check", "parentId": "root", "name": "独立复核", "reviewOf": "cache" }
    ]
  }
}
```

- `root.name` 必填。`root.description` 和 `root.inputFiles` 可选。文件名使用项目初始材料中的相对路径。省略 `nodes` 会得到空数组。
- 每个节点需要 `id`、`parentId`、`name`。ID 必须唯一，父节点必须存在，不能成环。可省略 `kind`，运行时统一保存为 `"node"`。
- 可选的计划字段有 `description`、`goal`、`hypothesis`、`method`、`change`、`parameters`、`conditions`、`source` 和 `reviewOf`。独立复核用 `reviewOf` 指向另一个已有节点。同一实验的重复测量可以在同一节点追加证据。
- 初始化时可用 `origin` 标明 `user` 或 `suggested`，用 `required: true` 保护用户要求的范围。初始计划不能填入认领人、执行状态或实验结果。搜索树不会自动派发任务、执行实验或阻塞工作流完成，Main 结合要求和证据决定是否结束。
- 旧版 `directions` 仍可读取，不能与 `nodes` 同时填写。历史 `direction` 和 `candidate` 读取为统一节点。原有 Git 历史与证据保留。

## 查询与更新

`(await run.snapshot()).searchTree` 是初始化配置。查看当前节点和认领人用 `await run.searchTree({ operation: "overview" })`。CLI 的 `scievolve run search-tree PROJECT_ID request.json` 读取相同的单个 JSON 请求，使用本地 SDK，无需启动 Web。

| operation | 请求参数 | 返回内容 |
| --- | --- | --- |
| `overview` | 可选 `revision` | 版本、根和精简节点列表。含负责人、状态、保护或剪枝信息 |
| `node` | `nodeId`，可选 `revision` | 一个节点的详情 |
| `subtree` | `nodeId`，可选 `revision` | 指定子树。在根上查询可看全部节点 |
| `history` | `limit` 默认 20，范围 1–100。下一页将 `nextBefore` 传给 `before` | 更新记录和版本 |
| `input` | `path` | 初始输入快照，含 SHA-256 与 base64 内容 |

下面的 JavaScript 示例用当前版本新增一个计划。这里的 `run` 由 `sdk.start()` 或 `sdk.getRun()` 返回。

```js
import { randomUUID } from "node:crypto";
import { SearchTreeRequestError } from "@scienceevolve/sdk";

const { revision } = await run.searchTree({ operation: "overview" });
const request = {
  operation: "put", expectedRevision: revision, requestId: randomUUID(),
  node: { id: "batch", parentId: "baseline", name: "比较不同批大小" }
};
try {
  const saved = await run.searchTree(request);
  console.log(saved.revision, saved.tree.update);
} catch (error) {
  if (error instanceof SearchTreeRequestError && error.status === 409) {
    console.log("先核对最新状态", await run.searchTree({ operation: "overview" }));
  }
  throw error;
}
```

每次写入都要提供读到的 `expectedRevision`（40 位元数据提交 SHA）和唯一的 `requestId`，保留值 `initialize` 不能用于新请求。相同身份重放完全相同的请求会返回原成功回执。遇到冲突先重新读取，再决定是否发起新的写入。已成功的请求改了内容就必须更换 ID。

SDK 以 `SearchTreeRequestError.status` 区分业务错误。400 表示操作参数或状态不合法，403 表示无权执行，404 表示找不到目标，409 表示版本、占用或其他状态冲突，413 表示超出容量限制。JSON 格式和字段校验错误还可能在操作前抛出，请保留通用错误处理。

## 权限和执行流程

| 操作 | 调用者及约束 |
| --- | --- |
| `put` | 用户和 Agent 均可新增计划。已有节点仅用户能用它改名、描述或父节点，不能覆盖证据 |
| `claim` | 仅运行中的 Agent 可按 `nodeId` 认领，或传入新的 `node` 一次创建并认领。成功后再展开探索 |
| `record` | 仅持有认领的执行可提交 `nodeId` 和 `progress`。成功须有 `evidence`，失败须填 `execution.details`。终态自动释放认领 |
| `annotate` | 用户或 Agent 提供 `nodeId`、`reason` 和 `action`，可选 `note`、`evaluation` 或 `suggest_prune` |
| `prune`、`restore`、`move` | 用户或 Main 提供 `nodeId` 和 `reason`。移动另填 `parentId`。剪枝前要先解除分支内的必做保护，恢复时选实际被剪枝的祖先 |
| `release`、`reassign` | 认领者可归还任务。用户或 Main 可释放、重新指派，需提供 `nodeId` 和 `reason`，指派另填 `agentId`。强制接管已有认领前必须确认原执行已停止 |
| `protect`、`delete` | 仅用户可操作。保护或解除保护要传入 `nodeId`、`required`、`reason`。删除需提供 `nodeId`，目标不能仍有认领、指派、子节点或复核引用 |

SDK 和 CLI 不能替 Agent 认领或回填实验。Agent 可通过 `progress.execution.status` 报告 `running`、`succeeded` 或 `failed`，通过 `progress.result`、`progress.evidence`、`progress.evaluation` 记录结果。若引用业务提交，使用 `progress.version` 的 `status: "committed"` 和 `commit` 字段，系统会校验真实的业务提交。

## 存储与容量

Git 开启时复用项目平台裸仓库，关闭时在项目数据目录创建 `search-tree.git`。元数据独立保存在 `refs/heads/metadata/search-tree`，引用的业务提交保存在 `refs/scienceevolve/search-tree/versions/`。查询不产生提交，删除保留历史，不自动推送到远端。初始材料快照与后续工作区改动相互独立。

初始计划最多 2,000 个节点。运行中最多 10,000 个节点，元数据上限 4 MiB。最多引用 1,000 个初始文件，每个不超过 10 MiB，合计不超过 200 MiB，禁止链接和越界路径。
