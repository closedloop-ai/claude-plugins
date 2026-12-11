---
name: pixel-parity
description: Compare explicitly selected screenshot targets pixel for pixel or prove that two captures of unchanged code are deterministic. Use it for exact visual parity and small viewing crops.
---

# Pixel parity

Use the repository's capture adapter for the changed screens and states. Ask
it to capture each target under the same viewport, seeded data, clock, flags,
and browser settings on both sides. Use a region capture when the check is
limited to one element. The capture adapter owns application and browser
startup.

Make a JSON target list next to the captures. Each item has an `id` that
identifies the screen, state, and region, plus `before` and `after` PNG paths
relative to the list. Use 8-bit RGB or RGBA non-interlaced PNGs.

```json
[
  {"id": "list-menu-open", "before": "base/list-menu.png", "after": "head/list-menu.png"}
]
```

```sh
node <skill-dir>/scripts/pixel-parity.mjs compare <targets.json> <output-dir>
```

To prove determinism, make two independent captures of the same revision at
different wall-clock times with the pinned inputs above and use `prove` in
place of `compare`. Each target in the list must have both captures.

Read `verdicts.txt` first. If any target differs, inspect only the crop
named under `images/`. Every pixel is compared at full resolution. The crop
is for viewing and is at most 800 pixels wide. `report.html` links the
full-resolution captures and diff for a person. `results.json` retains
the encoded and pixel hashes for each capture; rerun with the same output
directory to reuse comparisons whose input bytes and artifacts match.

Exit 0 means every target matched, 1 means a target differed or was missing,
and 2 means the command could not read the target list or write the report.
