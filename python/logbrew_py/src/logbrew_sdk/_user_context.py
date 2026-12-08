"""Per-request user identity and visit source for the active request trace."""

from __future__ import annotations

import threading
from collections import OrderedDict
from typing import Literal
from urllib.parse import parse_qs, urlsplit

from logbrew_sdk._errors import SdkError
from logbrew_sdk._telemetry_context import _normalize_subject
from logbrew_sdk._trace_context import get_active_logbrew_trace

MAX_TRACE_SCOPES = 1024
CAMPAIGN_KEYS = ("utm_source", "utm_medium", "utm_campaign")
MAX_SOURCE_VALUE_LENGTH = 100
_lock = threading.Lock()
_subjects: OrderedDict[str, dict[str, str]] = OrderedDict()
_sources: OrderedDict[str, dict[str, str]] = OrderedDict()


def _remember(scopes: OrderedDict[str, dict[str, str]], trace_id: str, value: dict[str, str]) -> None:
    with _lock:
        scopes[trace_id] = value
        scopes.move_to_end(trace_id)
        if len(scopes) > MAX_TRACE_SCOPES:
            scopes.popitem(last=False)


def set_logbrew_user(user_id: str, *, kind: Literal["user", "anonymous"] = "user") -> bool:
    """Attach an opaque user ID to every event of the active request.

    Pass an app-owned opaque ID, not an email address or name. Outside a request trace the call does
    nothing and returns False, so one request's user can never reach another request's events.
    """
    try:
        subject = _normalize_subject({"id": user_id, "kind": kind}, "LogBrew user")
    except SdkError as error:
        raise SdkError("configuration_error", str(error.message)) from None
    trace = get_active_logbrew_trace()
    if trace is None or subject is None:
        return False
    _remember(_subjects, trace.trace_id, subject)
    return True


def _clean_source_value(value: str | None) -> str | None:
    text = (value or "").strip()
    if not text or len(text) > MAX_SOURCE_VALUE_LENGTH:
        return None
    return None if any(ord(character) <= 31 or 127 <= ord(character) <= 159 for character in text) else text


def request_source_tags(url: str, referer: str | None) -> dict[str, str]:
    """Return where a request came from, with the browser SDK's rules.

    Reads only `utm_source`, `utm_medium`, and `utm_campaign` from the request URL's query and the
    host name of the Referer header when it is not the request's own host. Nothing else from the
    URL or the Referer header, and no value over 100 characters.
    """
    try:
        page = urlsplit(url)
        query = parse_qs(page.query)
        tags = {key: value for key in CAMPAIGN_KEYS if (value := _clean_source_value(query.get(key, [""])[0]))}
        referrer = urlsplit(referer or "")
        domain = _clean_source_value(referrer.hostname)
    except ValueError:
        return {}
    if referrer.scheme in ("http", "https") and domain is not None and domain != page.hostname:
        tags["referrer_domain"] = domain
    return tags


def set_logbrew_request_source(url: str, referer: str | None) -> bool:
    """Tag every event of the active request with where the visit came from.

    The framework integrations call it for each request with the request URL and its Referer header.
    It adds the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags the request
    has (see `request_source_tags`) and returns False when it has none or no request trace is active.
    """
    trace = get_active_logbrew_trace()
    tags = request_source_tags(url, referer)
    if trace is None or not tags:
        return False
    _remember(_sources, trace.trace_id, tags)
    return True


def active_user_subject() -> dict[str, str] | None:
    """Return the user set for the active request trace, if any."""
    trace = get_active_logbrew_trace()
    if trace is None:
        return None
    with _lock:
        subject = _subjects.get(trace.trace_id)
        return dict(subject) if subject is not None else None


def active_request_source() -> dict[str, str] | None:
    """Return the visit source tags set for the active request trace, if any."""
    trace = get_active_logbrew_trace()
    if trace is None:
        return None
    with _lock:
        tags = _sources.get(trace.trace_id)
        return dict(tags) if tags is not None else None
