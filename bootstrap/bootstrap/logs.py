import traceback
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from loguru import Record

# Copy of commonwealth.utils.logs.escape_record, because the bootstrap image does not ship commonwealth.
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
