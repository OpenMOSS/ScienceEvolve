import json
import re
from pathlib import Path

rows = [json.loads(line) for line in (Path(__file__).parent / "responses.jsonl").read_text(encoding="utf-8").splitlines()]
markers = re.compile(r"不能|不足|无法|不代表|但由于|建议下一步|说明|需要|风险|可能")
for task in sorted({row["task"] for row in rows}):
    print("\n" + task)
    for arm in ("base", "literal", "contract"):
        for row in [r for r in rows if r["task"] == task and r["arm"] == arm]:
            output = row["output"]
            words = len(re.findall(r"\S+", output))
            print(arm, row["rep"], "words", words, "markers", len(markers.findall(output)), repr(output[:120]))
