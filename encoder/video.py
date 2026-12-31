"""Stream video through FFmpeg, keeping the high-resolution master off disk."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, ExitStack
import json
import subprocess

import numpy as np

from banks import (
    COLUMNS, FILES, FPS, FRAMES, GROUPS, HEIGHT, QUANTIZERS, WIDTH, edges, make_guide,
)

FFMPEG = [
    "ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-xerror",
    "-threads", "1", "-filter_threads", "1",
]
RAW = ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-framerate", str(FPS)]
# Match the reference projection raster used for the published measurements.
REF_WIDTH, REF_HEIGHT = 5124, 2562


def source_command(args, reference=False):
    """Normalize video to a square-pixel, 20 fps I420 panorama."""
    command = FFMPEG.copy()
    filters = []
    if args.raw:
        command += RAW + ["-s", f"{WIDTH}x{HEIGHT}"]
    else:
        probe = [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height", "-of", "json", str(args.input.resolve()),
        ]
        streams = json.loads(subprocess.check_output(probe))["streams"]
        if not streams or streams[0]["width"] != 2 * streams[0]["height"]:
            raise ValueError("Input must have a 2:1 equirectangular video track")
        filters += [f"fps={FPS}", f"scale={WIDTH}:{HEIGHT}:flags=lanczos", "setsar=1",
                    "format=yuv420p"]
    if args.start:
        command += ["-ss", str(args.start)]
    command += ["-i", str(args.input.resolve()), "-map", "0:v:0", "-an"]
    if reference:
        filters += [f"scale={REF_WIDTH}:{REF_HEIGHT}:flags=lanczos", "format=yuv420p",
                    "extractplanes=y"]
    if filters:
        command += ["-vf", ",".join(filters)]
    return command + [
        "-frames:v", str(FRAMES * GROUPS), "-pix_fmt", "gray" if reference else "yuv420p",
        "-fps_mode", "passthrough", "-threads", "1", "-f", "rawvideo", "pipe:1",
    ]


@contextmanager
def images(command, label):
    """Read exact frame sizes and reject a short source or failed decoder."""
    process = subprocess.Popen(command, stdout=subprocess.PIPE)

    def read(array):
        if process.stdout.readinto(array) != array.nbytes:
            raise ValueError(f"Short read from {label}. Supply ten complete seconds of video.")

    try:
        yield read
        if process.stdout.read(1):
            raise ValueError(f"Unexpected trailing frames from {label}")
        if process.wait():
            raise ValueError(f"FFmpeg failed for {label}")
    finally:
        if process.poll() is None:
            process.kill()
        process.stdout.close()
        process.wait()


def sampler(width, height, u, v):
    """Bilinear luma at normalized cell centers, with clamping at tile edges."""
    def axis(size, coords):
        pos = np.clip(size * coords - np.float32(0.5), 0, size - 1)
        first = pos.astype(np.intp)
        fraction = pos - first.astype(np.float32)
        return first, np.minimum(first + 1, size - 1), fraction

    x0, x1, dx = axis(width, u)
    y0, y1, dy = (a[:, None] for a in axis(height, v))

    def sample(plane):
        top = (1 - dx) * plane[..., y0, x0] + dx * plane[..., y0, x1]
        bottom = (1 - dx) * plane[..., y1, x0] + dx * plane[..., y1, x1]
        return (1 - dy) * top + dy * bottom

    return sample


def reference_samples(args, centers):
    """Sample the same 8-pixel lattice as the tile guide, in tile order."""
    cols = COLUMNS[args.tiles]
    rows = cols // 2
    side = len(centers)
    if args.smoke:
        edge = WIDTH // cols
        sample = sampler(edge, edge, centers, centers)
        luma = pattern(edge)[:, :edge * edge].reshape(FRAMES, edge, edge)
        return sample(luma)[None, None, ...]

    def coords(n):
        return ((np.arange(n, dtype=np.float32)[:, None] + centers) / n).ravel()

    sample = sampler(REF_WIDTH, REF_HEIGHT, coords(cols), coords(rows))
    frame = np.empty((REF_HEIGHT, REF_WIDTH), dtype=np.uint8)
    reference = np.empty((GROUPS, args.tiles, FRAMES, side, side), dtype=np.float32)
    with images(source_command(args, reference=True), "the reference video") as read:
        for group in range(GROUPS):
            for k in range(FRAMES):
                read(frame)
                grid = sample(frame).reshape(rows, side, cols, side)
                reference[group, :, k] = grid.transpose(0, 2, 1, 3).reshape(args.tiles, side, side)
    return reference


def measure(args, streams, prices):
    """Decode every prediction chain and measure the four tile quadrants."""
    print("Sampling reference luma", flush=True)
    edge = WIDTH // COLUMNS[args.tiles]
    centers = (np.arange(4, edge, 8, dtype=np.float32)) / edge
    reference = reference_samples(args, centers)
    groups, tiles = reference.shape[:2]
    half = len(centers) // 2
    errors = np.empty((groups, tiles, len(streams), 2, 2), dtype=np.float64)
    for tier, stream in enumerate(streams):
        print(f"Measuring tier {tier + 1}/{len(streams)}", flush=True)
        size = stream.profile["edge"]
        sample = sampler(size, size, centers, centers)
        pictures = np.empty((FRAMES, size, size), dtype=np.uint8)
        command = FFMPEG + [
            "-f", "hevc", "-i", str(stream.path.resolve()), "-vf", "extractplanes=y",
            "-pix_fmt", "gray", "-threads", "1", "-fps_mode", "passthrough",
            "-frames:v", str(groups * tiles * FRAMES), "-f", "rawvideo", "pipe:1",
        ]
        with images(command, stream.path.name) as read:
            for group in range(groups):
                for tile in range(tiles):
                    read(pictures)
                    delta = sample(pictures).astype(np.float64) - reference[group, tile]
                    quadrants = delta.reshape(FRAMES, 2, half, 2, half)
                    errors[group, tile, tier] = np.mean(quadrants ** 2, axis=(0, 2, 4))
    return make_guide(prices, np.broadcast_to(errors, (*prices.shape, 2, 2)))


def pattern(edge):
    """One synthetic I420 group, with a moving bright bar on a colored ramp."""
    pixels = edge * edge
    result = np.empty((FRAMES, pixels * 3 // 2), dtype=np.uint8)
    x = np.arange(edge) * 128 // edge
    y = np.arange(edge)[:, None] * 60 // edge
    for k in range(FRAMES):
        luma = result[k, :pixels].reshape(edge, edge)
        luma[:] = 18 + x + y
        luma[:, k * edge // 12:(k + 2) * edge // 12] = 226
        result[k, pixels:pixels + pixels // 4] = 105
        result[k, pixels + pixels // 4:] = 141
    return result


def tile_blocks(args, edge):
    """Yield ten frames of one row-major tile at a time in planar I420."""
    if args.smoke:
        yield pattern(edge)
        return

    pixels = WIDTH * HEIGHT
    area = edge * edge
    group = np.empty((FRAMES, pixels * 3 // 2), dtype=np.uint8)
    tile = np.empty((FRAMES, area * 3 // 2), dtype=np.uint8)
    cols = COLUMNS[args.tiles]
    planes = []
    for scale, src, dst in [
        (1, 0, 0), (2, pixels, area), (2, pixels * 5 // 4, area * 5 // 4),
    ]:
        side = edge // scale
        plane = group[:, src:src + pixels // scale ** 2]
        split = plane.reshape(FRAMES, cols // 2, side, cols, side)
        dest = tile[:, dst:dst + side * side].reshape(FRAMES, side, side)
        planes.append((split, dest))
    with images(source_command(args), "the source video") as read:
        for g in range(GROUPS):
            read(group)
            for row in range(cols // 2):
                for col in range(cols):
                    for split, dest in planes:
                        dest[:] = split[:, row, :, col, :]
                    yield tile
            if (g + 1) % 5 == 0:
                print(f"  Submitted {g + 1}/{GROUPS} groups", flush=True)


@contextmanager
def encoder(path, frames, edge, size, qp):
    """Every ten pictures start a closed, independently decodable HEVC GOP."""
    params = (
        "aud=1:repeat-headers=1:scenecut=0:open-gop=0:keyint=10:min-keyint=10:"
        "bframes=0:ipratio=1:log-level=error:pools=none:frame-threads=1:wpp=0:"
        f"rc-lookahead=0:ref=3:qp={qp}:aq-mode=0:cutree=0:psy-rd=0.65"
    )
    command = FFMPEG + RAW + ["-s", f"{edge}x{edge}", "-i", "pipe:0"]
    if size < edge:
        command += ["-vf", f"scale={size}:{size}:flags=lanczos,setsar=1"]
    command += [
        "-frames:v", str(frames), "-c:v", "libx265", "-preset", "veryfast",
        "-profile:v", "main", "-x265-params", params,
        "-bsf:v", "filter_units=remove_types=39|40", "-fps_mode", "passthrough",
        "-f", "hevc", str(path),
    ]
    process = subprocess.Popen(command, stdin=subprocess.PIPE)
    try:
        yield process.stdin
        process.stdin.close()
        if process.wait():
            raise ValueError(f"Encoding {path.name} failed")
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()
        process.stdin.close()


def encode(args, folder):
    """Limit concurrency by rereading the source for each batch of tiers."""
    count = 1 if args.smoke else GROUPS * args.tiles
    edge = WIDTH // COLUMNS[args.tiles]
    specs = list(zip(FILES, edges(args.tiles), QUANTIZERS))
    for index in range(0, len(specs), args.jobs):
        batch = specs[index:index + args.jobs]
        print("Encoding " + ", ".join(f"{size}px QP{q}" for _, size, q in batch), flush=True)
        with ExitStack() as stack:
            pipes = [
                stack.enter_context(encoder(folder / f"{i}.hevc", count * FRAMES, edge, size, q))
                for i, size, q in batch
            ]
            pool = stack.enter_context(ThreadPoolExecutor(max_workers=len(batch)))
            for tile in tile_blocks(args, edge):
                block = memoryview(tile).cast("B")
                tasks = [pool.submit(pipe.write, block) for pipe in pipes]
                if any(task.result() != len(block) for task in tasks):
                    raise ValueError("Incomplete write to HEVC encoder")

    # A single group repeated across space and time exercises the whole bank
    # layout in a few seconds. The normal video path never replicates a group.
    if args.smoke:
        for i, _, _ in specs:
            path = folder / f"{i}.hevc"
            block = path.read_bytes()
            with path.open("ab") as out:
                for _ in range(GROUPS * args.tiles - 1):
                    out.write(block)
