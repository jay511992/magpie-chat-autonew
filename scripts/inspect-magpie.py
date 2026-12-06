"""Download public interface references without exposing local credentials."""
from pathlib import Path
import re
import urllib.error
import urllib.request


root = Path(__file__).resolve().parents[1]
evidence = root / "evidence" / "references"
evidence.mkdir(parents=True, exist_ok=True)
paths = [
    "internal/provider/conversation.go",
    "internal/gateway/conversation.go",
    "internal/gateway/modelparts.go",
]
for relative in paths:
    url = "https://raw.githubusercontent.com/yetone/magpie/main/" + relative
    request = urllib.request.Request(url, headers={"User-Agent": "magpie-chat-autonew-dev"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            text = response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        print(f"{relative}: HTTP {error.code}")
        continue
    target = evidence / relative.replace("/", "--")
    target.write_text(text, encoding="utf-8")
    print(f"{relative}: saved {len(text)} chars")
    matches = [(i + 1, line) for i, line in enumerate(text.splitlines())
               if re.search(r"requestHeaders|setHeader|sessionId|sessionID|ctx\.headers|onProvider|onRequest", line)]
    for number, line in matches[:20]:
        print(f"  {number}: {line[:300]}")
