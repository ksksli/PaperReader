"""Windows Credential Manager storage (stdlib ``ctypes`` only).

Ported from the legacy Qt client (``desktop/credentials.py``): generic
credential type 1, ``PERSIST_LOCAL_MACHINE`` (2), the secret is stored as a
UTF-16LE blob, and ``ERROR_NOT_FOUND`` (1168) reads as an empty string.  There
is **no** plaintext fallback and nothing here logs, echoes or persists the
secret anywhere else.
"""
from __future__ import annotations

import ctypes
import os
from ctypes import wintypes

ERROR_NOT_FOUND = 1168
CRED_TYPE_GENERIC = 1
CRED_PERSIST_LOCAL_MACHINE = 2
_USERNAME = "PaperReader"


class Credential(ctypes.Structure):
    _fields_ = [
        ("Flags", wintypes.DWORD),
        ("Type", wintypes.DWORD),
        ("TargetName", wintypes.LPWSTR),
        ("Comment", wintypes.LPWSTR),
        ("LastWritten", wintypes.FILETIME),
        ("CredentialBlobSize", wintypes.DWORD),
        ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
        ("Persist", wintypes.DWORD),
        ("AttributeCount", wintypes.DWORD),
        ("Attributes", ctypes.c_void_p),
        ("TargetAlias", wintypes.LPWSTR),
        ("UserName", wintypes.LPWSTR),
    ]


_API = None


def available():
    """True when the Windows credential APIs can be used on this platform."""
    return os.name == "nt" and hasattr(ctypes, "WinDLL")


def _api():
    global _API
    if not available():
        raise OSError("凭据管理器仅支持 Windows。")
    if _API is None:
        api = ctypes.WinDLL("Advapi32.dll", use_last_error=True)
        api.CredWriteW.argtypes = [ctypes.POINTER(Credential), wintypes.DWORD]
        api.CredReadW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.POINTER(ctypes.POINTER(Credential)),
        ]
        api.CredDeleteW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD]
        api.CredFree.argtypes = [ctypes.c_void_p]
        _API = api
    return _API


def _check_platform():
    if not available():
        raise OSError("凭据管理器仅支持 Windows。")


def write(target, secret):
    """Store ``secret`` for ``target``; raises OSError on failure."""
    _check_platform()
    blob = secret.encode("utf-16-le")
    if blob:
        buffer = (ctypes.c_ubyte * len(blob)).from_buffer_copy(blob)
    else:
        buffer = ctypes.cast(ctypes.c_void_p(), ctypes.POINTER(ctypes.c_ubyte))
    credential = Credential(
        Type=CRED_TYPE_GENERIC,
        TargetName=target,
        CredentialBlobSize=len(blob),
        CredentialBlob=buffer,
        Persist=CRED_PERSIST_LOCAL_MACHINE,
        UserName=_USERNAME,
    )
    if not _api().CredWriteW(ctypes.byref(credential), 0):
        raise ctypes.WinError(ctypes.get_last_error())


def read(target):
    """Return the stored secret, or ``""`` when no credential exists."""
    _check_platform()
    pointer = ctypes.POINTER(Credential)()
    api = _api()
    if not api.CredReadW(target, CRED_TYPE_GENERIC, 0, ctypes.byref(pointer)):
        error = ctypes.get_last_error()
        if error == ERROR_NOT_FOUND:
            return ""
        raise ctypes.WinError(error)
    try:
        blob = ctypes.string_at(
            pointer.contents.CredentialBlob, pointer.contents.CredentialBlobSize
        )
        return blob.decode("utf-16-le")
    finally:
        api.CredFree(pointer)


def delete(target):
    """Delete ``target``; a missing credential is not an error."""
    _check_platform()
    api = _api()
    if not api.CredDeleteW(target, CRED_TYPE_GENERIC, 0):
        error = ctypes.get_last_error()
        if error != ERROR_NOT_FOUND:
            raise ctypes.WinError(error)
