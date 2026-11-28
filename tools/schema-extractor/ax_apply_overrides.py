"""把 `label-overrides.json` 里人工校正的标签盖到 schema bundle 上。

自动提取靠「IL 里字符串相邻」推断标签，遇到「开关 + 紧邻下拉框」这类布局会错位
（天气简报的 ShowMainWeatherInfo / MainWeatherInfoKind 就被换反了）。所以留一个
人工覆盖层，优先级最高。

用法: python ax_apply_overrides.py <in.json> <output.json>
"""

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
OVERRIDES = HERE / "label-overrides.json"


def main():
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2])

    bundle = json.loads(src.read_text(encoding="utf-8"))
    items = bundle if isinstance(bundle, list) else bundle.get("components", [])
    overrides = json.loads(OVERRIDES.read_text(encoding="utf-8"))

    applied = 0
    missing = []
    for item in items:
        settings_type = item.get("settingsType") or ""
        table = overrides.get(settings_type)
        if not isinstance(table, dict):
            continue
        for f in item.get("fields", []):
            key = f.get("jsonName") or f.get("name")
            if key in table:
                f["label"] = table[key]
                f.pop("hint", None)
                applied += 1
        for key in table:
            if not any((f.get("jsonName") or f.get("name")) == key for f in item.get("fields", [])):
                missing.append(f"{settings_type}.{key}")

    dst.write_text(json.dumps(bundle, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"覆盖 {applied} 个标签")
    if missing:
        print("字段表里没找到的覆盖项（可能是字段名写错或版本不同）:")
        for m in missing:
            print("  -", m)


if __name__ == "__main__":
    main()
