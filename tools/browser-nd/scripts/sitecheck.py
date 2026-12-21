"""Runs the site list against a browser server and gives each URL a verdict,
as the benchmark did: OK, gated (a challenge the page shows and does not
pass) or blocked (403, empty, or a failed load). Also the fingerprint
checks: CreepJS and bot.sannysoft.com screenshots, saved for a look.

Usage: sitecheck.py <mcp url> <token> [--sites sites.txt] [--runs 3] [--out results.json] [--fingerprints dir]
Exit code 0. Compare two results files with: sitecheck.py --compare old.json new.json
(exit code 1 when any URL does worse in new.json).
"""

import argparse
import base64
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mcpcall import call  # noqa: E402

RANK = {"ok": 2, "gated": 1, "blocked": 0}


def majority(verdicts: list[str]) -> str:
    # Take the median ranked verdict (the worse middle verdict for even runs).
    return sorted(verdicts, key=RANK.get)[(len(verdicts) - 1) // 2]


FINGERPRINT_SITES = {"creepjs": "https://abrahamjuliot.github.io/creepjs/", "sannysoft": "https://bot.sannysoft.com/"}


def read_sites(path: Path) -> list[tuple[str, list[str]]]:
    sites = []
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        url, *tags = line.split()
        sites.append((url, tags))
    return sites


def verdict(result: dict) -> str:
    text = "\n".join(item.get("text", "") for item in result.get("content", []) if item.get("type") == "text")
    if result.get("isError"):
        return "blocked"
    if "Blocked: the site shows a bot challenge" in text:
        return "gated"
    if text.startswith("Blocked:") or "\nBlocked:" in text:
        return "blocked"
    body = text.split("\n\n", 1)[1] if "\n\n" in text else ""
    return "ok" if len(body.strip()) > 80 or "Downloaded:" in text else "blocked"


def run(url: str, token: str, sites: list[tuple[str, list[str]]], runs: int) -> dict:
    results: dict[str, dict] = {}
    for n in range(runs):
        for site, tags in sites:
            chat = f"sitecheck-{n}-{abs(hash(site)) % 100000}"
            try:
                result = call(url, token, "browser_open", {"url": site, "user": "sitecheck", "session": chat, "max_chars": 4000}, timeout=200)
                v = verdict(result)
            except Exception as err:  # noqa: BLE001
                v = "blocked"
                result = {"error": str(err)}
            entry = results.setdefault(site, {"tags": tags, "verdicts": []})
            entry["verdicts"].append(v)
            print(f"{v:8} {site}", flush=True)
            try:
                call(url, token, "session_end", {"user": "sitecheck", "session": chat}, timeout=30)
            except Exception:  # noqa: BLE001
                pass
    for entry in results.values():
        entry["verdict"] = majority(entry["verdicts"])
    return results


def fingerprints(url: str, token: str, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    for name, site in FINGERPRINT_SITES.items():
        chat = f"fingerprint-{name}"
        try:
            call(url, token, "browser_open", {"url": site, "user": "sitecheck", "session": chat, "max_chars": 2000}, timeout=200)
            time.sleep(8)
            shot = call(url, token, "browser_screenshot", {"user": "sitecheck", "session": chat}, timeout=60)
            for item in shot.get("content", []):
                if item.get("type") == "image":
                    (out / f"{name}.jpg").write_bytes(base64.b64decode(item["data"]))
            text = call(url, token, "browser_read", {"user": "sitecheck", "session": chat, "start": 0, "max_chars": 20000}, timeout=120)
            (out / f"{name}.txt").write_text("\n".join(i.get("text", "") for i in text.get("content", []) if i.get("type") == "text"))
            print(f"fingerprint {name}: saved", flush=True)
        except Exception as err:  # noqa: BLE001
            print(f"fingerprint {name}: failed: {err}", flush=True)
        finally:
            try:
                call(url, token, "session_end", {"user": "sitecheck", "session": chat}, timeout=30)
            except Exception:  # noqa: BLE001
                pass


def compare(old: dict, new: dict) -> int:
    worse = 0
    for site, entry in new.items():
        before = old.get(site, {}).get("verdict")
        after = entry["verdict"]
        if before is not None and RANK[after] < RANK[before]:
            print(f"WORSE   {site}: {before} -> {after}")
            worse += 1
        elif before is not None and RANK[after] > RANK[before]:
            print(f"better  {site}: {before} -> {after}")
    print(f"{worse} URL(s) worse")
    return 1 if worse else 0


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("url", nargs="?")
    parser.add_argument("token", nargs="?")
    parser.add_argument("--sites", default=str(Path(__file__).resolve().parent / "sites.txt"))
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--out", default="results.json")
    parser.add_argument("--fingerprints")
    parser.add_argument("--compare", nargs=2, metavar=("OLD", "NEW"))
    args = parser.parse_args()
    if args.compare:
        old, new = (json.loads(Path(p).read_text()) for p in args.compare)
        sys.exit(compare(old, new))
    if not args.url or not args.token:
        parser.error("url and token are required")
    results = run(args.url, args.token, read_sites(Path(args.sites)), args.runs)
    Path(args.out).write_text(json.dumps(results, indent=2))
    counts = {v: sum(1 for e in results.values() if e["verdict"] == v) for v in RANK}
    print(f"verdicts: {counts}")
    if args.fingerprints:
        fingerprints(args.url, args.token, Path(args.fingerprints))


if __name__ == "__main__":
    main()
