#!/usr/bin/env python3
"""Merge OpenRig's herdr-app key bindings (keys.openrig.json) into the person's keys.json.

    python3 merge-keys.py <keys.openrig.json> <~/.config/herdr-app/keys.json>

Adds each OpenRig binding that is missing. A key the person already binds to something else is left as it is and
reported as a conflict. A key the person binds in the `terminal` section is reported too: a terminal binding wins over
a layout's while a terminal has focus, so it shadows OpenRig's there (a `global` binding doesn't: the layout's wins). The person's file is only
written when something was added; the previous copy is kept beside it as keys.json.bak-openrig-<time>.

Herdr upgrades an UNTOUCHED keys.json to each release's default shortcuts; once edited, the file is the person's and new
defaults must be added by hand. So the first merge ends those automatic upgrades for this file. A missing keys.json is
not created (a file holding only OpenRig's keys might stand in for Herdr's whole default map): start herdr-app once so
it writes its own, then run this again.

Exit status: 0 (merged or nothing to do), 1 (no keys.json, or a file could not be read or parsed; nothing written).
"""
import json
import os
import sys
import time

# Sections whose binding wins over a layout section's (only `terminal`, while a terminal has focus).
SHADOWING = ("terminal",)


def merge(ours, theirs):
    """Returns (merged dict, added [(section, key)], conflicts [(section, key, theirs, ours)], shadowed [(where, key)])."""
    merged = {section: dict(keys) for section, keys in theirs.items()}
    added, conflicts, shadowed = [], [], []
    for section, keys in ours.items():
        target = merged.setdefault(section, {})
        for key, action in keys.items():
            if key not in target:
                target[key] = action
                added.append((section, key))
            elif target[key] != action:
                conflicts.append((section, key, target[key], action))
            for other in SHADOWING:
                if other != section and key in (theirs.get(other) or {}):
                    shadowed.append((other, key))
    return merged, added, conflicts, shadowed


def main(argv):
    if len(argv) != 3:
        print(__doc__.strip(), file=sys.stderr)
        return 1
    src, dst = argv[1], argv[2]
    try:
        with open(src, encoding="utf-8") as f:
            ours = json.load(f)
    except (OSError, ValueError) as e:
        print(f"merge-keys: cannot read {src}: {e}", file=sys.stderr)
        return 1
    if not os.path.exists(dst):
        print(f"merge-keys: {dst} doesn't exist; start herdr-app once so it writes its defaults, then run this again. "
              "Nothing written.", file=sys.stderr)
        return 1
    try:
        with open(dst, encoding="utf-8") as f:
            original = f.read()
        theirs = json.loads(original) if original.strip() else {}
    except (OSError, ValueError) as e:
        print(f"merge-keys: cannot read {dst}: {e}; nothing written", file=sys.stderr)
        return 1
    if not isinstance(theirs, dict) or not all(isinstance(v, dict) for v in theirs.values()):
        print(f"merge-keys: {dst} is not a keys file (sections of key bindings); nothing written", file=sys.stderr)
        return 1

    merged, added, conflicts, shadowed = merge(ours, theirs)
    if added:
        print("note: keys.json is now edited, so Herdr no longer upgrades it to new default shortcuts by itself")
        with open(f"{dst}.bak-openrig-{time.strftime('%Y%m%d-%H%M%S')}", "w", encoding="utf-8") as f:
            f.write(original)
        tmp = f"{dst}.openrig-{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(merged, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.replace(tmp, dst)
    for section, key in added:
        print(f"added {section} {key}: {json.dumps(merged[section][key])}")
    for section, key, have, want in conflicts:
        print(f"CONFLICT {section} {key}: kept yours {json.dumps(have)}; OpenRig's is {json.dumps(want)}")
    for where, key in shadowed:
        print(f"NOTE {key} is also bound in your '{where}' section, which wins while a terminal has focus")
    if not added and not conflicts:
        print("OpenRig key bindings already present")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
