from __future__ import annotations

import argparse
import logging
import os
import sys
import threading
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def main():
    p = argparse.ArgumentParser(prog="milex", description="MilEx Vision")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8088)
    p.add_argument("--demo", action="store_true", help="simulated restaurant, separate database")
    p.add_argument("--data", type=Path, default=ROOT / "data")
    p.add_argument("--no-browser", action="store_true")
    a = p.parse_args()

    password = os.environ.get("MILEX_PASSWORD", "")
    if a.host not in ("127.0.0.1", "localhost") and len(password) < 8:
        sys.exit("Opening to the network needs a password: set MILEX_PASSWORD (8+ characters).")

    import uvicorn

    from .app import create_app
    from .store import Store

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    store = Store(a.data / ("demo-2.db" if a.demo else "milex.db"))
    if a.demo:
        from .demo import seed
        seed(store)
    app = create_app(store, ROOT / "models", password, a.demo)
    url = f"http://localhost:{a.port}"
    print(f"\n  MilEx Vision  ->  {url}\n")
    if not a.no_browser:
        threading.Timer(1.5, webbrowser.open, [url]).start()
    uvicorn.run(app, host=a.host, port=a.port, log_level="warning", timeout_keep_alive=30)


if __name__ == "__main__":
    main()
