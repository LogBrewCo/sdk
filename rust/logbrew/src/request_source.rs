//! Visit source tags for server requests, with the browser SDK's campaign rules.

#[cfg(feature = "tower")]
use crate::TelemetryContext;
#[cfg(feature = "tower")]
use crate::telemetry_context::MAX_TAGS;
use alloc::collections::BTreeMap;

const CAMPAIGN_KEYS: [&str; 3] = ["utm_source", "utm_medium", "utm_campaign"];
const MAX_SOURCE_VALUE_CHARS: usize = 100;

/// Return where a server request came from, as `utm_source`, `utm_medium`, `utm_campaign`, and
/// `referrer_domain` tags.
///
/// It reads only those 3 values of the raw `query` and the host name of the `referer` header
/// when that host is not the one in `request_host` (the request's `Host` header or authority).
/// It reads no other query value and no referrer path, and it skips values over 100
/// characters. The `tower` request layer puts these tags on the request for you. Elsewhere, add
/// them to the request's scoped context with
/// `TelemetryContext::new().with_tags(request_source_tags(..))`.
#[must_use]
#[inline]
pub fn request_source_tags(
    query: Option<&str>,
    request_host: Option<&str>,
    referer: Option<&str>,
) -> BTreeMap<String, String> {
    let mut tags = BTreeMap::new();
    for key in CAMPAIGN_KEYS {
        let first = query.unwrap_or_default().split('&').find_map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            if percent_decode(name).as_deref() == Some(key) {
                percent_decode(value)
            } else {
                None
            }
        });
        if let Some(value) = first.as_deref().and_then(source_value) {
            drop(tags.insert(key.to_owned(), value));
        }
    }
    if let Some(domain) = referer
        .and_then(referrer_host)
        .as_deref()
        .and_then(source_value)
        && Some(domain.as_str()) != request_host.map(host_name).as_deref()
    {
        drop(tags.insert("referrer_domain".to_owned(), domain));
    }
    tags
}

#[cfg(feature = "tower")]
/// Add the request's source tags under the layer's own tags, which win, within the tag limit.
pub(crate) fn with_request_source(
    context: Option<TelemetryContext>,
    source: BTreeMap<String, String>,
) -> Option<TelemetryContext> {
    if source.is_empty() {
        return context;
    }
    let mut merged = context.unwrap_or_default();
    for (key, value) in source {
        if merged.tags.len() < MAX_TAGS {
            let _: &mut String = merged.tags.entry(key).or_insert(value);
        }
    }
    Some(merged)
}

fn referrer_host(referer: &str) -> Option<String> {
    let (scheme, rest) = referer.trim().split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    rest.split(['/', '?', '#']).next().map(host_name)
}

fn host_name(authority: &str) -> String {
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let name = host.strip_prefix('[').map_or_else(
        || host.split(':').next().unwrap_or_default(),
        |bracketed| bracketed.split(']').next().unwrap_or_default(),
    );
    name.to_lowercase()
}

fn source_value(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let valid = !trimmed.is_empty()
        && trimmed.chars().count() <= MAX_SOURCE_VALUE_CHARS
        && !trimmed.chars().any(char::is_control);
    valid.then(|| trimmed.to_owned())
}

fn percent_decode(encoded: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut rest = encoded.bytes();
    while let Some(byte) = rest.next() {
        bytes.push(match byte {
            b'+' => b' ',
            b'%' => {
                let high = hex_digit(rest.next()?)?;
                let low = hex_digit(rest.next()?)?;
                high.checked_mul(16)?.checked_add(low)?
            }
            other => other,
        });
    }
    String::from_utf8(bytes).ok()
}

fn hex_digit(byte: u8) -> Option<u8> {
    u8::try_from(char::from(byte).to_digit(16)?).ok()
}
