"""금리 전망 분기 넘김 (2026-12-16)

분기가 끝나면(한국 날짜로 새 분기 첫날부터) docs/data/forecast.json 의 5개 분기 열을 한 칸 민다.
  예) 2027-01-01 이후: 4Q26 1Q27 2Q27 3Q27 4Q27 → 1Q27 2Q27 3Q27 4Q27 1Q28
  - quarters·quarter_end
  - base·fed 각 행의 path(분기 이름으로 옮김, 지난 분기 값은 버리고 새 분기는 빈칸)
  - ust 각 행의 q(분기 이름이 키라 지난 분기 키만 지움)
국고채(ktb)는 2027년 연간 전망이라 그대로 둔다. 문장(note 등)에 지난 분기 이름이 남은 곳은 "roll" 에 적는다
(화면에는 안 나옴, 다음 수동 업데이트 때 정리 후 지움).

사용: python scripts/quarter_roll.py [--today 2027-01-01] [--file 다른 forecast.json]
  넘길 게 없으면 "분기 넘김 없음". 넘겼으면 종료 코드 0, 파일만 바뀜(데이터 커밋 단계가 올림).
"""
import argparse
import datetime as dt
import json
import re
import sys
from pathlib import Path

NQ = 5
FILE = Path(__file__).resolve().parent.parent / "docs" / "data" / "forecast.json"


def window(today):
    y, q = today.year, (today.month - 1) // 3 + 1
    labs, ends = [], []
    for _ in range(NQ):
        labs.append(f"{q}Q{y % 100:02d}")
        ends.append(dt.date(y, q * 3, 31 if q in (1, 4) else 30).isoformat())
        q += 1
        if q == 5:
            y, q = y + 1, 1
    return labs, ends


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--today")
    ap.add_argument("--file", default=str(FILE))
    a = ap.parse_args()
    p = Path(a.file)
    today = dt.date.fromisoformat(a.today) if a.today else dt.datetime.now(dt.timezone(dt.timedelta(hours=9))).date()
    raw = p.read_text(encoding="utf-8")
    D = json.loads(raw)
    old = D["quarters"]
    new, ends = window(today)
    if new == old:
        print(f"분기 넘김 없음 ({old[0]}~{old[-1]})")
        return 0
    if new[0] not in old:
        sys.exit(f"분기 넘김 중단: 지금 {old} → 계산 {new}. 날짜를 확인하세요.")
    gone = [q for q in old if q not in new]
    remap = lambda v: [v[old.index(q)] if q in old and old.index(q) < len(v) else None for q in new]
    for k in ("base", "fed"):
        for r in D.get(k, []):
            if isinstance(r.get("path"), list):
                r["path"] = remap(r["path"])
    for r in D.get("ust", []):
        if isinstance(r.get("q"), dict):
            r["q"] = {q: v for q, v in r["q"].items() if q not in gone}
    D["quarters"], D["quarter_end"] = new, ends
    pat = re.compile("|".join(map(re.escape, gone)))
    stale = []

    def walk(x, path):
        if isinstance(x, dict):
            for k, v in x.items():
                if k not in ("src", "u", "roll", "quarters"):
                    walk(v, f"{path}.{k}" if path else k)
        elif isinstance(x, list):
            for i, v in enumerate(x):
                walk(v, f"{path}[{i}]")
        elif isinstance(x, str) and pat.search(x):
            stale.append(path)
    walk(D, "")
    D["roll"] = {"date": today.isoformat(), "from": old, "to": new, "gone": gone, "text": stale}
    indent = 2 if raw.startswith("{\n  ") else None
    p.write_text(json.dumps(D, ensure_ascii=False, indent=indent) + ("\n" if raw.endswith("\n") else ""), encoding="utf-8")
    print(f"분기 넘김: {old[0]}~{old[-1]} → {new[0]}~{new[-1]} (빠진 분기 {', '.join(gone)}, 문장 점검 {len(stale)}곳)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
