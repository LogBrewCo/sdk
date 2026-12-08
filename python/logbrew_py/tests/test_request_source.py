from __future__ import annotations

import json
import unittest
from typing import Any, cast

from logbrew_sdk import LogBrewClient, create_logbrew_trace_context, set_logbrew_request_source, use_logbrew_trace

TIMESTAMP = "2026-06-02T10:00:00Z"
CAMPAIGN = "https://shop.example.com/signup?utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private"
SOURCE_TAGS = {
    "utm_source": "newsletter",
    "utm_medium": "email",
    "utm_campaign": "spring",
    "referrer_domain": "forum.example.org",
}


def log_context(target: LogBrewClient) -> Any:
    target.log("evt_log", TIMESTAMP, cast(Any, {"message": "signup", "level": "info"}))
    return json.loads(target.preview_json())["events"][-1]["attributes"].get("context", {})


class RequestSourceTests(unittest.TestCase):
    def test_campaign_and_outside_referring_host_reach_their_request_only(self) -> None:
        target = LogBrewClient.create(api_key="lb_test_key", sdk_name="logbrew-python-source", sdk_version="0.1.0")
        with use_logbrew_trace(create_logbrew_trace_context()):
            self.assertTrue(set_logbrew_request_source(CAMPAIGN, "https://forum.example.org/thread/42?ref=private"))
            context = log_context(target)
        self.assertEqual(context["tags"], SOURCE_TAGS)
        self.assertNotIn("private", target.preview_json())
        self.assertNotIn("thread", target.preview_json())
        with use_logbrew_trace(create_logbrew_trace_context()):
            self.assertNotIn("tags", log_context(target))

    def test_own_site_long_values_and_no_request_add_nothing(self) -> None:
        long_value = "a" * 101
        with use_logbrew_trace(create_logbrew_trace_context()):
            self.assertFalse(set_logbrew_request_source("https://shop.example.com/signup", None))
            own_site = "https://shop.example.com/"
            self.assertFalse(set_logbrew_request_source(own_site, f"{own_site}pricing"))
            long_url = f"/signup?utm_source={long_value}"
            self.assertFalse(set_logbrew_request_source(long_url, f"https://{long_value}.org/"))
        self.assertFalse(set_logbrew_request_source(CAMPAIGN, None))

    def test_client_tags_win_over_source_tags(self) -> None:
        target = LogBrewClient.create(
            api_key="lb_test_key",
            sdk_name="logbrew-python-source",
            sdk_version="0.1.0",
            context={"schemaVersion": 1, "tags": {"utm_source": "partner"}},
        )
        with use_logbrew_trace(create_logbrew_trace_context()):
            set_logbrew_request_source(CAMPAIGN, None)
            self.assertEqual(
                log_context(target)["tags"],
                {"utm_source": "partner", "utm_medium": "email", "utm_campaign": "spring"},
            )


if __name__ == "__main__":
    unittest.main()
