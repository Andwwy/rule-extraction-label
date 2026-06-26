#!/usr/bin/env python3
"""Entrypoint for the Rule Annotator web app.

The implementation lives in the `ruleannotator` package; this thin shim keeps
`gunicorn annotate:app` and `python annotate.py` working exactly as before.
See README.md and SPEC.md.
"""
import os

from ruleannotator.webapp import app


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "5002")))
    parser.add_argument("--debug", action="store_true",
                        default=os.environ.get("DEBUG", "").lower() in ("1", "true", "yes"))
    args = parser.parse_args()
    print(f"Rule Annotator → http://{args.host}:{args.port}")
    # threaded=True so a slow request (e.g. /export) never blocks the UI;
    # reloader stays off unless --debug so the container keeps running.
    app.run(debug=args.debug, host=args.host, port=args.port,
            threaded=True, use_reloader=args.debug)
