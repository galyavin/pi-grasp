#!/usr/bin/env python3
"""Validate the optional document runtime without loading or downloading models."""

from __future__ import annotations

import hashlib
import importlib.metadata
import pathlib
import sys
from check_platform import platform_error

MODELS = {
    "PP-OCRv6_det_small.onnx": "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f",
    "ch_ppocr_mobile_v2.0_cls_mobile.onnx": "e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c",
    "PP-OCRv6_rec_small.onnx": "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884",
}


def main() -> int:
    errors: list[str] = []
    error = platform_error()
    if error:
        errors.append(error)
    requirements = pathlib.Path(__file__).with_name("requirements.txt")
    for line in requirements.read_text(encoding="utf-8").splitlines():
        requirement = line.strip()
        if not requirement or requirement.startswith("#"):
            continue
        package, expected = requirement.split("==", 1)
        try:
            actual = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            errors.append(f"missing Python package {package}=={expected}")
            continue
        if actual != expected:
            errors.append(f"{package} is {actual}; expected {expected}")

    try:
        import pypdfium2
        import onnxruntime
        import rapidocr

        model_dir = pathlib.Path(rapidocr.__file__).parent / "models"
        for name, expected in MODELS.items():
            path = model_dir / name
            if not path.is_file():
                errors.append(f"missing bundled OCR model {name}")
                continue
            actual = hashlib.sha256(path.read_bytes()).hexdigest()
            if actual != expected:
                errors.append(f"OCR model {name} checksum mismatch")
    except (ImportError, OSError) as error:
        errors.append(f"native PDF/OCR dependencies could not load: {error}")

    if errors:
        print("Document runtime is incomplete:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        print("Run: npm run install:documents", file=sys.stderr)
        return 1
    print("Document runtime ready (PDFium 5.13.0; RapidOCR 3.9.2 bundled PP-OCRv6 models verified).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
