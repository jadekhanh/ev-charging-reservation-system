"""Scans a `docker save` archive (stdin), including every layer, for secret values.

  docker save IMAGE | python3 -I scan_image_archive.py PATTERNS_FILE [PATH_SUFFIX ...]

PATTERNS_FILE: one literal per line (at least 8 characters each). Every file in every layer
(also files deleted by a later layer) and the image config are searched for the literals; PATH_SUFFIX
arguments also flag any file whose path ends with them (for example `app/.env`).
Exit 0 = clean, 1 = found (prints where, never what), 2 = could not scan (fails closed).
"""
import bz2
import gzip
import io
import lzma
import sys
import tarfile

CHUNK = 1 << 20
MAX_DEPTH = 4


class Prefixed(io.RawIOBase):
    """A file object that replays already-read bytes before the rest of the stream."""

    def __init__(self, prefix, rest):
        self.prefix, self.rest = prefix, rest

    def readable(self):
        return True

    def readinto(self, buffer):
        if self.prefix:
            n = min(len(buffer), len(self.prefix))
            buffer[:n] = self.prefix[:n]
            self.prefix = self.prefix[n:]
            return n
        data = self.rest.read(len(buffer))
        buffer[: len(data)] = data
        return len(data)


def is_tar(head):
    return head[257:262] == b"ustar"


def decompressor(head, stream):
    """The decompressing stream for gzip/bzip2/xz data, or None for anything else."""
    raw = io.BufferedReader(Prefixed(head, stream))
    if head[:2] == b"\x1f\x8b":
        return gzip.GzipFile(fileobj=raw)
    if head[:3] == b"BZh":
        return bz2.BZ2File(raw)
    if head[:6] == b"\xfd7zXZ\x00":
        return lzma.LZMAFile(raw)
    return None


def scan_plain(head, handle, patterns, name, hits):
    longest = max(len(p) for p in patterns)
    tail = b""
    data = head
    while data:
        window = tail + data
        if any(p in window for p in patterns):
            hits.append("secret value in " + name)
            return
        tail = window[-(longest - 1):] if longest > 1 else b""
        data = handle.read(CHUNK)


def scan_stream(stream, patterns, suffixes, where, depth, hits):
    with tarfile.open(fileobj=stream, mode="r|*") as archive:
        for member in archive:
            if not member.isfile():
                continue
            name = "%s/%s" % (where, member.name.lstrip("./"))
            if any(member.name.lstrip("./").endswith(suffix) for suffix in suffixes):
                hits.append("credential-like path in " + name)
            scan_member(archive.extractfile(member), patterns, suffixes, name, depth, hits)


def scan_member(handle, patterns, suffixes, name, depth, hits):
    """Compressed files are decompressed (any depth up to MAX_DEPTH) and scanned as what they contain:
    a nested tar is walked member by member, anything else (a plain .gz, say) as one stream."""
    head = handle.read(512)
    while depth < MAX_DEPTH:
        inner = decompressor(head, handle)
        if inner is None:
            break
        depth += 1
        handle = inner
        head = handle.read(512)
    if depth < MAX_DEPTH and is_tar(head):
        scan_stream(Prefixed(head, handle), patterns, suffixes, name, depth + 1, hits)
    else:
        scan_plain(head, handle, patterns, name, hits)


def main():
    try:
        with open(sys.argv[1], "rb") as handle:
            patterns = [line.rstrip(b"\r\n") for line in handle if line.strip()]
        if not patterns or any(len(p) < 8 for p in patterns):
            raise ValueError("patterns must be non-empty and at least 8 characters")
        hits = []
        scan_stream(sys.stdin.buffer, patterns, sys.argv[2:], "image", 0, hits)
    except Exception as error:
        print("scan_image_archive: could not scan (%s)" % type(error).__name__, file=sys.stderr)
        sys.exit(2)
    for hit in hits:
        print("scan_image_archive: " + hit, file=sys.stderr)
    sys.exit(1 if hits else 0)


main()
