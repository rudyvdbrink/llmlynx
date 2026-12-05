"""Prints the snapshot.debian.org timestamp from which apt installs a Chromium release.

Usage: debian_snapshot.py <version>, such as 156.0.8078.114-1~deb12u1

The timestamp is the moment the release was out for both architectures the
browser container is built for (amd64 and arm64): Debian as it was then has
it, and snapshot.debian.org keeps that for good (see the Dockerfile). Prints
nothing and exits 1 when snapshot.debian.org does not have it for both yet.
"""

import json
import sys
import urllib.parse
import urllib.request

ARCHITECTURES = ("amd64", "arm64")


def first_seen(version: str) -> str | None:
    url = f"https://snapshot.debian.org/mr/binary/chromium/{urllib.parse.quote(version, safe='')}/binfiles?fileinfo=1"
    with urllib.request.urlopen(url, timeout=60) as response:
        fileinfo = json.load(response).get("fileinfo", {})
    seen: dict[str, str] = {}
    for infos in fileinfo.values():
        for info in infos:
            for arch in ARCHITECTURES:
                if info.get("name") == f"chromium_{version}_{arch}.deb":
                    seen[arch] = min(seen.get(arch, info["first_seen"]), info["first_seen"])
    # The later of the two: from then on, both are there
    return max(seen.values()) if len(seen) == len(ARCHITECTURES) else None


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    try:
        timestamp = first_seen(sys.argv[1])
    except Exception as err:  # noqa: BLE001
        print(f"snapshot.debian.org could not be asked: {err}", file=sys.stderr)
        sys.exit(1)
    if timestamp is None:
        sys.exit(1)
    print(timestamp)
