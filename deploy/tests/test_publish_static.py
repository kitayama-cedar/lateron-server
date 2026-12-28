import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("publish_static", Path(__file__).parents[1] / "publish-static.py")
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


class PublishStaticTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get("PI_SCRATCH_DIR"))
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "dist"
        self.target = self.root / "www/site"
        for locale in ("", "zh", "en"):
            for route in publisher.ROUTES["website"]:
                page = self.source / locale / route / "index.html"
                page.parent.mkdir(parents=True, exist_ok=True)
                page.write_text("<html>test</html>")
        (self.source / "assets").mkdir()
        (self.source / "assets/app-Ab123.js").write_text("console.log('test')")

    def test_publish_and_update_preserve_previous_release(self):
        first = publisher.publish(self.source, self.target, "website")
        (self.source / "index.html").write_text("new")
        second = publisher.publish(self.source, self.target, "website")
        self.assertNotEqual(first, second)
        self.assertEqual(self.target.resolve(), second)
        self.assertEqual((first / "index.html").read_text(), "<html>test</html>")
        self.assertEqual((self.target / "index.html").read_text(), "new")
        self.assertEqual(second.stat().st_mode & 0o777, 0o755)

    def test_strict_umask_keeps_new_public_directories_traversable(self):
        original = os.umask(0o077)
        try:
            target = self.root / "new/parent/site"
            release = publisher.publish(self.source, target, "website")
        finally:
            os.umask(original)
        for path in (self.root / "new", target.parent, release.parent, release):
            self.assertEqual(path.stat().st_mode & 0o777, 0o755)
        self.assertEqual((release / "index.html").stat().st_mode & 0o777, 0o644)
        self.assertEqual(self.root.stat().st_mode & 0o777, 0o700)

    def test_incomplete_build_leaves_current_intact(self):
        first = publisher.publish(self.source, self.target, "website")
        (self.source / "en/pricing/index.html").unlink()
        with self.assertRaises(ValueError):
            publisher.publish(self.source, self.target, "website")
        self.assertEqual(self.target.resolve(), first)

    def test_rejects_configuration_and_symlinks(self):
        for name in (".env", "account.sqlite", "cert.pem", "package.json"):
            item = self.source / name
            item.write_text("private")
            with self.assertRaises(ValueError):
                publisher.validate_source(self.source, "website")
            item.unlink()
        (self.source / "linked").symlink_to(self.root)
        with self.assertRaises(ValueError):
            publisher.validate_source(self.source, "website")

    def test_refuses_existing_directory(self):
        self.target.mkdir(parents=True)
        (self.target / "keep").write_text("unchanged")
        with self.assertRaises(ValueError):
            publisher.publish(self.source, self.target, "website")
        self.assertTrue((self.target / "keep").is_file())

    def test_rejects_target_inside_source(self):
        with self.assertRaises(ValueError):
            publisher.publish(self.source, self.source / "nested/site", "website")
        self.assertFalse((self.source / "nested").exists())

    def test_web_requires_its_own_routes(self):
        with self.assertRaises(ValueError):
            publisher.validate_source(self.source, "web")

    def test_rejects_redirected_release_directory(self):
        self.target.parent.mkdir()
        (self.target.parent / "site-releases").symlink_to(self.source)
        with self.assertRaises(ValueError):
            publisher.publish(self.source, self.target, "website")


if __name__ == "__main__":
    unittest.main()
