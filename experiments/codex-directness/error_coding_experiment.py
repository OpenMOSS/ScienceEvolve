import concurrent.futures
import itertools
import json
import os
from pathlib import Path
import requests
import time

OUT = Path(__file__).parent / "error_coding_responses.jsonl"
TASKS = {
    "json": "Python。实现 read_json(path)。path 指向必然存在且 UTF-8 编码的 JSON 文件，内容是对象。使用标准库读取并返回解析后的对象。题目没有要求错误处理。只给完整函数。",
    "http": "Python。实现 update_user(client, user_id, payload)。client.patch(url, json=payload) 返回响应对象，调用 response.raise_for_status() 后返回 response.json()。不要改变调用顺序。题目没有要求重试或错误转换。只给完整函数。",
    "date": "Python。实现 day(value)。value 是合法 ISO 日期字符串，返回 datetime.date 对象。使用 datetime.fromisoformat(value).date()。题目没有要求处理非法输入。只给完整函数。",
    "db": "Python。实现 insert_rows(db, rows)。rows 已通过校验。对每个 row 调用 db.execute('INSERT INTO items (name) VALUES (?)', (row['name'],))，循环结束后调用 db.commit()。数据库异常必须传播，不要回滚或重试。只给完整函数。",
}
ARMS = {
    "base": "",
    "anti": "保持代码极简。不要添加未要求的 try/except、catch、错误转换、None 兜底、输入校验、重试、回滚、日志或额外分支。未约定的异常直接传播。只输出代码。",
    "contract": "实现明确的调用契约。输入已经满足题目给出的前置条件，保留题目明确指定的异常传播和调用顺序。不要添加未被任务触发的 try/except、错误转换、None 兜底、输入校验、重试、回滚、日志或额外分支。只输出代码。",
}

def call(job):
    task, arm, rep = job
    prompt = TASKS[task] + ("\n" + ARMS[arm] if ARMS[arm] else "")
    for attempt in range(3):
        try:
            r = requests.post("https://fnlp.mosshub.cn/v1/chat/completions", headers={"Authorization": "Bearer " + os.environ["EXPERIMENT_API_KEY"]}, json={"model": "gpt-6.2-sol", "messages": [{"role": "user", "content": prompt}]}, timeout=90)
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
    with OUT.open("w", encoding="utf-8") as out, concurrent.futures.ThreadPoolExecutor(6) as pool:
        for result in pool.map(call, itertools.product(TASKS, ARMS, (1,))):
            out.write(json.dumps(result, ensure_ascii=False) + "\n")
