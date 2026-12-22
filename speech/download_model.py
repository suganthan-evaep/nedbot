"""Download the Whisper model once into speech/models/. `npm run speech:setup` runs this.

The service itself never goes online: it only loads what this script saved.
"""

import sys
from pathlib import Path

from huggingface_hub import snapshot_download

# Pinned to an exact revision, so a changed upstream repository can't change what we run.
REPO = "Systran/faster-whisper-small"
REVISION = "536b0662742c02347bc0e980a01041f333bce120"
FILES = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]
TARGET = Path(__file__).resolve().parent / "models" / "small"


def main() -> None:
    print(f"Downloading {REPO} (about 480 MB) to {TARGET}")
    snapshot_download(REPO, revision=REVISION, allow_patterns=FILES, local_dir=TARGET)
    missing = [name for name in FILES if not (TARGET / name).is_file()]
    if missing:
        sys.exit(f"Download incomplete, missing: {', '.join(missing)}")
    print("Model ready.")


if __name__ == "__main__":
    main()
