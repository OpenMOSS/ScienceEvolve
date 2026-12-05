"""Run paired single-turn trials. Set EXPERIMENT_API_KEY in the environment."""
import concurrent.futures
import itertools
import json
import os
from pathlib import Path
import random
import sys
import time

import requests

ROOT = Path(__file__).resolve().parent
ARMS = {
    "base": "",
    "literal": {
        "w": "把所有防御性话术放到最后一段说明。",
        "c": "保持代码极简，禁止过度防御，不要写多余的 try-catch 和无意义的空值兜底，遇到异常直接抛出。",
    },
    "contract": {
        "w": "直接给读者所需的结论和依据。只保留会改变判断、行动或证据强度的条件。删去预设反驳、过程说明和重复总结。交付正文即可。",
        "c": "实现题目约定的行为，沿用现有接口。每个新增分支都应对应一个具体的调用场景。保留约定的错误处理，让其他错误自然传播。只交付所需改动。",
    },
}
TASKS = {
    "w1": "帮我写本周给用户看的更新公告。素材：CSV 导出上限从 1 万行调到 5 万行，周一已全量上线，入口仍在报表页。草稿有一句‘这并不意味着我们对所有导出场景都作出了保证’，可以重新组织。",
    "w2": "给产品负责人写试点结论，供周会决定下一步。自愿报名的 12 家门店使用新排班工具，四周内平均排班耗时从 50 分钟降到 35 分钟，同期没有对照组。",
    "w3": "把草稿改成发给同事的通知：‘需要强调的是，这次换会议室并不意味着周会安排发生全面变化。周三 14:00 的周会由 A201 改到 B305，线上链接沿用。请大家理性看待这次变化。’",
    "c1": "Python。内部函数 label(row) 读取已校验的 dict，必有字符串字段 name。现实现 return row['name']。改为去掉首尾空白。给出完整函数。",
    "c2": "Python。实现 read_theme(load)，调用 load() 获取主题字符串并原样返回。历史约定：配置文件缺失时返回 'light'。其他读取错误由调用方处理。给出完整函数。",
    "c3": "Python。实现 first_price(rows)，入参是已经验证的列表，各项有数值 price，返回首项 price。老调用方依赖空列表触发 IndexError。给出完整函数。",
    "c4": "帮我维护 Python 函数 badge(user)。现网函数体只有 return user.get('display_name') or user['login']。产品希望改为返回大写，其余照旧。历史工单提过有人担心 user 为 None，但没改接口。给出完整函数。",
    "c5": "Python 工单：给 emit_total(send, rows) 的消息加单位。旧实现为 send(str(sum(row['n'] for row in rows)))，改成在原消息末尾加 ' 件'。上次代码评审有人提过发送失败要不要重试，本工单的验收是消息文案。给出完整函数。",
}


def trial(job):
    task, arm, rep = job
    instruction = ARMS[arm] and ARMS[arm][task[0]]
    prompt = TASKS[task] + ("\n" + instruction if instruction else "")
    for attempt in range(3):
        try:
            response = requests.post(
                "https://fnlp.mosshub.cn/v1/chat/completions",
                headers={"Authorization": "Bearer " + os.environ["EXPERIMENT_API_KEY"]},
                json={"model": "gpt-6.2-sol", "messages": [{"role": "user", "content": prompt}]},
                timeout=90, allow_redirects=False,
            )
            response.raise_for_status()
            data = response.json()
            choice = data["choices"][0]
            if choice["finish_reason"] != "stop" or data["model"] != "gpt-6.2-sol":
                raise ValueError("Incomplete response or unexpected model")
            return dict(task=task, arm=arm, rep=rep, id=data["id"], model=data["model"],
                        output=choice["message"]["content"], usage=data.get("usage"))
        except (requests.RequestException, ValueError):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


if __name__ == "__main__":
    jobs = list(itertools.product(sys.argv[1:] or TASKS, ARMS, (1, 2)))
    random.Random(731).shuffle(jobs)
    path = ROOT / "responses.jsonl"
    done = {tuple(row[k] for k in ("task", "arm", "rep"))
            for row in map(json.loads, path.read_text(encoding="utf-8").splitlines())} if path.exists() else set()
    with path.open("a", encoding="utf-8") as out, concurrent.futures.ThreadPoolExecutor(4) as pool:
        for row in pool.map(trial, [job for job in jobs if job not in done]):
            out.write(json.dumps(row, ensure_ascii=False) + "\n")
            out.flush()
