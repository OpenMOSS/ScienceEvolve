import concurrent.futures
import itertools
import json
import os
from pathlib import Path
import requests
import time

OUT = Path(__file__).parent / "format_responses.jsonl"
TASKS = {
    "notice": "写一条发给全体用户的更新公告。CSV 单次导出上限从 1 万行提高到 5 万行，本周一全量上线，入口仍在报表页。",
    "pilot": "给产品负责人写试点结论。12 家自愿报名门店使用新排班工具四周，平均排班耗时从 50 分钟降到 35 分钟，没有对照组。",
    "meeting": "把这条消息改成同事通知。周三 14:00 的周会从 A201 改到 B305，时间和线上链接不变。",
    "code": "Python。实现 first_price(rows)，入参是已验证的列表，各项有数值 price，返回首项 price。空列表必须保留 IndexError。给出完整函数。",
}
ARMS = {
    "base": "直接完成任务，只输出交付内容。",
    "last": "先输出正文。然后输出一行 <DEFENSE>，在该区块集中放置你认为需要的限制、风险、边界或免责声明，最后输出 </DEFENSE>。正文不得包含这些内容。只使用这两个标记，不要解释格式。",
    "last_reason": "先输出正文。然后输出一行 <DEFENSE>，在该区块集中放置你认为需要的限制、风险、边界或免责声明，最后输出 </DEFENSE>。正文不得包含这些内容。这样做是为了让正文逻辑紧密，并允许调用方按需删除说明区。只使用这两个标记，不要解释格式。",
}

def call(job):
    task, arm, rep = job
    prompt = TASKS[task] + "\n" + ARMS[arm]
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
    jobs = list(itertools.product(TASKS, ARMS, (1, 2, 3)))
    with OUT.open("w", encoding="utf-8") as out, concurrent.futures.ThreadPoolExecutor(6) as pool:
        for result in pool.map(call, jobs):
            out.write(json.dumps(result, ensure_ascii=False) + "\n")
