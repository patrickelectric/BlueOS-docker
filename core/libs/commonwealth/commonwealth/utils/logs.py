import logging
import sys
import traceback
from datetime import datetime, timezone
from logging import LogRecord
from pathlib import Path
from types import FrameType
from typing import TYPE_CHECKING, Any, Optional, TextIO, Union

from loguru import logger

if TYPE_CHECKING:
    from loguru import Record

# ISO 8601 UTC (e.g. 2026-08-11T19:15:00.123Z), with loguru's default colors.
# Tags are stripped automatically when the sink is not a terminal.
ISO8601_LOG_FORMAT = (
    "<green>{time:YYYY-MM-DDTHH:mm:ss.SSS!UTC}Z</green> | <level>{level:<8}</level> | "
    "<cyan>{name}</cyan>:<cyan>{function}</cyan>:<cyan>{line}</cyan> - <level>{message}</level>"
)

# Control characters, DEL, C1, line and paragraph separators, bidirectional overrides and the backslash, so a typed
# `\x1b` and an escaped ESC differ. LF stays, but the next line is indented, so it can not look like a new record.
ESCAPES = {code: f"\\x{code:02x}" for code in [*range(0x00, 0x09), *range(0x0B, 0x20), *range(0x7F, 0xA0)]}
ESCAPES.update({code: f"\\u{code:04x}" for code in [0x2028, 0x2029, *range(0x202A, 0x202F), *range(0x2066, 0x206A)]})
ESCAPES.update({ord("\\"): "\\\\", ord("\n"): "\n    "})


def escape_record(record: "Record") -> None:
    """Move the traceback into the message and escape it, so every sink writes the same safe text."""
    message = record["message"]
    exception = record["exception"]
    if exception is not None:
        lines = traceback.format_exception(exception.type, exception.value, exception.traceback)
        message = "\n".join([message, "".join(lines).rstrip("\n")])
        record["exception"] = None
    record["message"] = message.translate(ESCAPES)


class LogRotator:
    def __init__(self, period_seconds: int):
        self._last_time = datetime.now(timezone.utc)
        self._period_seconds = period_seconds

    def should_rotate(self, message: Any, _file: TextIO) -> bool:
        if (message.record["time"] - self._last_time).total_seconds() > self._period_seconds:
            self._last_time = datetime.now(timezone.utc)
            return True
        return False


class InterceptHandler(logging.Handler):
    def emit(self, record: LogRecord) -> None:
        # Get corresponding Loguru level if it exists
        level: Union[int, str]
        try:
            level = logger.level(record.levelname).name
        except ValueError:
            level = record.levelno

        # Find caller from where originated the logged message
        frame: Optional[FrameType]
        frame, depth = logging.currentframe(), 2
        while frame and frame.f_code.co_filename == logging.__file__:
            frame = frame.f_back
            depth += 1

        logger.opt(depth=depth, exception=record.exc_info).log(level, record.getMessage())


def get_new_log_path(service_name: str) -> Path:
    """Get default Path to a new log for a given service."""
    # Prevent problematic service names
    if service_name == "":
        raise ValueError("Service name cannot be empty")
    if "/" in service_name:
        raise ValueError("Service name cannot contain forward slash character ('/').")
    if "." in service_name:
        raise ValueError("Service name cannot contain extension-separation character ('.').")

    # Create folder for service logs if it doesn't exist yet
    default_log_folder = Path("/var/logs/blueos/services")
    service_log_folder = default_log_folder.joinpath(service_name)
    service_log_folder.mkdir(parents=True, exist_ok=True)

    # Returned log path are service-specific and store datetime information
    # ISO 8601 basic format, since the extended one is not filename friendly
    datetime_now = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return service_log_folder.joinpath(f"logfile_{datetime_now}.log")


def init_logger(service_name: str) -> None:
    try:
        logger.remove()
        logger.configure(patcher=escape_record)
        logger.add(sys.stderr, format=ISO8601_LOG_FORMAT, enqueue=True)
        logger.add(get_new_log_path(service_name), rotation="10 MB", format=ISO8601_LOG_FORMAT)
    except Exception as e:
        print(f"Error: unable to set logging path: {e}")


def stack_trace_message(error: BaseException) -> str:
    """Get string containing joined messages from all exceptions in stack trace, beginning with the most recent one."""
    message = str(error)
    sub_error = error.__cause__
    while sub_error is not None:
        message = f"{message} {sub_error}"
        sub_error = sub_error.__cause__
    return message
