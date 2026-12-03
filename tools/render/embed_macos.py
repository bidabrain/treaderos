#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Produce the same binary start/end symbols as GNU ld -r -b binary on macOS."""
import json
from pathlib import Path
import subprocess
import sys

source, stem, output = sys.argv[1:]
assembly = Path(output).with_suffix(".S")
assembly.write_text(
    ".section __TEXT,__const\n"
    f".globl _binary_{stem}_start\n.globl _binary_{stem}_end\n"
    f"_binary_{stem}_start:\n.incbin {json.dumps(str(Path(source).resolve()), ensure_ascii=False)}\n"
    f"_binary_{stem}_end:\n"
)
subprocess.run(["cc", "-c", str(assembly), "-o", output], check=True)
