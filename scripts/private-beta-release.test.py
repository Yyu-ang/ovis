"""Offline release-index checks using small synthetic archives."""
from io import BytesIO
from pathlib import Path
import runpy
import unittest
from zipfile import ZipFile

web_floor = runpy.run_path(str(Path(__file__).with_name("private-beta-release.py")))["web_floor"]


class FloorTest(unittest.TestCase):
    def check_floor(self, stamp, version, apk=123649, legacy=False):
        with ZipFile(BytesIO(), "w") as archive:
            if stamp is not None:
                archive.writestr("assets/ovis-bundled-web-version.txt", stamp)
            return web_floor(archive, apk, version, legacy)

    def test_signed_stamp_must_match_web_release(self):
        self.assertEqual(self.check_floor("6", 6), 6)
        for stamp, version in [("6", 7), ("6", 5), ("06", 6), ("0", 0), ("6", "6"), (None, 6)]:
            with self.assertRaises(ValueError):
                self.check_floor(stamp, version)

    def test_legacy_only_for_old_unstamped_archives(self):
        self.assertIsNone(self.check_floor(None, 3, apk=123646, legacy=True))
        for stamp, apk in [(None, 123649), ("4", 123646)]:
            with self.assertRaises(ValueError):
                self.check_floor(stamp, 3, apk=apk, legacy=True)


if __name__ == "__main__":
    unittest.main()
