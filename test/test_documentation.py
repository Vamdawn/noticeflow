"""Check the public bilingual guides without a monorepo checkout or network access."""
from pathlib import Path
import re
import unittest
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]


def headings(body):
    return re.findall(r"^(#+) ", body, re.M)


def blocks(body):
    return re.findall(r"```[\s\S]*?```", body)


class DocumentationTests(unittest.TestCase):
    def test_bilingual_guides_share_structure_and_commands(self):
        for name in ("README", "CHANGELOG", "docs/operations", "docs/notifications"):
            with self.subTest(page=name):
                en = (ROOT / (name + ".md")).read_text()
                zh = (ROOT / (name + ".zh-CN.md")).read_text()
                self.assertEqual(headings(en), headings(zh))
                self.assertEqual(blocks(en), blocks(zh))
                self.assertIn(Path(name).name + ".zh-CN.md)", en)
                self.assertIn(Path(name).name + ".md)", zh)
                if name == "README":
                    self.assertTrue(en.startswith("# Noticeflow\n"))
                    self.assertTrue(zh.startswith("# Noticeflow\n"))
                    for body in (en, zh):
                        self.assertLessEqual(len(body.splitlines()), 110)
                        self.assertIn("https://github.com/Vamdawn/noticeflow/issues", body)
                        self.assertNotIn("cd mcp/noticeflow", body)

    def test_project_links_resolve(self):
        prefix = "https://github.com/Vamdawn/noticeflow/blob/main/"
        for page in [*ROOT.glob("*.md"), *(ROOT / "docs").glob("*.md")]:
            for href in re.findall(r"\]\(([^)\n]+)\)", page.read_text()):
                with self.subTest(page=page.name, href=href):
                    local = href.removeprefix(prefix)
                    if "://" in local or local.startswith("mailto:"):
                        continue
                    path, _, anchor = unquote(local).partition("#")
                    base = ROOT if href.startswith(prefix) else page.parent
                    target = (base / path).resolve() if path else page
                    self.assertTrue(target.is_relative_to(ROOT) and target.exists())
                    if anchor and target.suffix == ".md":
                        titles = re.findall(r"^#+ (.+)$", target.read_text(), re.M)
                        self.assertIn(anchor, [re.sub(r"[^\w -]", "", t.lower()).replace(" ", "-")
                                               for t in titles])
