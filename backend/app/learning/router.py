"""Compatibility imports; current routes live in app.api.v1.learning."""
from app.api.v1.learning import router, learning_api
from app.services.learning import text, homework_config, lesson_input, progress, lesson_view, run_url, lesson_lock
