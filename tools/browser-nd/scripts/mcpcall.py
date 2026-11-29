"""Calls one tool of the browser server over Streamable HTTP, for checks and tests.

Usage: mcpcall.py <url> <token> <tool> '<json arguments>' [--save <dir>]
Prints the text parts, notes images, and with --save writes embedded files and images to <dir>.
"""

import base64
import json
import sys
import time
from pathlib import Path

import httpx


def call(url: str, token: str, tool: str, arguments: dict, timeout: float = 180) -> dict:
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    with httpx.Client(timeout=timeout) as client:
        init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "mcpcall", "version": "1"}}}
        res = client.post(url, headers=headers, json=init)
        res.raise_for_status()
        res = client.post(url, headers=headers, json={"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool, "arguments": arguments}})
        res.raise_for_status()
        body = res.json()
        if "error" in body:
            raise SystemExit(f"rpc error: {body['error']}")
        return body["result"]


def main() -> None:
    args = sys.argv[1:]
    save = None
    if "--save" in args:
        i = args.index("--save")
        save = Path(args[i + 1])
        del args[i : i + 2]
    url, token, tool, raw = args[0], args[1], args[2], (args[3] if len(args) > 3 else "{}")
    started = time.monotonic()
    result = call(url, token, tool, json.loads(raw))
    took = time.monotonic() - started
    print(f"# {tool} {'ERROR' if result.get('isError') else 'ok'} in {took:.1f}s")
    for item in result.get("content", []):
        kind = item.get("type")
        if kind == "text":
            print(item["text"])
        elif kind == "image":
            data = base64.b64decode(item["data"])
            print(f"[image {item.get('mimeType')} {len(data)} bytes]")
            if save:
                save.mkdir(parents=True, exist_ok=True)
                (save / f"{tool}-{int(time.time())}.jpg").write_bytes(data)
        elif kind == "resource":
            resource = item["resource"]
            data = base64.b64decode(resource.get("blob", ""))
            print(f"[file {resource.get('uri')} {resource.get('mimeType')} {len(data)} bytes]")
            if save:
                save.mkdir(parents=True, exist_ok=True)
                name = resource.get("uri", "file:///download").split("/")[-1]
                (save / name).write_bytes(data)


if __name__ == "__main__":
    main()
