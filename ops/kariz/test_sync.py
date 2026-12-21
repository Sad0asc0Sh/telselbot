import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync", Path(__file__).with_name("sync-dns-leases.py"))
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


class TestSync(unittest.TestCase):
    def payload(self, rows):
        return dict(version=1, ingress="8.8.8.8", issued_at=100000, leases=rows)

    def test_replace_and_bound_expiry(self):
        p = self.payload([dict(ip="1.1.1.1", until=125500), dict(ip="9.9.9.9", until=101000)])
        b, n = sync.batch(p, "8.8.8.8", 102000)
        self.assertTrue(b.startswith("flush set inet telsel_dns_ingress synced4\n"))
        self.assertIn("1.1.1.1 timeout 23s", b)
        self.assertNotIn("9.9.9.9", b)
        self.assertEqual(n, 1)
        self.assertEqual(sync.batch(self.payload([]), "8.8.8.8", 100000)[1], 0)

    def test_reject_untrusted_values(self):
        for ip in ["127.0.0.1", "224.1.1.1", "100.64.0.1", "1.1.1.1/32", "1.1.1.1; flush ruleset"]:
            with self.assertRaises(ValueError):
                sync.batch(self.payload([dict(ip=ip, until=110000)]), "8.8.8.8", 101000)
        with self.assertRaises(ValueError):
            sync.batch(self.payload([]), "8.8.8.8", 120000)
        with self.assertRaises(ValueError):
            sync.batch(self.payload([dict(ip="1.1.1.1", until=131000)]), "8.8.8.8", 101000)


if __name__ == "__main__":
    unittest.main()
