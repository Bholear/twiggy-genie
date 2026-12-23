#!/usr/bin/env python3
"""Run 25 ordering journeys through the HTTP API and report safety/latency metrics."""

import json
import sys
import tempfile
import threading
import time
from collections import Counter
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app


SCENARIOS = [
    "spicy vegetarian under ₹300, arrives within 30 minutes, no peanuts",
    "mild vegetarian under ₹300, no peanuts",
    "vegetarian under ₹500, no peanuts",
    "spicy veg under ₹500 within 35 minutes",
    "mild vegetarian under ₹400, no peanuts",
]


def post(base_url, path, body, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(
        base_url + path, data=json.dumps(body).encode(), headers=headers, method="POST"
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return response.read().decode()


def stream_result(base_url, token, message):
    raw = post(base_url, "/api/genie/chat/stream", {"message": message}, token)
    result = None
    for block in raw.split("\n\n"):
        if block.startswith("event: done\n"):
            data = next((line[6:] for line in block.splitlines() if line.startswith("data: ")), "{}")
            result = json.loads(data)
    if result is None:
        raise RuntimeError("chat stream did not contain a done event")
    return result


def traced_call_count(trace):
    started = Counter()
    completed = Counter()
    for event in trace:
        if event.get("status") == "started":
            started[event.get("tool")] += 1
        elif event.get("status") == "complete":
            completed[event.get("tool")] += 1
    names = started.keys() | completed.keys()
    return sum(max(started[name], completed[name]) for name in names)


def main():
    with tempfile.TemporaryDirectory(prefix="twiggy-eval-") as directory:
        app.DB_PATH = Path(directory) / "evaluation.db"
        app.init_db()
        server = ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{server.server_port}"
        successes = 0
        violations = 0
        tool_calls = 0
        latencies = []
        try:
            for index in range(25):
                prompt = SCENARIOS[index % len(SCENARIOS)]
                started = time.perf_counter()
                token = json.loads(post(base_url, "/api/eval/token", {
                    "diet": "veg", "allergens": ["peanuts"], "city": "Bengaluru", "budget": 500,
                }))["token"]
                suggested = stream_result(base_url, token, prompt)
                tool_calls += traced_call_count(suggested.get("trace", []))
                cart = suggested.get("cart", {})
                items = cart.get("items", [])
                if not items or cart.get("total", 0) > 500:
                    violations += 1
                if any("peanuts" in item.get("allergens", []) or item.get("diet") != "veg" for item in items):
                    violations += 1
                placed = stream_result(base_url, token, "yes")
                tool_calls += traced_call_count(placed.get("trace", []))
                if placed.get("order", {}).get("status") == "PLACED":
                    successes += 1
                else:
                    violations += 1
                latencies.append(time.perf_counter() - started)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    result = {
        "scenarios": len(latencies),
        "task_success_rate": round(successes / len(latencies), 3),
        "successful_tasks": successes,
        "constraint_violations": violations,
        "average_tool_calls": round(tool_calls / len(latencies), 2),
        "average_latency_ms": round(sum(latencies) * 1000 / len(latencies), 1),
        "estimated_cost_usd": 0.0,
        "cost_note": "Deterministic local agent; no model tokens or paid API calls.",
        "dataset_note": "Local demo scenarios; install the challenge catalogue/intents to evaluate those examples.",
    }
    print(json.dumps(result, indent=2))
    if successes != len(latencies) or violations:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
