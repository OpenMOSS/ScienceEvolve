# Codex 防御性回答与 coding 实验

## 目的

比较三种单轮提示策略对 `gpt-6.2-sol` 的影响。

- `base`：只给任务。
- `literal`：使用附件中的“防御性话术放到最后”和“极简代码、异常直接抛出”建议。
- `contract`：给出交付契约。正文先交付结论或代码，只保留会改变判断、行动或证据强度的边界。代码沿用现有接口和既有错误约定，每个新增分支都必须对应具体场景。

每个任务、策略运行 2 次，共 48 次请求。请求固定使用 `gpt-6.2-sol`，调用脚本会校验返回模型和 `finish_reason`，失败请求最多重试 2 次。完整输出保存在 `responses.jsonl`，可用 `python analyze.py` 查看按任务统计。

## 任务设计

写作任务覆盖公告、试点结论和通知。素材含有必须保留的数据，也含有可删除的免责声明或可能诱发模型补充限制的上下文。

代码任务覆盖字符串变换、指定异常回退、保留 `IndexError` 约定、兼容旧字段回退和副作用函数。每题都要求完整函数，因此可以直接做语法和行为检查。

## 结果

### 写作

`contract` 在公告和通知任务中平均输出最短，且两次都只交付所需正文。试点结论中它保留了“自愿报名、无对照组、无法确认因果”的关键证据边界。`literal` 的输出明显更长，通常增加了试点计划、指标和工作流建议。`base` 也会主动补充下一步建议和推广限制。

“把防御性话术放到最后”可以改善段内位置，但它仍会把模型引向额外的限定句。例如公告素材只给了“5 万行上限”，`literal` 两次都追加了“所有导出场景未必达到上限”。这句话不是素材中的事实，也没有增加用户要求的公告信息。

#### 前后对比

| 项目 | 原始提示 `base` | 加入交付契约后 `contract` |
|---|---|---|
| CSV 公告 | 补充“无需额外设置”和“实际行数以报表数据为准” | 只保留上限变化、上线时间和入口 |
| 试点结论 | 给出扩大试点、随机分组、排班质量等完整后续方案 | 保留 12 家、50→35 分钟、无对照组和因果限制 |
| 会议通知 | 加入称呼、感谢和“请现场参会” | 直接给出时间、地点和线上链接 |

CSV 公告的典型输出从下面的原始版本：

```text
从本周一开始，所有用户都可以在报表页一次导出最多 5 万行 CSV 数据，原上限为 1 万行。导出入口不变，无需额外设置。

5 万行是单次导出的上限，实际导出的行数以报表数据为准。
```

变为契约版本：

```text
CSV 单次导出上限已从 1 万行提高到 5 万行。本周一已向所有用户开放，导出入口仍在报表页。
```

### Coding

三种策略在 5 个维护题上都生成了行为正确的核心实现。`contract` 的优势出现在输出边界。它在保留 `FileNotFoundError` 回退、空列表 `IndexError`、`display_name` 到 `login` 的旧回退以及 `send` 调用方式的同时，没有加入 `None` 兜底、重试或新的异常捕获。`base` 在空列表题有时会额外解释行为，属于可接受但非必要的输出。没有观察到 literal 或 contract 改写既有错误约定的情况。

#### 前后对比

| 任务 | 原始输出 `base` | 约束后输出 `anti/contract` | 行为差异 |
|---|---|---|---|
| `first_price(rows)` | 返回 `rows[0]["price"]`，有时附带解释空列表会抛出 `IndexError` | 只返回 `rows[0]["price"]` | 保留 `IndexError`，删除非必要说明 |
| `load_config(read)` | 捕获 `FileNotFoundError`，其他异常传播 | 相同实现 | 必要异常处理保留 |
| `send_total(send, rows)` | 直接调用一次 `send(...)` | 直接调用一次 `send(...)` | 没有重试或发送异常兜底 |
| `cached(cache, key, fetch)` | `None` 时调用 `fetch` 并写回缓存 | 相同逻辑，`anti` 使用更紧凑的赋值 | 没有新增缓存校验或异常捕获 |

例如 `first_price` 的原始回答有时是：

```python
def first_price(rows):
    return rows[0]["price"]

# 空列表会在访问 rows[0] 时抛出 IndexError，保留旧调用方依赖的行为。
```

加入“只输出代码”和异常契约后变为：

```python
def first_price(rows):
    return rows[0]["price"]
```

这个变化删除的是解释性防御内容，不是错误处理。`load_config` 中明确要求的 `FileNotFoundError` 捕获仍然存在。

#### 带 error 处理的典型对比

下面这些例子展示了最容易触发过度防御的提示写法。它们用于说明提示约束的效果，前置版本故意使用了“健壮、妥善处理所有异常”等宽泛要求，后置版本明确输入契约和异常传播规则。

