#!/usr/bin/env bash
# Fetch the Egyptian code-switching voice model and build its phonemiser.
# Everything lands in FAHM_TINYVOCA_DIR (default ~/tiny-voca) so the workflow can
# cache it: the model is 106 MB and the espeak-ng fork takes about fifteen seconds to
# build, which is worth not paying on every five-minute tick.
set -euo pipefail
DIR="${FAHM_TINYVOCA_DIR:-$HOME/tiny-voca}"
REPO="oddadmix/tiny-voca-neural-egyptian-code-switching"
mkdir -p "$DIR"

if [ ! -f "$DIR/tiny-voca-neural-egyptian-code-switching.pt" ]; then
  python3 - "$DIR" "$REPO" <<'PY'
import json, os, sys, urllib.request

where, repo = sys.argv[1], sys.argv[2]
api = "https://huggingface.co/api/models/" + repo
listing = json.load(urllib.request.urlopen(urllib.request.Request(api, headers={"User-Agent": "fahm"}), timeout=60))
skip = (".gitattributes", "README.md", "LICENSE")
for name in [s["rfilename"] for s in listing["siblings"]]:
    if name.startswith("samples/") or name in skip:
        continue
    path = os.path.join(where, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if not os.path.exists(path):
        urllib.request.urlretrieve("https://huggingface.co/" + repo + "/resolve/main/" + name, path)
print("model files in place")
PY
fi

if [ ! -x "$DIR/espeak-arz/build/src/espeak-ng" ]; then
  mkdir -p "$DIR/espeak-arz"
  tar xzf "$DIR/espeak-ng-arz.tar.gz" -C "$DIR/espeak-arz"
  cmake -S "$DIR/espeak-arz" -B "$DIR/espeak-arz/build" -DCMAKE_BUILD_TYPE=Release \
        -DUSE_LIBPCAUDIO=OFF -DUSE_LIBSONIC=OFF -DUSE_MBROLA=OFF > /dev/null
  cmake --build "$DIR/espeak-arz/build" -j4 > /dev/null
fi

# Keep the qaf on the words where it has to be heard. The voice reads ق as the Cairene
# glottal stop unless its lexicon says otherwise, so the academic list is applied here,
# at install time, and then verified: a cache miss must not silently revert it.
python3 "$(dirname "$0")/qaf_words.py" --apply "$DIR"

echo "tiny-voca ready in $DIR"
