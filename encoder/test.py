"""Run with Python 3, NumPy, FFmpeg with libx265, ffprobe and Node.js 24."""

import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import numpy as np

from banks import COLUMNS, QUANTIZERS, edges, index_stream, make_guide, write_package
from video import sampler

HERE = Path(__file__).resolve().parent
SCRIPT = str(HERE / "encode.py")


class EncoderTest(unittest.TestCase):
    def test_four_grid_ladders(self):
        for count, widths in [
            (8, [256, 448, 640, 1280]),
            (32, [128, 224, 320, 640]),
            (50, [102, 180, 256, 512]),
            (128, [64, 112, 160, 320]),
        ]:
            self.assertEqual(edges(count), widths[:3] + [widths[3]] * 4)

    def test_bilinear_samples_and_boundaries(self):
        uv = np.array([0, 0.5, 1], dtype=np.float32)
        sample = sampler(2, 2, uv, uv)
        values = sample(np.array([[0, 40], [60, 100]], dtype=np.uint8))
        np.testing.assert_array_equal(values, [[0, 20, 40], [30, 50, 70], [60, 80, 100]])

    def test_guide_encoding_and_price_mismatch(self):
        prices = np.array([[[258]]])
        errors = np.array([[[[[0, 400], [1600, 2000]]]]])
        guide = make_guide(prices, errors)
        self.assertEqual(guide, b"PVB\x02\x02\x01\0\0\0\x80\xff\xff")
        with TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, "prices"):
                write_package(Path(tmp), [], prices + 1, guide)
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_configuration_change_is_rejected(self):
        def unit(nal):
            return b"\x00\x00\x00\x01" + bytes([nal * 2, 1, 0x80])

        key = b"".join(map(unit, [35, 32, 33, 34, 20]))
        group = key + (unit(35) + unit(1)) * 9
        changed = group.replace(unit(33), unit(33) + b"\x42")
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "changed.hevc"
            source.write_bytes(group * 159 + changed)
            with self.assertRaisesRegex(ValueError, "parameter sets changed"):
                index_stream(source, 8, 256, 43)

    def test_short_source_is_rejected_without_an_output_package(self):
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "blank.yuv"
            source.touch()
            target = Path(tmp) / "result"
            run = subprocess.run(
                [sys.executable, "-B", SCRIPT, "--raw", "--jobs", "1", str(source), str(target)],
                capture_output=True, text=True,
            )
            self.assertNotEqual(run.returncode, 0)
            self.assertIn("Short read", run.stderr)
            self.assertEqual(list(Path(tmp).iterdir()), [source])

    def test_generated_packages_open_in_the_server(self):
        script = """
          import { loadMedia, price } from './server/media.mjs'
          import { validateManifest } from './player/receiver.mjs'
          import assert from 'node:assert/strict'
          const media = loadMedia(process.argv[1])
          validateManifest(media.manifest)
          for (let group = 0; group < media.banks.length; group++) {
            const bank = media.banks[group]
            const expected = price(media.floor, media.prices[group])
            let bytes = 0
            for (let tile = 0; tile < media.manifest.tiles; tile++) {
              for (let k = 0; k < 10; k++) bytes += bank(0, tile, k).length
            }
            assert.equal(bytes, expected)
          }
        """
        for tiles in COLUMNS:
            with self.subTest(tiles=tiles), TemporaryDirectory() as tmp:
                folder = Path(tmp) / "generated"
                subprocess.run([
                    sys.executable, "-B", SCRIPT, "--tiles", str(tiles), "--smoke", "--jobs", "1", str(folder),
                ], check=True)
                manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
                self.assertEqual(manifest["tiles"], tiles)
                self.assertEqual([x["edge"] for x in manifest["levels"]], edges(tiles))
                self.assertEqual([x["qp"] for x in manifest["levels"]], list(QUANTIZERS))
                self.assertEqual(manifest["guide"]["bytes"], 4 + 1120 * tiles)
                self.assertEqual(len(manifest["banks"]), 20)
                subprocess.run(["node", "--input-type=module", "-e", script, str(folder)],
                               cwd=HERE.parent, check=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
