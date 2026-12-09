using System;
using System.Collections.Generic;

namespace LogBrew
{
    /// <summary>
    /// Reads where a server request came from: the campaign in its URL and the site that sent it.
    /// </summary>
    public static class LogBrewRequestSource
    {
        private const int MaxValueLength = 100;
        private static readonly string[] CampaignKeys = { "utm_source", "utm_medium", "utm_campaign" };

        /// <summary>
        /// Returns the visit source of a request as the utm_source, utm_medium, utm_campaign, and
        /// referrer_domain tags, or null when the request has none. It reads only those 3 values from
        /// the query and the host name of a Referer that is not the request host, and skips values
        /// over 100 characters. The ASP.NET Core middleware and the Activity span capture call it for you.
        /// </summary>
        public static TelemetryContext? Context(string? query, string? referer, string? requestHost)
        {
            var tags = Tags(query, referer, requestHost);
            return tags.Count == 0 ? null : TelemetryContext.Create().WithTags(tags).Build();
        }

        internal static Dictionary<string, string> Tags(string? query, string? referer, string? requestHost)
        {
            var tags = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var key in CampaignKeys)
            {
                if (TryValue(QueryValue(query, key), out var value))
                {
                    tags[key] = value;
                }
            }

            if (Uri.TryCreate(referer?.Trim(), UriKind.Absolute, out var uri)
                && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps)
                && TryValue(uri.Host, out var domain)
                && !string.Equals(domain, requestHost?.Trim(), StringComparison.OrdinalIgnoreCase))
            {
                tags["referrer_domain"] = domain;
            }

            return tags;
        }

        private static string? QueryValue(string? query, string key)
        {
            if (string.IsNullOrEmpty(query))
            {
                return null;
            }

            foreach (var pair in query!.TrimStart('?').Split('&'))
            {
                var separator = pair.IndexOf('=');
                var name = separator < 0 ? pair : pair.Substring(0, separator);
                if (string.Equals(Decode(name), key, StringComparison.Ordinal))
                {
                    return separator < 0 ? string.Empty : Decode(pair.Substring(separator + 1));
                }
            }

            return null;
        }

        private static string Decode(string value)
        {
            return Uri.UnescapeDataString(value.Replace('+', ' '));
        }

        private static bool TryValue(string? value, out string trimmed)
        {
            trimmed = value?.Trim() ?? string.Empty;
            var length = 0;
            foreach (var character in trimmed)
            {
                if (char.IsControl(character))
                {
                    return false;
                }

                if (!char.IsLowSurrogate(character))
                {
                    length++;
                }
            }

            return length > 0 && length <= MaxValueLength;
        }
    }
}
