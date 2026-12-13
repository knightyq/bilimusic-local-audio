#!/usr/bin/env python3
"""桌面小组件的密度变体生成器。

小组件有紧凑（1:1）、标准（1.2 倍）、舒展（1.46 倍）三档密度。1:1 的尺寸与布局是手写源：
values/dimens.xml、layout/widget_music_2x2.xml、layout/widget_music_2x4.xml。其余两档由本脚本按
比例生成——每个 dimen 乘以 --scale 得到带后缀的 token，布局里每个 @dimen 指向对应后缀的 token。

改了源布局或源尺寸后重新生成：

    python tools/android-widget/mk-density.py --scale 1.2 --suffix standard
    python tools/android-widget/mk-density.py --scale 1.46 --suffix roomy

生成结果随仓库提交（构建不依赖本脚本），但不要手改生成文件。
"""
import argparse
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
RES = ROOT / "native" / "android-player" / "android" / "src" / "main" / "res"
LAYOUTS = ("widget_music_2x2", "widget_music_2x4")
# 已经属于别的档位或 vivo 专用布局的 token 不再参与计算。
OTHER_SUFFIXES = ("_vivo", "_standard", "_roomy")
HEADER_MARK = "<!-- 由 tools/android-widget/mk-density.py 生成"


def fmt(value: float, unit: str) -> str:
    text = f"{value:.2f}".rstrip("0").rstrip(".")
    return text + unit


def update_dimens(suffix: str, scale: float) -> int:
    path = RES / "values" / "dimens.xml"
    text = path.read_text(encoding="utf-8")
    base = [
        (name, float(value), unit)
        for name, value, unit in re.findall(r'<dimen name="([a-z0-9_]+)">(-?[0-9.]+)(dp|sp)</dimen>', text)
        if not name.endswith(OTHER_SUFFIXES)
    ]
    end = text.rindex("</resources>")
    body, ending = text[:end], text[end:]
    # 先清掉这一档上一次生成的 token 与说明，避免重复。
    body = re.sub(rf'    <dimen name="[a-z0-9_]+_{suffix}">[^\n]*\n', "", body)
    body = re.sub(rf'    <!-- {suffix}:[^\n]*\n', "", body)
    body = body.rstrip("\n") + "\n\n"
    body += f"    <!-- {suffix}: 1:1 尺寸 ×{scale}，由 tools/android-widget/mk-density.py 生成 -->\n"
    body += "\n".join(f'    <dimen name="{name}_{suffix}">{fmt(value * scale, unit)}</dimen>' for name, value, unit in base)
    body += "\n"
    path.write_text(body + ending, encoding="utf-8")
    return len(base)


def update_layout(name: str, suffix: str, scale: float, defined: set[str]) -> list[str]:
    src = (RES / "layout" / f"{name}.xml").read_text(encoding="utf-8")
    dst = re.sub(r'@dimen/([a-z0-9_]+)', lambda m: f"@dimen/{m.group(1)}_{suffix}", src)
    dst = re.sub(r"^<!-- 由 tools/android-widget/mk-density\.py[\s\S]*?-->\n", "", dst)
    header = (
        f"{HEADER_MARK}（scale={scale}、后缀 _{suffix}）。\n"
        f"     尺寸改 values/dimens.xml、布局改 {name}.xml，然后重新生成，别直接改这个文件。 -->\n"
    )
    marker = '<?xml version="1.0" encoding="utf-8"?>\n'
    dst = dst.replace(marker, marker + header, 1)
    (RES / "layout" / f"{name}_{suffix}.xml").write_text(dst, encoding="utf-8")
    return [token for token in re.findall(r'@dimen/([a-z0-9_]+)', dst) if token not in defined]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--scale", type=float, required=True, help="相对 1:1 的放大倍数，例如 1.2")
    parser.add_argument("--suffix", required=True, help="token 与布局后缀，例如 standard")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9_]+", args.suffix):
        parser.error("suffix 只能用小写字母、数字和下划线")
    count = update_dimens(args.suffix, args.scale)
    dimens = (RES / "values" / "dimens.xml").read_text(encoding="utf-8")
    defined = set(re.findall(r'<dimen name="([a-z0-9_]+)"', dimens))
    missing = []
    for name in LAYOUTS:
        missing += update_layout(name, args.suffix, args.scale, defined)
    print(f"{args.suffix}: {count} 个 dimen、{len(LAYOUTS)} 个布局，未定义的引用：{sorted(set(missing)) or '无'}")
    if missing:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
