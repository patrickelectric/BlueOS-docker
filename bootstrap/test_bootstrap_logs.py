import io
import re

import pytest
from loguru import logger

from bootstrap.logs import escape_record

RECORD_START = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \| ")
FORGED = "2026-01-01T00:00:00.000Z | CRITICAL | forged:line:1 - owned"
BAD = ["\n", "\r", "\x0b", "\x0c", "\x1b", "\x00", "\x7f", "\x85", "\u2028", "\u2029", "\u202e", "\u2066"]


@pytest.fixture(name="sink")
def fixture_sink():
    sink = io.StringIO()
    logger.remove()
    logger.configure(patcher=escape_record)
    logger.add(sink, format="{time:YYYY-MM-DDTHH:mm:ss.SSS!UTC}Z | {level} | {message}")
    yield sink
    logger.remove()
    logger.configure(patcher=lambda _record: None)


def check(text: str) -> None:
    assert sum(1 for line in text.splitlines() if RECORD_START.match(line)) == 1
    assert [char for char in text if not char.isprintable() and char != "\n"] == []


@pytest.mark.parametrize("char", BAD)
def test_image_name_cannot_forge_a_record(sink: io.StringIO, char: str) -> None:
    logger.warning(f"Failed to pull image (bluerobotics/blueos-core{char}{FORGED}:master)")
    check(sink.getvalue())


@pytest.mark.parametrize("char", BAD)
def test_exception_cannot_forge_a_record(sink: io.StringIO, char: str) -> None:
    try:
        raise ValueError(f"bad{char}{FORGED}")
    except ValueError:
        logger.exception("failed")
    text = sink.getvalue()
    check(text)
    assert "ValueError: bad" in text
