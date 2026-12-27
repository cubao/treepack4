"""Compression and authenticated envelopes. One context per document."""

from __future__ import annotations

import hashlib
import os
import struct
import sys
import threading

from ._core import FormatError

if sys.platform == "emscripten":
    from ._core import Cipher, InvalidTag, ZstdCodec
else:
    import zstandard as zstd
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
    from cryptography.hazmat.primitives.kdf.argon2 import Argon2id

ENC_INFO = struct.Struct("<4B16s5I")
MAX_INDEX = 128 << 20
MAX_FILE = 512 << 20


class PasscodeError(ValueError):
    """A passcode was required, or authentication failed."""


class IntegrityError(FormatError):
    """A stored checksum does not match."""


_contexts = threading.local()


def compressor(level: int):
    if sys.platform == "emscripten":
        ctx = ZstdCodec()

        def encode(data):
            return ctx.compress(data, level)

        return encode
    return zstd.ZstdCompressor(level=level).compress


def compress(data: bytes) -> bytes:
    encode = getattr(_contexts, "encoder", None)
    if encode is None:
        encode = _contexts.encoder = compressor(3)
    return encode(data)


def frame_size(data: bytes) -> int:
    if sys.platform == "emscripten":
        return ZstdCodec.frame_size(data)
    try:
        return zstd.frame_content_size(data)
    except zstd.ZstdError as exc:
        raise FormatError("invalid zstd frame header") from exc


def decompress(data: bytes, limit: int) -> bytes:
    if not data:
        raise FormatError("missing zstd frame")
    ctx = getattr(_contexts, "decoder", None)
    if sys.platform == "emscripten":
        if ctx is None:
            ctx = _contexts.decoder = ZstdCodec()
        return ctx.decompress(data, min(limit, sys.maxsize))
    if frame_size(data) > limit:
        raise FormatError("uncompressed size exceeds limit")
    try:
        # A missing frame size must not cause unlimited allocation.
        if ctx is None:
            ctx = _contexts.decoder = zstd.ZstdDecompressor(max_window_size=128 << 20)
        return ctx.decompress(data, max_output_size=max(1, limit), allow_extra_data=False)
    except zstd.ZstdError as exc:
        raise FormatError("bad or oversized zstd frame") from exc


def check_sha(data: bytes, expected: str | bytes) -> None:
    sha = hashlib.sha256(data)
    actual = sha.digest() if isinstance(expected, bytes) else sha.hexdigest()
    if actual != expected:
        raise IntegrityError("stored SHA-256 mismatch")


def root_aad(header: bytes, generation: int, previous: int, start: int) -> bytes:
    return b"treepack-v4-root" + header + struct.pack("<QQQ", generation, previous, start)


class Crypto:
    def __init__(self, info: bytes = b"", passcode: str | None = None):
        self.info = info
        self.kdf = None
        self._cipher = None
        if not info:
            return
        if len(info) != ENC_INFO.size:
            raise FormatError("wrong EncInfo size")
        v, kdf, cipher, reserved, salt, ops, mem, iterations, reserved2, length = ENC_INFO.unpack(
            info
        )
        if (v, cipher, reserved, reserved2, length) != (1, 0, 0, 0, 32) or kdf not in (0, 1):
            raise FormatError("unsupported encryption parameters")
        if passcode is None:
            raise PasscodeError("passcode required")
        secret = passcode.encode("utf-8")
        if kdf == 0:
            self.kdf = "argon2id"
            ops = ops or 3
            mem = mem or 32768
            if ops > 16 or not 8 <= mem <= 262144:
                raise FormatError("Argon2id parameters outside resource limits")
        else:
            self.kdf = "pbkdf2"
            iterations = iterations or 1_000_000
            if iterations > 10_000_000:
                raise FormatError("PBKDF2 iterations outside resource limits")
        if sys.platform == "emscripten":
            self._cipher = (
                Cipher(secret, salt, ops, mem) if kdf == 0 else Cipher(secret, salt, iterations, 0)
            )
            return
        if kdf == 0:
            key = Argon2id(salt=salt, length=32, iterations=ops, lanes=1, memory_cost=mem).derive(
                secret
            )
        else:
            key = hashlib.pbkdf2_hmac("sha256", secret, salt, iterations, 32)
        self._cipher = ChaCha20Poly1305(key)

    @classmethod
    def new(cls, passcode: str | None, kdf: str = "argon2id") -> Crypto:
        if kdf not in ("argon2id", "pbkdf2"):
            raise ValueError("expected argon2id or pbkdf2")
        if passcode is None:
            return cls()
        if not passcode:
            raise ValueError("empty passcode")
        code, ops, mem, iters = (0, 3, 65536, 0) if kdf == "argon2id" else (1, 0, 0, 1_000_000)
        return cls(ENC_INFO.pack(1, code, 0, 0, os.urandom(16), ops, mem, iters, 0, 32), passcode)

    def seal(self, raw: bytes, aad: bytes) -> bytes:
        if self._cipher is None:
            return raw
        nonce = os.urandom(12)
        return nonce + self._cipher.encrypt(nonce, raw, aad)

    def open(self, stored: bytes, aad: bytes) -> bytes:
        if self._cipher is None:
            return stored
        if len(stored) < 28:
            raise FormatError("truncated encrypted block")
        try:
            return self._cipher.decrypt(stored[:12], stored[12:], aad)
        except InvalidTag as exc:
            raise PasscodeError("wrong passcode or damaged encrypted block") from exc
