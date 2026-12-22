#!/usr/bin/env python3
"""Time how long the app takes to show another thread's terminal.

Fill the first lines of two threads with one solid color each (see SKILL.md), then:

    switch-timer.py --display ID --a 68,449 --b 68,588 [--rounds 3]

ID comes from `device.sh display`; --a and --b are the tap points of the green (10,220,20) and
magenta (210,10,210) threads. Each sample is a full screencap, so a result is an interval: the
color was absent in a frame started at the lower bound and present in one finished by the upper
bound. Compare builds on the same emulator only.
"""

import argparse
import gzip
import json
import os
import subprocess
import time

COLORS = {"a": bytes([10, 220, 20, 255]) * 8, "b": bytes([210, 10, 210, 255]) * 8}

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("--display", required=True)
parser.add_argument("--a", required=True, help="x,y")
parser.add_argument("--b", required=True, help="x,y")
parser.add_argument("--rounds", type=int, default=3)
args = parser.parse_args()

serial = os.environ.get("ANDROID_SERIAL", "")
if not serial.startswith("emulator-"):
    parser.error(f"ANDROID_SERIAL must be an emulator, got {serial!r}")
adb = ["adb", "-s", serial]
points = {"a": args.a.split(","), "b": args.b.split(",")}


def sample():
    start = time.monotonic()
    # An uncompressed frame is 18 MB and takes much longer to transfer than to capture.
    packed = subprocess.check_output([*adb, "exec-out", f"screencap -d {args.display} 2>/dev/null | gzip -1"])
    end = time.monotonic()
    frame = gzip.decompress(packed)
    return start, end, {name for name, color in COLORS.items() if color in frame}


def switch(target, warm):
    if target in sample()[2]:
        raise SystemExit(f"thread {target} is already visible, or its color is on screen elsewhere")
    tapped = time.monotonic()
    subprocess.run([*adb, "shell", "input", "tap", *points[target]], check=True)
    absent = tapped
    while time.monotonic() - tapped < 15:
        start, end, seen = sample()
        if target in seen:
            low, high = round((absent - tapped) * 1000), round((end - tapped) * 1000)
            print(json.dumps({"target": target, "warm": warm, "ms": [low, high]}), flush=True)
            return
        absent = start
    raise SystemExit(f"thread {target} did not appear within 15 s")


# Start with the thread that is not open, so every tap is a real switch.
order = ("b", "a") if "a" in sample()[2] else ("a", "b")
for round_number in range(args.rounds + 1):
    for name in order:
        switch(name, warm=round_number > 0)
