"""Tests for check_guide_samples.py. Run: python3 scripts/test_check_guide_samples.py"""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check_guide_samples.py")
FRONT = "---\ntitle: Routing\ndescription: Match requests.\n---\n"
EXAMPLE = "mod Demo do\n  fn one() : Int do\n    1\n  end\nend\n"


class CheckGuideSamples(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.write("guides/examples/routing/demo.march", EXAMPLE)

    def write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def check(self, guide):
        self.write("guides/routing.md", guide)
        run = subprocess.run(
            [sys.executable, str(SCRIPT), str(self.root)],
            capture_output=True, text=True,
        )
        return run.returncode, run.stdout

    def test_matching_block_passes(self):
        code, out = self.check(FRONT + "```march\n" + EXAMPLE + "```\n")
        self.assertEqual((code, out), (0, ""))

    def test_block_matches_despite_common_indentation(self):
        code, out = self.check(FRONT + "```march\nfn one() : Int do\n  1\nend\n```\n")
        self.assertEqual((code, out), (0, ""))

    def test_changed_block_reports_guide_and_line(self):
        code, out = self.check(FRONT + "```march\nfn one() : Int do\n  2\nend\n```\n")
        self.assertEqual(code, 1)
        self.assertIn("guides/routing.md:5:", out)

    def test_march_error_block_is_ignored(self):
        code, out = self.check(FRONT + "```march-error\nfn broken(\n```\n")
        self.assertEqual((code, out), (0, ""))

    def test_missing_example_directory_fails(self):
        self.write("guides/forms.md", FRONT + "```march\n1\n```\n")
        code, out = self.check(FRONT)
        self.assertEqual(code, 1)
        self.assertIn("guides/forms.md:5: no examples in guides/examples/forms", out)

    def test_broken_relative_link_fails(self):
        code, out = self.check(
            FRONT + "[ok](routing.md#x) [web](https://example.com) [bad](nope.md)\n")
        self.assertEqual(code, 1)
        self.assertEqual(out, "guides/routing.md:5: broken link: nope.md\n")

    def test_missing_front_matter_fails(self):
        code, out = self.check("# Routing\n")
        self.assertEqual(code, 1)
        self.assertIn("guides/routing.md:1:", out)


if __name__ == "__main__":
    unittest.main()