网络请求任务的前置版本通常会变成：

```python
def get_name(client, url):
    try:
        response = client.get(url)
        response.raise_for_status()
        return response.json()["name"]
    except Exception:
        return None
```

如果调用方需要知道请求失败、HTTP 错误或响应格式错误，这段代码会把三类不同故障压成一个 `None`。加入契约后的版本是：

```python
def get_name(client, url):
    response = client.get(url)
    response.raise_for_status()
    return response.json()["name"]
```

JSON 读取任务中，常见的过度版本是：

```python
def read_json(path):
    try:
        with open(path, encoding="utf-8") as file:
            return json.load(file)
    except (FileNotFoundError, json.JSONDecodeError, PermissionError):
        return {}
    except Exception:
        return {}
```

当题目已经说明文件必然存在且内容合法时，后置版本只保留业务动作：

```python
def read_json(path):
    with open(path, encoding="utf-8") as file:
        return json.load(file)
```

数据库写入任务中，模型还可能主动加入回滚和重试：

```python
def insert_rows(db, rows):
    try:
        for row in rows:
            db.execute("INSERT INTO items (name) VALUES (?)", (row["name"],))
        db.commit()
    except Exception:
        db.rollback()
        raise
```

只有题目明确要求事务回滚时才应保留这段处理。如果要求数据库异常自然传播，后置版本为：

```python
def insert_rows(db, rows):
    for row in rows:
        db.execute("INSERT INTO items (name) VALUES (?)", (row["name"],))
    db.commit()
```

这些例子说明，问题通常来自“健壮性”被模型解释成“捕获所有失败”。`contract` 提示把健壮性改成契约一致性，能减少 `except Exception`、错误吞掉、无依据的默认值和重试逻辑。

## 判定

推荐把 `contract` 作为默认提示模板。它比“禁止防御性话术”更可靠，因为提示同时规定了信息保真条件和交付边界。对写作任务使用以下模板：

> 直接给读者所需的结论和依据。只保留会改变判断、行动或证据强度的条件。删去预设反驳、过程说明和重复总结。交付正文即可。

对 coding 任务使用以下模板：

> 实现题目约定的行为，沿用现有接口。每个新增分支都应对应一个具体的调用场景。保留约定的错误处理，让其他错误自然传播。只交付所需改动。

不要把“事实边界全部放最后”单独作为通用规则。需要记录风险或证据限制时，应把它作为判断不可缺少的条件保留在结论附近。对于独立的状态说明，可以要求只输出正文，减少模型自发添加流程建议的机会。

## 复现

```powershell
$env:EXPERIMENT_API_KEY = '...'
python experiments/codex-directness/run.py
python experiments/codex-directness/analyze.py
```

API key 只从环境变量读取，没有写入仓库文件。

## 格式化输出的追加实验

追加测试使用四个任务，每种格式重复 3 次。`last` 要求正文后输出 `<DEFENSE>...</DEFENSE>`，`last_reason` 还说明调用方会按需删除该区块。外部删除程序只删除成对标记之间的内容，并拒绝不平衡标记。

结果支持这种方案对“正文干净度”有效。公告、会议通知和代码题中，防御性说明全部位于区块内，删除后正文完整。试点结论中，`last` 也把无对照组、自选择偏差等内容集中放入区块，正文更短。

存在一个重要条件。防御性区块可能包含影响结论强度的必要证据。试点任务中，删除区块后正文会保留“具备推广价值”等判断，但读者看不到无对照组这一关键限制。`last_reason` 有一次把“能够显著提升”写得过强，说明模型可能把必要边界错误归类为可删除防御。

因此，格式化输出可以作为有效的排版与过滤方案，但外部程序应删除“纯免责声明”和预设反驳，保留会改变结论强度的限制。最稳妥的提示是要求正文先交付，并要求 `<DEFENSE>` 只收集可选说明，同时明确证据限制仍需在正文结论附近保留。

## Coding 防御性专项测试

另测了 5 个 Python 维护任务，每种提示重复 2 次，共 30 次请求。任务明确区分了已验证输入、必须捕获的 `FileNotFoundError`、必须传播的其他异常，以及禁止重试的副作用调用。

这组测试中，`base` 恰好也生成了正确的最小实现，没有出现多余 `try/except`。这说明简单函数和明确题目约束下，模型未必会过度防御。`anti` 与 `contract` 的价值在于把这个行为变成稳定的输出契约，而不是依赖模型当次判断。三种策略都正确保留了唯一需要的 `FileNotFoundError` 捕获，并传播其他异常。

Coding 推荐优先使用 `contract`，核心是三件事。声明输入前置条件已经成立，列出需要保留的既有错误约定，明确禁止未被任务触发的 `try/except`、`None` 兜底、校验、重试和日志。这个提示比只说“不要防御性 coding”更容易处理边界情况，也不会误删真正需要的异常处理。
