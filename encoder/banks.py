"""Read independent Annex B access units and write indexed PVWBA groups."""

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
import subprocess

import numpy as np

WIDTH, HEIGHT = 5120, 2560
FPS, GROUPS, FRAMES = 20, 20, 10
COLUMNS = {8: 4, 32: 8, 50: 10, 128: 16}
QUANTIZERS = (43, 41, 38, 31, 34, 37, 40)
# Input stream filenames follow ascending nominal picture quality.
# The selector reserves indices 3 through 6 for increasing native quantizers.
FILES = (0, 1, 2, 6, 5, 4, 3)
AUD = bytes.fromhex("000000014601")
MAGIC = b"PVB\x02"


def edges(tiles):
    full = WIDTH // COLUMNS[tiles]
    return [round(full * scale / 2) * 2 for scale in (0.2, 0.35, 0.5)] + [full] * 4


def metadata(data):
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


@dataclass
class Stream:
    path: Path
    profile: dict
    offsets: np.ndarray


def inspect(first, edge, qp):
    """Use the coded edge for configuration and the cropped edge for output."""
    command = [
        "ffprobe", "-v", "error", "-threads", "1", "-f", "hevc",
        "-show_entries", "stream=width,height,coded_width,coded_height,level,profile",
        "-of", "json", "pipe:0",
    ]
    tracks = json.loads(subprocess.check_output(command, input=first)).get("streams", [])
    required = {"profile", "width", "height", "coded_width", "coded_height", "level"}
    if not tracks or not required <= tracks[0].keys():
        raise ValueError("Could not inspect the first HEVC picture")
    info = tracks[0]
    if (info["profile"] != "Main" or info["width"] != edge or info["height"] != edge
            or info["coded_width"] != info["coded_height"]):
        raise ValueError(f"Expected a {edge} × {edge} HEVC Main tile, found {info}")
    if info["coded_width"] != (edge + 7) // 8 * 8 or info["level"] not in (30, 60, 63, 90, 93, 120):
        raise ValueError(f"Unsupported HEVC configuration for this player: {info}")
    return {"edge": edge, "codedEdge": info["coded_width"], "level": info["level"], "qp": qp}


def index_stream(path, tiles, edge, qp):
    """Validate the closed IP structure before allowing cross-tier switching."""
    data = path.read_bytes()
    starts = [m.start() for m in re.finditer(AUD, data)] + [len(data)]
    count = GROUPS * tiles * FRAMES
    if len(starts) != count + 1 or starts[0] != 0:
        raise ValueError(f"{path.name} must contain {count} AUD-delimited pictures")
    parameters = None
    for i, (start, end) in enumerate(zip(starts, starts[1:])):
        if not 6 < end - start < 1 << 24:
            raise ValueError(f"Invalid size for picture {i} in {path.name}")
        unit = data[start:end]
        nals = list(re.finditer(b"\x00\x00\x01(.)", unit, re.S))
        kinds = [nal.group(1)[0] >> 1 & 63 for nal in nals]
        if i % FRAMES:
            valid = kinds == [35, 1]
        else:
            valid = kinds in ([35, 32, 33, 34, 19], [35, 32, 33, 34, 20])
        if not valid:
            raise ValueError(f"Unexpected NAL units {kinds} in {path.name} picture {i}")
        if i % FRAMES == 0:
            # A single configuration describes each tier throughout the clip.
            headers = unit[nals[1].start():nals[4].start()]
            if parameters is None:
                parameters = headers
            elif headers != parameters:
                raise ValueError(f"HEVC parameter sets changed in {path.name} picture {i}")
    profile = inspect(data[:starts[1]], edge, qp)
    return Stream(path, profile, np.array(starts, dtype=np.int64))


def catalog(folder, tiles):
    streams = [
        index_stream(folder / f"{i}.hevc", tiles, edge, qp)
        for i, edge, qp in zip(FILES, edges(tiles), QUANTIZERS)
    ]
    costs = np.stack([
        np.diff(stream.offsets).reshape(GROUPS, tiles, FRAMES).sum(axis=2)
        for stream in streams
    ], axis=2)
    return streams, costs


def make_guide(prices, errors):
    """Store ten-picture tier prices and four square-root-companded errors."""
    if errors.shape != (*prices.shape, 2, 2) or not np.isfinite(errors).all() or errors.min() < 0:
        raise ValueError("Invalid quadrant measurements")
    quantized = np.clip(np.rint(np.sqrt(errors) * (255 / 40)), 0, 255)
    return MAGIC + prices.astype("<u4").tobytes() + quantized.astype("u1").tobytes()


def write_package(directory, streams, prices, guide):
    groups, tiles, levels = prices.shape
    n = prices.size
    if len(guide) != 4 + n * 8 or not guide.startswith(MAGIC):
        raise ValueError("Guide has the wrong signature, subdivision or tile count")
    recorded = np.frombuffer(guide, dtype="<u4", count=n, offset=4)
    if not np.array_equal(recorded, prices.ravel()):
        raise ValueError("Guide prices do not match the supplied HEVC streams")

    bank_dir = directory / "banks"
    bank_dir.mkdir()
    (directory / "guide.bin").write_bytes(guide)
    count = tiles * FRAMES
    header = 4 * (levels * count + 1)
    banks = []
    for group in range(groups):
        payload = bytearray()
        offsets = [header]
        for stream in streams:
            first = group * count
            indices = stream.offsets[first:first + count + 1]
            start = int(indices[0])
            size = int(indices[-1]) - start
            with stream.path.open("rb") as source:
                source.seek(start)
                payload.extend(source.read(size))
            offsets.extend(offsets[-1] + indices[1:] - start)
        if header + len(payload) != offsets[-1] or len(payload) != prices[group].sum():
            raise ValueError(f"Truncated media at group {group}")
        if offsets[-1] > 64 * 1024 * 1024:
            raise ValueError(f"Group {group} exceeds the server's 64 MiB bank limit")
        data = np.array(offsets, dtype="<u4").tobytes() + payload
        (bank_dir / f"{group}.bin").write_bytes(data)
        banks.append(metadata(data))

    cols = COLUMNS[tiles]
    manifest = {
        "version": 1, "tiles": tiles, "columns": cols, "rows": cols // 2,
        "width": WIDTH, "height": HEIGHT, "fps": FPS,
        "groups": groups, "framesPerGroup": FRAMES,
        "levels": [stream.profile for stream in streams],
        "guide": metadata(guide), "banks": banks,
    }
    (directory / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
