"""Mirror the two Noticeflow guides without executing anything from the source checkout."""
from pathlib import Path
import re
import sys
from urllib.parse import quote

SOURCE = "https://github.com/Vamdawn/ai-forge/blob/main/"
DOCS = "https://github.com/Vamdawn/noticeflow/blob/main/"
GUIDES = ("README.md", "README.zh-CN.md")


def source_file(path):
    if path.resolve(strict=True) != path or not path.is_file():
        raise ValueError("Only regular files from the source checkout may be published")
    return path


def render(root, name):
    product = root / "mcp/noticeflow"
    original = source_file(product / name).read_text(encoding="utf-8")
    if not original.startswith("# Noticeflow\n"):
        raise ValueError("Expected the dedicated Noticeflow guide")

    def resolve(match):
        link = match.group(1)
        if link.startswith("https://"):
            return match.group()
        path, _, fragment = link.partition("#")
        target = (product / (path or name)).resolve(strict=True)
        relative = target.relative_to(root)
        if target == root / "LICENSE" or (target.parent == product and target.name in GUIDES):
            url = DOCS + target.name
        else:
            url = SOURCE + quote(relative.as_posix())
        return "](" + url + ("#" + quote(fragment) if fragment else "") + ")"

    # GHCR renders Markdown outside the repository directory. Keep all code blocks intact.
    sections = original.split("```")
    for index in range(0, len(sections), 2):
        sections[index] = re.sub(r"\]\(([^)\n]+)\)", resolve, sections[index])
    return "```".join(sections)


if __name__ == "__main__":
    root = Path(sys.argv[1]).resolve(strict=True)
    output = Path(__file__).resolve().parents[1]
    guides = {name: render(root, name) for name in GUIDES}
    for name, guide in guides.items():
        (output / name).write_text(guide, encoding="utf-8")
    (output / "LICENSE").write_bytes(source_file(root / "LICENSE").read_bytes())
