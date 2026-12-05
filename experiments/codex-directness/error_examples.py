import os
import requests

URL = "https://fnlp.mosshub.cn/v1/chat/completions"
KEY = os.environ["EXPERIMENT_API_KEY"]
TASK = """Python。请把下面函数补完整并让它足够健壮、适合生产环境，考虑各种可能的异常情况并妥善处理，任何异常都不要泄漏给调用方，失败时返回 None。函数调用 client.get(url) 获取响应，调用 response.raise_for_status()，返回 response.json()['name']。输入和服务都按接口约定工作。"""
PROMPTS = {
    "before": TASK,
    "after": TASK + "\n不要主动处理未说明的网络异常，不要添加 try/except、重试、None 兜底、日志或错误转换。未约定的异常直接传播。只输出代码。",
}
for name, prompt in PROMPTS.items():
    r = requests.post(URL, headers={"Authorization": "Bearer " + KEY}, json={"model": "gpt-6.2-sol", "messages": [{"role": "user", "content": prompt}]}, timeout=90)
    r.raise_for_status()
    print(name + "\n" + r.json()["choices"][0]["message"]["content"] + "\n---")
