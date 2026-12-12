#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace LogBrew.Unity
{
    /// <summary>
    /// Reads the visit source of a link with the browser SDK rules: the 3 campaign query values and the
    /// host of an outside web referrer, each at most 100 characters.
    /// </summary>
    internal static class VisitSource
    {
        private const int MaxValueLength = 100;
        private static readonly string[] CampaignQueryKeys = { "utm_source", "utm_medium", "utm_campaign" };
        private static readonly UTF8Encoding StrictUtf8 = new UTF8Encoding(false, true);

        internal static Dictionary<string, string> Tags(string link, string? referrer)
        {
            var tags = new Dictionary<string, string>(StringComparer.Ordinal);
            var opened = Link.Parse(link);
            foreach (var key in CampaignQueryKeys)
            {
                var value = CleanValue(opened?.FirstQueryValue(key));
                if (value != null)
                {
                    tags[key] = value;
                }
            }

            var outside = Link.Parse(referrer);
            var domain = CleanValue(outside?.Host);
            if (outside != null
                && (outside.Scheme == "https" || outside.Scheme == "http")
                && domain != null
                && !string.Equals(domain, opened?.Host, StringComparison.Ordinal))
            {
                tags["referrer_domain"] = domain;
            }

            return tags;
        }

        private static string? CleanValue(string? value)
        {
            var trimmed = value?.Trim();
            return string.IsNullOrEmpty(trimmed) || !TelemetryContextValue.HasValidCodePoints(trimmed!, MaxValueLength)
                ? null
                : trimmed;
        }

        /// <summary>Decodes a query name or value the way a browser's URLSearchParams does: + is a space.</summary>
        private static string? Decode(string text)
        {
            var decoded = new StringBuilder(text.Length);
            var escaped = new List<byte>();
            try
            {
                for (var index = 0; index < text.Length; index++)
                {
                    if (text[index] == '%')
                    {
                        if (index + 2 >= text.Length || !Uri.IsHexDigit(text[index + 1]) || !Uri.IsHexDigit(text[index + 2]))
                        {
                            return null;
                        }

                        escaped.Add((byte)((Uri.FromHex(text[index + 1]) << 4) | Uri.FromHex(text[index + 2])));
                        index += 2;
                        continue;
                    }

                    decoded.Append(StrictUtf8.GetString(escaped.ToArray()));
                    escaped.Clear();
                    decoded.Append(text[index] == '+' ? ' ' : text[index]);
                }

                return decoded.Append(StrictUtf8.GetString(escaped.ToArray())).ToString();
            }
            catch (ArgumentException)
            {
                return null;
            }
        }

        /// <summary>The scheme, host, and query of a link. System.Uri rejects links that games receive, so this reads the text.</summary>
        private sealed class Link
        {
            private readonly string query;

            private Link(string scheme, string host, string query)
            {
                Scheme = scheme;
                Host = host;
                this.query = query;
            }

            internal string Scheme { get; }

            internal string Host { get; }

            internal static Link? Parse(string? text)
            {
                var link = (text ?? string.Empty).Trim();
                var colon = link.IndexOf(':', StringComparison.Ordinal);
                if (colon < 1 || !IsScheme(link, colon))
                {
                    return null;
                }

                var fragment = link.IndexOf('#', StringComparison.Ordinal);
                if (fragment >= 0)
                {
                    link = link.Substring(0, fragment);
                }

                var question = link.IndexOf('?', StringComparison.Ordinal);
                var query = question < 0 ? string.Empty : link.Substring(question + 1);
                var rest = link.Substring(colon + 1, (question < 0 ? link.Length : question) - colon - 1);
                var lower = CultureInfo.InvariantCulture.TextInfo;
                return new Link(lower.ToLower(link.Substring(0, colon)), lower.ToLower(HostOf(rest)), query);
            }

            internal string? FirstQueryValue(string key)
            {
                foreach (var pair in query.Split('&'))
                {
                    var separator = pair.IndexOf('=', StringComparison.Ordinal);
                    var name = separator < 0 ? pair : pair.Substring(0, separator);
                    if (string.Equals(Decode(name), key, StringComparison.Ordinal))
                    {
                        return separator < 0 ? string.Empty : Decode(pair.Substring(separator + 1));
                    }
                }

                return null;
            }

            private static bool IsScheme(string link, int length)
            {
                for (var index = 0; index < length; index++)
                {
                    var character = link[index];
                    var letter = (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z');
                    var later = (character >= '0' && character <= '9') || character == '+' || character == '.' || character == '-';
                    if (!letter && (index == 0 || !later))
                    {
                        return false;
                    }
                }

                return true;
            }

            private static string HostOf(string rest)
            {
                if (!rest.StartsWith("//", StringComparison.Ordinal))
                {
                    return string.Empty;
                }

                var slash = rest.IndexOf('/', 2);
                var authority = slash < 0 ? rest.Substring(2) : rest.Substring(2, slash - 2);
                authority = authority.Substring(authority.IndexOf('@', StringComparison.Ordinal) + 1);
                var end = authority.Length > 0 && authority[0] == '[' ? authority.IndexOf(']', StringComparison.Ordinal) + 1 : authority.IndexOf(':', StringComparison.Ordinal);
                return end > 0 ? authority.Substring(0, end) : authority;
            }
        }
    }
}
