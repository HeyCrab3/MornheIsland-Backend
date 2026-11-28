"""给 schema_bundle 里 **ClassIsland 本体** 的组件字段补中文标签。

`ax_labels_all.py` 扫的是 pl2 目录里的 .cipx（社区插件），内置组件的设置界面在
ClassIsland.dll 里，不在任何 .cipx 中，所以要单独喂一个程序集。
其余逻辑完全复用 ax_labels_all：三元组配对 + 只认已知字段名 + 打分取最优。

用法: python ax_labels_app.py <schema_bundle.json> <dll> <输出.json>
"""

import importlib.util
import json
import re
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("alat", Path(__file__).resolve().with_name("ax_labels_all.py"))
alat = importlib.util.module_from_spec(spec)
spec.loader.exec_module(alat)

ASSEMBLY = "ClassIsland"


def main():
    bundle_path = Path(sys.argv[1])
    dll = Path(sys.argv[2])
    out_path = Path(sys.argv[3])

    ldstr_dir = Path(__file__).resolve().parent / "work" / "ldstr"
    ldstr_dir.mkdir(parents=True, exist_ok=True)
    out = ldstr_dir / f"{ASSEMBLY}.app.txt"
    if not out.exists():
        ok = alat.run_axd(dll, out)
        print("axd ldstr:", "ok" if ok else "failed")
    by_type = alat.ldstr_by_type(out) if out.exists() else {}
    print(f"{ASSEMBLY}: {len(by_type)} 个类型分组")

    bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
    items = bundle if isinstance(bundle, list) else bundle.get("components", [])

    labeled = 0
    total = 0
    styled = 0
    for item in items:
        if item.get("assembly") != ASSEMBLY:
            continue
        stem = re.sub(r"(Config|Settings)$", "", item.get("settingsType") or "")
        allowed = {f.get("jsonName") or f.get("name") for f in item.get("fields", [])}
        allowed.discard(None)
        if not allowed:
            continue
        total += len(allowed)

        scopes = [seq for t, seq in by_type.items() if stem and stem.lower() in t.lower()]
        if not scopes:
            scopes = list(by_type.values())

        best = {}
        for seq in scopes:
            for field, label, hint, prefixed in alat.pairs_for(seq, allowed):
                cur = (0 if prefixed else 1, alat.score(label))
                if field not in best or cur < best[field][0]:
                    best[field] = (cur, label, hint)

        for f in item.get("fields", []):
            key = f.get("jsonName") or f.get("name")
            if key in best:
                f["label"] = best[key][1]
                if best[key][2]:
                    f["hint"] = best[key][2]
                labeled += 1
                styled += 1

    out_path.write_text(json.dumps(bundle, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{ASSEMBLY} 字段 {total} 个，配上中文标签 {labeled} 个")


if __name__ == "__main__":
    main()

