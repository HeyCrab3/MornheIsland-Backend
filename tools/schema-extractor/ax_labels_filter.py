"""过滤 schema_bundle3.json 里 ClassIsland 本体那些「不可靠」的中文标签。

内置组件的设置界面里混着大量下拉框取值（`星期六`、`秒`、`时间`）和绑定表达式
（`!Settings.ShowSeconds`），配对算法会把它们误当成标签。宁可显示字段名，也不要
显示一个错的标签，所以这里做一次保守过滤：只保留「像标题、且有真实说明」的。

用法: python ax_labels_filter.py <in.json> <out.json>
"""

import json
import re
import sys
from pathlib import Path

SUFFIX = (
    "显示", "启用", "开关", "模式", "大小", "颜色", "名称", "数量", "位置", "速度",
    "时长", "精度", "文案", "格式", "样式", "间隔", "字体", "宽度", "高度", "对齐",
    "边距", "方向", "来源", "类型", "范围", "上限", "下限", "阈值", "透明度", "圆角",
)
EXPR = re.compile(r"^[!<>=]|Settings\.")
# 这些是按钮/菜单文案，不是设置项标题
BUTTONS = ("编辑", "添加", "删除", "保存", "取消", "确定", "更多", "刷新", "复制", "粘贴", "导入", "导出", "浏览", "重置")


def trusted(label: str, hint: str) -> bool:
    if not label:
        return False
    if EXPR.search(hint or ""):
        return False
    if label.startswith(BUTTONS):
        return False
    if any(label.endswith(s) for s in SUFFIX):
        return True
    # 短到 1-2 个字的多半是下拉框取值（秒、开、星期六），宁可不要
    if len(label) >= 6:
        return True
    if len(label) > 2 and hint and ("。" in hint or len(hint) >= 10):
        return True
    return False


def main():
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2])
    bundle = json.loads(src.read_text(encoding="utf-8"))
    items = bundle if isinstance(bundle, list) else bundle.get("components", [])

    kept = dropped = 0
    for item in items:
        if item.get("assembly") != "ClassIsland":
            continue
        for f in item.get("fields", []):
            if not f.get("label"):
                continue
            if trusted(f.get("label"), f.get("hint") or ""):
                kept += 1
                if EXPR.search(f.get("hint") or ""):
                    f.pop("hint", None)
            else:
                f.pop("label", None)
                f.pop("hint", None)
                dropped += 1

    dst.write_text(json.dumps(bundle, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"保留 {kept} 个标签，丢弃 {dropped} 个可疑标签")


if __name__ == "__main__":
    main()
