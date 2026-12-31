"""Encode a ten-second equirectangular video into a PVWBA media directory."""

import argparse
import math
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from banks import COLUMNS, catalog, write_package


def options():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, nargs="?", help="2:1 equirectangular video")
    parser.add_argument("output", type=Path, help="new directory for manifest, guide and banks")
    parser.add_argument("--tiles", type=int, choices=COLUMNS, default=32)
    parser.add_argument("--start", type=float, default=0, help="starting position in seconds")
    parser.add_argument("--jobs", type=int, choices=range(1, 8), default=3,
                        help="number of concurrent tier encoders (default 3)")
    parser.add_argument("--raw", action="store_true", help="input is 5120 × 2560 I420 at 20 fps")
    parser.add_argument("--smoke", action="store_true", help="make a repeated synthetic test pattern")
    parser.add_argument("--streams", type=Path, help="skip encoding and use prepared HEVC tiers")
    parser.add_argument("--guide", type=Path, help="reuse measured guide with --streams")
    args = parser.parse_args()
    if args.smoke and (args.input or args.streams or args.guide):
        parser.error("--smoke takes only an output directory and grid options")
    if args.guide and (not args.streams or args.input):
        parser.error("--guide requires --streams and takes no input video")
    if not args.input and not (args.smoke or args.guide):
        parser.error("supply an input video or use --smoke")
    if not math.isfinite(args.start) or args.start < 0 or (not args.input and (args.start or args.raw)):
        parser.error("--start must be nonnegative, and --start and --raw require an input")
    if args.input and not args.input.is_file():
        parser.error(f"input file missing: {args.input}")
    if args.output.exists() or args.output.is_symlink():
        parser.error(f"choose a new output directory: {args.output} already exists")
    return args


def main(args):
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output.parent, prefix=".pvwba-") as work:
        work = Path(work)
        folder = args.streams or work
        if not args.streams:
            from video import encode
            encode(args, folder)
        streams, prices = catalog(folder, args.tiles)
        if args.guide:
            guide = args.guide.read_bytes()
        else:
            from video import measure
            guide = measure(args, streams, prices)
        package = work / "package"
        package.mkdir()
        write_package(package, streams, prices, guide)
        package.rename(args.output)
        print(f"Wrote {args.output} with {args.tiles} tiles and {len(guide):,} guide bytes")
        minimum = prices.min(axis=2).sum(axis=1).max()
        fallback = prices[:, :, 0].sum(axis=1).max()
        print(f"Peak minimum video budget: {minimum:,} bytes/group")
        print(f"Peak tier-0 fallback cost: {fallback:,} bytes/group")


if __name__ == "__main__":
    try:
        main(options())
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Encoding failed: {exc}")
