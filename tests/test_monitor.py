import socket
import unittest
from unittest.mock import patch

import os
import sys
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "backend", "src")))

from monitor import UnsafeURLError, check_url, validate_public_url


class MonitorSecurityTests(unittest.TestCase):
    def test_rejects_non_http_scheme(self):
        with self.assertRaises(UnsafeURLError):
            validate_public_url("ftp://example.com")

    def test_rejects_private_hostname(self):
        with self.assertRaises(UnsafeURLError):
            validate_public_url("http://localhost")

    @patch("monitor.socket.getaddrinfo")
    def test_rejects_private_resolved_address(self, getaddrinfo):
        getaddrinfo.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.4", 443))]
        with self.assertRaises(UnsafeURLError):
            validate_public_url("https://internal.example")

    @patch("monitor.socket.getaddrinfo")
    def test_accepts_public_resolved_address(self, getaddrinfo):
        getaddrinfo.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        self.assertEqual(validate_public_url("https://example.com"), "https://example.com/")

    def test_rejects_credentials_in_url(self):
        with self.assertRaises(UnsafeURLError):
            validate_public_url("https://user:pass@example.com")

    @patch("monitor.socket.getaddrinfo")
    def test_rejects_mixed_public_and_non_global_dns_results(self, getaddrinfo):
        getaddrinfo.return_value = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("100.64.0.1", 443)),
        ]
        with self.assertRaises(UnsafeURLError):
            validate_public_url("https://example.com")

    def test_rejects_malformed_ports_and_non_strings(self):
        for url in ("http://example.com:invalid", "http://example.com:443", None):
            with self.subTest(url=url), self.assertRaises(UnsafeURLError):
                validate_public_url(url)

    @patch("monitor.socket.create_connection")
    @patch("monitor.http.client.HTTPSConnection")
    @patch("monitor.socket.getaddrinfo")
    def test_check_uses_vetted_address_and_treats_redirect_as_response(self, dns, https, connect):
        dns.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        connection = https.return_value
        connection.getresponse.return_value.status = 301
        result = check_url("https://example.com/path?x=1#fragment")
        https.assert_called_once_with("example.com", 443, timeout=8.0)
        connection.request.assert_called_once_with(
            "GET", "/path?x=1", headers={"User-Agent": "CloudPulse-Monitor/1.0"}
        )
        connection._create_connection(("example.com", 443), 8.0, None)
        connect.assert_called_once_with(("93.184.216.34", 443), 8.0, None)
        self.assertTrue(result["up"])
        self.assertEqual(result["status"], 301)
        dns.assert_called_once()
        connection.close.assert_called_once()

if __name__ == "__main__":
    unittest.main()
