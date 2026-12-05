"""Remove only a separately marked <DEFENSE>...</DEFENSE> block."""
import re
import sys

PATTERN = re.compile(r"\s*<DEFENSE>.*?</DEFENSE>\s*", re.IGNORECASE | re.DOTALL)

text = sys.stdin.read()
if text.count("<DEFENSE>") != text.count("</DEFENSE>"):
    raise SystemExit("unbalanced defense markers")
print(PATTERN.sub("\n", text).strip())
