"""Explicit, non-recursive Windows recycle-bin operation.

Ported from the legacy Qt client (``desktop/file_operations.py``).  Only
existing ``*.pdf`` files are accepted; anything else raises ``OSError`` before
the shell is touched, so a caller can never widen this into "delete whatever
was passed".  ``SHFileOperationW`` with ``FO_DELETE`` + ``ALLOWUNDO`` sends the
files to the recycle bin instead of deleting them permanently.
"""
from __future__ import annotations

import ctypes
import os
from ctypes import wintypes
from pathlib import Path


class _Operation(ctypes.Structure):
    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("wFunc", wintypes.UINT),
        ("pFrom", wintypes.LPCWSTR),
        ("pTo", wintypes.LPCWSTR),
        ("fFlags", wintypes.WORD),
        ("aborted", wintypes.BOOL),
        ("mappings", ctypes.c_void_p),
        ("title", wintypes.LPCWSTR),
    ]


FO_DELETE = 3
FOF_ALLOWUNDO = 0x0040


def recycle_files(paths):
    """Send ``paths`` to the recycle bin; raises ``OSError`` on any failure."""
    existing = []
    for path in paths:
        path = Path(path).resolve()
        if path.exists():
            if not path.is_file() or path.suffix.lower() != ".pdf":
                raise OSError("仅允许删除已关联的 PDF 文件。")
            existing.append(str(path))
    if not existing:
        return
    if os.name != "nt":
        raise OSError("回收站操作仅支持 Windows。")
    source = ctypes.create_unicode_buffer("\0".join(existing) + "\0\0")
    # FO_DELETE + ALLOWUNDO: Windows recycles rather than permanently deletes.
    operation = _Operation(
        None, FO_DELETE, ctypes.cast(source, wintypes.LPCWSTR), None, FOF_ALLOWUNDO, False, None, None
    )
    shell = ctypes.WinDLL("shell32", use_last_error=True)
    shell.SHFileOperationW.argtypes = [ctypes.POINTER(_Operation)]
    shell.SHFileOperationW.restype = ctypes.c_int
    result = shell.SHFileOperationW(ctypes.byref(operation))
    if result or operation.aborted:
        raise OSError("操作已取消。" if operation.aborted else "Windows 错误 %s" % (result,))
