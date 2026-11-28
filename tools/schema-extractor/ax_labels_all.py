"""给 schema_bundle 里的每个组件字段补中文标签（A 步落地用）。

流程：解 .cipx → 对其中每个 DLL 用 axd 导出 IL 的 ldstr 串 → 按「标签/说明/绑定路径」
三元组配对 → 只认已知字段名，优先 Settings. 前缀，取分最高的一条。

用法: python ax_labels_all.py <pl2 目录> <schema_bundle.json> <输出.json>
"""

import json
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

CJK = re.compile(r"[\u4e00-\u9fff]")
BINDING = re.compile(r"^(?:Settings\.)?([A-Za-z_][A-Za-z0-9_]*)$")
SENTENCE = re.compile(r"[，。、；：,.;!?！？]")
NOISE = re.compile(r"^(avares://|https?://|[A-Za-z0-9_.]+Converter$|[a-z0-9-]+$|data:|#)")
BASE = Path(__file__).resolve().parent
AXD = BASE / "axd" / "bin" / "Release" / "net8.0" / "axd.exe"
if not AXD.exists():
    AXD = BASE / "axd" / "bin" / "Release" / "net8.0" / "axd.dll"


def run_axd(dll: Path, out: Path) -> bool:
    cmd = [str(AXD), "ldstr", str(dll), str(out)]
    if AXD.suffix == ".dll":
        cmd.insert(0, r"L:\_net8\dotnet.exe")
    r = subprocess.run(cmd, capture_output=True, text=True)
    return r.returncode == 0 and out.exists()


def ldstr_by_type(path: Path):
    by_type = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if " :: " not in line:
            continue
        t, s = line.split(" :: ", 1)
        by_type.setdefault(t, []).append(s)
    return by_type


def score(label: str):
    return (1 if len(label) > 12 else 0, 1 if SENTENCE.search(label) else 0, len(label))


def pairs_for(seq, allowed):
    out = []
    for i, s in enumerate(seq):
        m = BINDING.match(s.strip())
        if not m:
            continue
        field = m.group(1)
        if allowed and field not in allowed:
            continue
        prefixed = s.strip().startswith("Settings.")
        picked = []
        for j in range(i - 1, -1, -1):
            cand = seq[j].strip()
            if not cand:
                continue
            if BINDING.match(cand) and (cand.startswith("Settings.") or cand in allowed):
                break
            if NOISE.match(cand):
                continue
            picked.append(cand)
            if len(picked) == 3:
                break
        if not picked:
            continue

        # 在最多三条候选里挑最像标题的中文
        cands = [c for c in picked if CJK.search(c)]
        if not cands:
            continue
        label = min(cands, key=score)
        hint = next((c for c in picked if c != label), "")
        out.append((field, label, hint, prefixed))
    return out


def main():
    pkgs = Path(sys.argv[1])
    bundle_path = Path(sys.argv[2])
    out_path = Path(sys.argv[3])

    work = BASE / "work"
    ldstr_dir = BASE / "work" / "ldstr"
    ldstr_dir.mkdir(parents=True, exist_ok=True)

    bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
    items = bundle if isinstance(bundle, list) else bundle.get("components", [])

    # 1. 解包并导出所有 DLL 的 ldstr（同一 assembly 只需一次）
    cache = {}
    libs = {}
    for pkg in sorted(pkgs.glob("*.cipx")):
        dest = work / pkg.stem
        if not dest.exists():
            dest.mkdir(parents=True, exist_ok=True)
            try:
                with zipfile.ZipFile(pkg) as z:
                    z.extractall(dest)
            except Exception as e:
                print(f"[warn] {pkg.name}: {e}")
                continue
        for dll in dest.glob("*.dll"):
            libs.setdefault(dll.stem, dll)

    print(f"共找到 {len(libs)} 个程序集")

    def types_for(assembly: str):
        if assembly in cache:
            return cache[assembly]
        dll = libs.get(assembly)
        result = {}
        if dll is not None:
            out = ldstr_dir / f"{assembly}.txt"
            if not out.exists():
                run_axd(dll, out)
            if out.exists():
                result = ldstr_by_type(out)
        cache[assembly] = result
        return result

    # 2. 逐组件配对
    labeled = 0
    total_fields = 0
    assemblies_missing = set()
    for item in items:
        assembly = item.get("assembly", "")
        stem = re.sub(r"(Config|Settings)$", "", item.get("settingsType") or "")
        allowed = {f.get("jsonName") or f.get("name") for f in item.get("fields", [])}
        allowed.discard(None)
        if not allowed:
            continue
        total_fields += len(allowed)

        by_type = types_for(assembly)
        if not by_type:
            assemblies_missing.add(assembly)

        # 先只看名字相近的类型（RhesisConfig → Rhesis），没有再退回全程序集
        scopes = [seq for t, seq in by_type.items() if stem and stem.lower() in t.lower()]
        if not scopes:
            scopes = list(by_type.values())

        best = {}
        for seq in scopes:
            for field, label, hint, prefixed in pairs_for(seq, allowed):
                cur = (0 if prefixed else 1, score(label))
                if field not in best or cur < best[field][0]:
                    best[field] = (cur, label, hint)

        for f in item.get("fields", []):
            key = f.get("jsonName") or f.get("name")
            if key in best:
                f["label"] = best[key][1]
                if best[key][2]:
                    f["hint"] = best[key][2]
                labeled += 1

    out_path.write_text(
        json.dumps(bundle, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    print(f"字段 {total_fields} 个，配上中文标签 {labeled} 个（{labeled * 100 // max(1, total_fields)}%）")
    if assemblies_missing:
        print("缺程序集:", ", ".join(sorted(assemblies_missing)))


if __name__ == "__main__":
    main()

