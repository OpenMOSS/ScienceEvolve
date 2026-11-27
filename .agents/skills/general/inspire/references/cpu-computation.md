# CPU 计算作业操作说明

已有计算命令、需要拿到结果文件时，使用 HPC 在创建作业时提交程序。需要交互调试时，再按下方 Notebook 步骤建立连接。

## 选择资源

通过 `sii_command` 查询 `account check`、`project detail 具有能动性的科学大模型`。在同一个 Workspace 查询 `hpc quota --workspace CPU资源空间`、`resources availability --workspace CPU资源空间 --include-cpu` 和 `image list --workspace CPU资源空间 --source official --keyword slurm`。从同一行选择计算组和规格，核对镜像可用。组的可用 CPU 是汇总值，最终能否排到节点看作业事件。

## 提交一个可验收的小计算

下面计算 1 到 10000 的平方和。示例使用实际跑通的单节点、4 核、16 GiB 规格和 Slurm 镜像；每次提交前按当时的查询结果选参数。

在当前 Agent 的共享工作区建一个本次运行专用的目录。把示例中的 `RUN_NAME` 换成这次的唯一作业名和请求标识，把 `RESULT_PATH` 换成该目录内尚不存在的结果文件绝对路径。入口命令中的两个参数按远端 Shell 规则引用，路径可用 `shlex.quote` 生成。从运行环境取得共享工作区路径，不把账号名拼成路径。

```json
{
  "request_id": "RUN_NAME",
  "args": [
    "hpc", "create", "--name", "RUN_NAME",
    "--workspace", "CPU资源空间", "--project", "具有能动性的科学大模型",
    "--group", "CPU资源-2", "--quota", "0,4,16",
    "--image", "slurm-gromacs:0.1.1-alpha.1", "--image-type", "SOURCE_OFFICIAL",
    "--instance-count", "1", "--number-of-tasks", "1",
    "--cpus-per-task", "1", "--memory-per-cpu", "1", "--max-time", "0.25",
    "--entrypoint", "srun python3 -c 'import json,socket,sys; n=10000; s=sum(i*i for i in range(1,n+1)); assert s==n*(n+1)*(2*n+1)//6; r=dict(run=sys.argv[1],host=socket.gethostname(),n=n,sum_squares=s); print(json.dumps(r),flush=True); f=open(sys.argv[2],\"x\"); json.dump(r,f); f.close()' RUN_NAME RESULT_PATH"
  ]
}
```

1. 预检时给上面已经替换好的 `args` 末尾加上 `--dry-run`，传给 `sii_command`。核对返回的项目、计算组、镜像、Slurm 任务数、命令和时限。示例中 `--max-time 0.25` 的单位是小时，即 15 分钟。 CLI 可能在返回值中将路径显示为 `<redacted>`；保留原始参数数组用于正式提交。
2. 正式提交时去掉 `--dry-run`，将完整 JSON 交给 `sii_submit_experiment` 一次，保留返回的实验 ID。直接使用 CLI 时，以上 `args` 是同一个 `inspire` 命令的参数，整个入口程序作为 `--entrypoint` 的一个参数传入。两种入口择一提交。
3. 由 MCP 监测，需要等待时用 `sii_defer_task` 保留原任务。遇到长时间 `QUEUEING`，用 `hpc events RUN_NAME --workspace CPU资源空间 --tail 10` 查看原因。若事件持续报告容量不足，且决定改组，先停止原测试作业并用 `hpc status` 确认终态，再为新提交分配新名字和请求标识。提交响应丢失时先按原名和原请求核对，防止重复占用。
4. 验收时用 `hpc status RUN_NAME --workspace CPU资源空间` 确认 `SUCCEEDED` 和本例的 `steps=1/1`。从共享目录读回 JSON，核对 `run` 等于本次作业名、`host` 是计算容器、`sum_squares` 等于 `333383335000`。缺文件时查作业日志、程序退出状态和共享盘挂载，保留真实缺项。保存所需证据后清理本次测试资源。

## 交互式 Notebook

创建前先准备好计算命令、结果路径和连接材料。需要限时运行时，用当前 CLI 的 `notebook create --help` 核对 `--auto-stop-after MINUTES`，按连接、计算和读回结果需要的时间设置。单独的 `--auto-stop` 表示申请空闲回收；Workspace 的回收规则用 `resources policy --workspace CPU资源空间` 查看。仅凭历史事件里的 `timedShutdown` 无法确定触发者。

在本次 1 核、4 GiB 的 CPU Notebook 上，设置 `--auto-stop-after 15` 后读到了 `RUNNING` 和约 15 分钟的剩余时间。收到 `resource_ready` 后按 [Notebook 连接说明](notebook.md) 操作。对支持 SSH 的实例，先用服务账号准备的公钥运行 `notebook connection refresh NAME --workspace CPU资源空间 --pubkey 公钥路径`，随后用 `notebook exec` 读回远端计算输出。程序需要异步完成通知时，先用 `sii_register_experiment` 登记本次程序和完成文件。

若连接报 `Failed to open Jupyter terminal`，记录实例名、状态及事件，保留连接错误。此时只能确认资源已启动。若只需执行批处理，可停止该测试 Notebook、确认 `STOPPED` 后改用上面的 HPC 路径。此次远端平方和通过 HPC 验证，Notebook 连接没有完成。
