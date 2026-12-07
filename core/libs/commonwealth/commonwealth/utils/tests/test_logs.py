import io
import logging
import re
from pathlib import Path
from typing import Iterator

import pytest
from loguru import logger

from .. import logs

RECORD_START = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \| ")
FORGED = "2026-01-01T00:00:00.000Z | CRITICAL | forged:line:1 - owned"
BAD = ["\n", "\r", "\x0b", "\x0c", "\x1b", "\x00", "\x7f", "\x85", "\u2028", "\u2029", "\u202e", "\u2066"]


@pytest.fixture(name="log_file")
def fixture_log_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    path = tmp_path / "service.log"
    monkeypatch.setattr(logs, "get_new_log_path", lambda _name: path)
    logs.init_logger("test")
    yield path
    logger.remove()
    logger.configure(patcher=lambda _record: None)


def read(path: Path) -> str:
    logger.remove()
    return path.read_text(encoding="utf-8")


def check(text: str) -> None:
    assert sum(1 for line in text.splitlines() if RECORD_START.match(line)) == 1
    assert [char for char in text if not char.isprintable() and char != "\n"] == []


@pytest.mark.parametrize("char", BAD)
def test_message_is_escaped(log_file: Path, char: str) -> None:
    logger.info(f"before{char}{FORGED}{char}after")
    check(read(log_file))


@pytest.mark.parametrize("char", BAD)
def test_exception_is_escaped(log_file: Path, char: str) -> None:
    try:
        try:
            raise KeyError(f"inner{char}{FORGED}")
        except KeyError as inner:
            raise ValueError(f"outer{char}{FORGED}") from inner
    except ValueError:
        logger.exception(f"failed{char}{FORGED}")
    text = read(log_file)
    check(text)
    assert "KeyError: " in text and "ValueError: outer" in text


@pytest.mark.parametrize("char", BAD)
def test_stdlib_record_is_escaped(log_file: Path, char: str) -> None:
    handler = logs.InterceptHandler()
    stdlib = logging.getLogger("test_logs")
    stdlib.addHandler(handler)
    stdlib.propagate = False
    try:
        raise ValueError(f"bad{char}{FORGED}")
    except ValueError:
        stdlib.exception("failed%s%s", char, FORGED)
    finally:
        stdlib.removeHandler(handler)
    check(read(log_file))


def test_escape_is_readable(log_file: Path) -> None:
    logger.info("typed \\x1b real \x1b[31m\nnext")
    assert read(log_file).endswith(" - typed \\\\x1b real \\x1b[31m\n    next\n")


@pytest.mark.parametrize("char", BAD)
def test_colored_sink_only_has_loguru_colors(char: str) -> None:
    sink = io.StringIO()
    logger.remove()
    logger.configure(patcher=logs.escape_record)
    logger.add(sink, format=logs.ISO8601_LOG_FORMAT, colorize=True)
    try:
        raise ValueError(f"bad{char}{FORGED}")
    except ValueError:
        logger.exception(f"failed{char}{FORGED}")
    logger.remove()
    logger.configure(patcher=lambda _record: None)
    check(re.sub(r"\x1b\[[0-9;]*m", "", sink.getvalue()))


def test_colors_markup_argument_is_escaped_on_a_colored_sink() -> None:
    sink = io.StringIO()
    logger.remove()
    logger.configure(patcher=logs.escape_record)
    logger.add(sink, format=logs.ISO8601_LOG_FORMAT, colorize=True)
    logger.opt(colors=True).info("<red>{}</red>", "typed\x1b[2J\n" + FORGED)
    logger.remove()
    logger.configure(patcher=lambda _record: None)
    text = sink.getvalue()
    check(re.sub(r"\x1b\[[0-9;]*m", "", text))
    assert "typed\\x1b[2J\n    2026" in text


def test_syntax_error_source_line_is_escaped(log_file: Path) -> None:
    try:
        compile(f"x = \x1b[2J{FORGED}", "<lan>", "exec")
    except SyntaxError:
        logger.exception("failed")
    text = read(log_file)
    check(text)
    assert "SyntaxError" in text and "x = \\x1b[2J2026-01-01T00:00:00.000Z" in text


@pytest.mark.parametrize("char", BAD)
def test_exception_group_members_are_escaped(log_file: Path, char: str) -> None:
    try:
        raise ExceptionGroup("group", [ValueError(f"first{char}{FORGED}"), KeyError(f"second{char}{FORGED}")])
    except ExceptionGroup:
        logger.exception("failed")
    text = read(log_file)
    check(text)
    assert "ValueError: first" in text and "KeyError: " in text and "second" in text


def test_long_and_cyclic_exception_chains_are_logged(log_file: Path) -> None:
    error: BaseException = ValueError("link 0")
    for number in range(1, 1500):
        newer = ValueError(f"link {number}")
        newer.__context__ = error
        error = newer
    first, second = KeyError("cycle a"), KeyError("cycle b")
    first.__context__, second.__context__ = second, first
    for raised in (error, first):
        try:
            raise raised
        except BaseException:  # pylint: disable=broad-except
            logger.exception("failed")
    text = read(log_file)
    assert "ValueError: link 0\n" in text and "ValueError: link 1499\n" in text
    assert "KeyError: 'cycle a'" in text and "KeyError: 'cycle b'" in text
