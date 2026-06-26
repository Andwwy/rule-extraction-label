"""Flask application factory + blueprint registration."""
from flask import Flask

from .routes import pages, files, rules, relations, consensus, judging, meta
from .routes import llm as llm_routes


def create_app():
    app = Flask(__name__)
    for module in (pages, files, rules, relations, consensus, llm_routes, judging, meta):
        app.register_blueprint(module.bp)
    return app


app = create_app()
