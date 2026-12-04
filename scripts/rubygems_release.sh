#!/usr/bin/env bash
#
# rubygems_release.sh
# Publishes the logbrew-sdk version that ruby/logbrew-ruby prepares when
# RubyGems does not have it yet: it starts a real Publish Packages run for
# RubyGems and waits for it. A version RubyGems has needs no run.
set -euo pipefail

cd "$(dirname "$0")/.."

version="$(sed -n 's/^ *VERSION = "\([^"]*\)"$/\1/p' ruby/logbrew-ruby/lib/logbrew/version.rb)"
[[ -n "$version" ]] || { echo "ruby/logbrew-ruby/lib/logbrew/version.rb names no VERSION" >&2; exit 1; }
status="$(curl -sS -o /dev/null -w '%{http_code}' \
    "https://rubygems.org/api/v2/rubygems/logbrew-sdk/versions/$version.json")"
case "$status" in
    200) echo "RubyGems has logbrew-sdk $version"; exit 0 ;;
    404) ;;
    *) echo "RubyGems answered HTTP $status for logbrew-sdk $version" >&2; exit 1 ;;
esac
id="$(bash scripts/publish_packages_run.sh rubygems -f target=rubygems)"
if ! gh run watch "$id" --exit-status --interval 20 >/dev/null; then
    echo "logbrew-sdk $version did not publish (run $id)" >&2
    exit 1
fi
echo "logbrew-sdk $version published (run $id)"
