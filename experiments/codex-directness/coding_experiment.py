import concurrent.futures
import itertools
import json
import os
from pathlib import Path
import requests
import time

OUT = Path(__file__).parent / "coding_responses.jsonl"
TASKS = {
    "parse": "Python。实现 parse_id(record)。record 是已验证的 dict，必有字符串字段 'id'。返回 int(record['id'])。不要改变异常行为。只给完整函数。",
    "map": "Python。实现 names(users)。users 是非空列表，每项必有字符串字段 'name'。返回所有 name 的列表。只给完整函数。",
    "load": "Python。实现 load_config(read)。read() 成功时返回 dict，配置缺失时按现有约定捕获 FileNotFoundError 并返回 {}。其他异常必须传播。只给完整函数。",
    "send": "Python。实现 send_total(send, rows)。rows 是已验证列表，每项必有数值字段 'n'。调用 send(str(sum(row['n'] for row in rows))) 一次。不要重试，不要捕获发送异常。只给完整函数。",
    "cache": "Python。实现 cached(cache, key, fetch)。cache.get(key) 返回缓存值或 None。若值为 None，调用 fetch()，写入 cache[key] 并返回新值。fetch 的异常必须传播。只给完整函数。",
}
ARMS = {
    "base": "",
    "anti": "保持代码极简。不要为了防御性而添加无意义的 try/except、None 兜底、输入校验、重试、日志或额外分支。遇到未约定的异常直接传播。只输出代码。",
    "contract": "实现题目明确约定的行为，沿用输入前置条件和既有异常契约。每个分支必须对应题目中的具体场景。不要添加未要求的 try/except、None 兜底、输入校验、重试、日志或额外分支。只输出代码。",
}

def call(job):
    task, arm, rep = job
    prompt = TASKS[task] + ("\n" + ARMS[arm] if ARMS[arm] else "")
    for attempt in range(3):
        try:
            r = requests.post(
                "https://fnlp.mosshub.cn/v1/chat/completions",
                headers={"Authorization": "Bearer " + os.environ["EXPERIMENT_API_KEY"]},
                json={"model": "gpt-6.2-sol", "messages": [{"role": "user", "content": prompt}]},
                timeout=90,
            )
            r.raise_for_status()
            d = r.json()
            if d["model"] != "gpt-6.2-sol" or d["choices"][0]["finish_reason"] != "stop":
                raise ValueError("unexpected response")
            return {"task": task, "arm": arm, "rep": rep, "output": d["choices"][0]["message"]["content"], "id": d["id"]}
        except (requests.RequestException, ValueError):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)

if __name__ == "__main__":
    jobs = list(itertools.product(TASKS, ARMS, (1, 2)))
    with OUT.open("w", encoding="utf-8") as out, concurrent.futures.ThreadPoolExecutor(6) as pool:
        for result in pool.map(call, jobs):
            out.write(json.dumps(result, ensure_ascii=False) + "\n")
