"""Tuzilmali (key=value) log yozish; barcha maxfiy qiymatlar yashiriladi."""

import json
import logging

from bot.config import redact


class RedactingFormatter(logging.Formatter):
    """Tayyor log qatorini (istisnolar bilan) chiqarishdan oldin redact() dan o'tkazadi."""

    def format(self, record: logging.LogRecord) -> str:
        line = super().format(record)
        fields = getattr(record, "kv", None)
        if fields:
            line += " " + " ".join(
                f"{key}={json.dumps(value, ensure_ascii=False, default=str)}"
                for key, value in fields.items()
            )
        return redact(line)


def setup_logging(level: int = logging.INFO) -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(
        RedactingFormatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    )
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(level)
    # MUHIM: httpx INFO darajada har so'rovning to'liq URL'ini (bot tokeni bilan) yozadi.
    for noisy in ("httpx", "httpcore", "hpack"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


def log_event(logger: logging.Logger, level: int, event: str, **fields) -> None:
    """log_event(log, logging.INFO, "post_sent", post_id=5, article_id=12)"""
    logger.log(level, event, extra={"kv": fields})
