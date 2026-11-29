#!/usr/bin/env python3
"""Local one-request PDF text/OCR worker.

Uses direct pypdfium2 and RapidOCR calls. Design informed by Hound/master-fetch
(MIT), commit 86d1b1329c0eed6133f29e3effe6a40a29f9dcdc; no donor code is copied.
Input is PDF bytes on stdin, never a URL. Models are bundled and verified at
installation, and network sockets are disabled before OCR initialization.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import math
import os
import stat
from pathlib import Path
import socket
import sys
from typing import Any

MAX_PDF_BYTES = 20_000_000
MAX_PAGES = 1_000
MAX_SELECTED_PAGES = 20
MAX_OUTPUT_CODEPOINTS = 1_000_000
MAX_RENDER_PIXELS = 8_000_000
MAX_IMAGE_BYTES = 3_000_000
MAX_IMAGE_PAGES = 3
OCR_SCALE = 2.0  # Approximately 144 dpi.


def run_file(path: str, operation: str, number: int | None, offset: int, region: dict | None = None) -> dict[str, Any]:
    """Retained sources: native fragments, OCR and rendering are independent."""
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    stream = os.fdopen(descriptor, "rb")
    try:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 128_000_000:
            raise ValueError("retained PDF exceeds file admission policy")
        if stream.read(5) != b"%PDF-":
            raise ValueError("invalid retained PDF header")
        stream.seek(0)
        import pypdfium2 as pdfium
        document = pdfium.PdfDocument(stream)
    except Exception:
        stream.close()
        raise
    try:
        total = len(document)
        if total < 1 or total > 10_000:
            raise ValueError("retained PDF page count exceeds 10000")
        result: dict[str, Any] = {"total_pages": total, "warnings": []}
        if operation == "inventory":
            outline = []
            try:
                for entry in document.get_toc():
                    if len(outline) >= 1000:
                        result["warnings"].append("outline truncated at 1000 entries")
                        break
                    destination = entry.get_dest()
                    index = destination.get_index() if destination else None
                    if index is not None and 0 <= index < total:
                        outline.append({"title": entry.get_title()[:500], "page": index + 1, "level": entry.level})
            except Exception as error:
                result["warnings"].append(f"outline unavailable: {str(error)[:300]}")
            result["outline"] = outline
            return result
        if number is None or number < 1 or number > total:
            raise ValueError("retained PDF page outside source")
        page = document[number - 1]
        try:
            result["page"] = number
            if operation == "render":
                image = render_for_ocr(page, region)
                try:
                    with BoundedImageBuffer(MAX_IMAGE_BYTES) as encoded:
                        image.save(encoded, format="PNG")
                        result["image"] = {"page": number, "width": image.width, "height": image.height,
                                           "data": base64.b64encode(encoded.getvalue()).decode("ascii"), "mimeType": "image/png"}
                        if region is not None:
                            result["image"]["region"] = region
                    return result
                finally:
                    image.close()
            if operation == "ocr":
                if offset:
                    raise ValueError("OCR uses one immutable captured output; no repeated-attempt splicing")
                from rapidocr import RapidOCR
                socket.socket.connect = deny_network  # type: ignore[method-assign]
                socket.create_connection = deny_network  # type: ignore[assignment]
                image = render_for_ocr(page)
                try:
                    outcome = RapidOCR()(image)
                    text = "\n".join(outcome.txts or ()).strip()
                finally:
                    image.close()
                method = "ocr"
            else:
                text = extract_text(page, max_chars=8_000_000)
                method = "text"
            units = text.encode("utf-16-le")
            total_chars = len(units) // 2
            if offset < 0 or offset > total_chars:
                raise ValueError("retained fragment offset outside page")
            end = min(total_chars, offset + (1_000_000 if method == "ocr" else 100_000))
            if method == "ocr" and end < total_chars:
                raise ValueError("OCR output exceeds supported capture bound; inspect page image")
            if end < total_chars and 0xD800 <= int.from_bytes(units[(end - 1) * 2:end * 2], "little") <= 0xDBFF:
                end -= 1
            fragment = units[offset * 2:end * 2].decode("utf-16-le")
            result.update(text=fragment, start=offset, end=end, total_chars=total_chars,
                          revision=hashlib.sha256(text.encode("utf-8")).hexdigest(), method=method)
            if end < total_chars:
                result["next_offset"] = end
            if not text:
                result["warnings"].append(f"{method} found no text on page {number}; absence of visible text is unverified")
            return result
        finally:
            page.close()
    finally:
        document.close()
        stream.close()


def deny_network(*_args: Any, **_kwargs: Any) -> None:
    raise RuntimeError("document worker network access is disabled")


def selected_pages(raw: str | None, total: int) -> tuple[list[int], list[str]]:
    warnings: list[str] = []
    if raw:
        pages = [int(value) for value in raw.split(",")]
    else:
        pages = list(range(1, min(total, MAX_SELECTED_PAGES) + 1))
    if len(pages) > MAX_SELECTED_PAGES:
        raise ValueError(f"at most {MAX_SELECTED_PAGES} pages may be requested")
    invalid = [page for page in pages if page < 1 or page > total]
    if invalid:
        raise ValueError(f"requested page outside document range 1-{total}: {invalid[0]}")
    if not raw and total > len(pages):
        warnings.append(f"default page limit selected the first {len(pages)} pages")
    return pages, warnings


def extract_text(page: Any, max_chars: int | None = None) -> str:
    text_page = page.get_textpage()
    try:
        if max_chars is not None and text_page.count_chars() > max_chars:
            raise ValueError(f"native page text exceeds supported {max_chars} character bound")
        return text_page.get_text_range().replace("\x00", "").strip()
    finally:
        text_page.close()


def render_for_ocr(page: Any, region: dict | None = None) -> Any:
    width, height = page.get_size()
    if not all(math.isfinite(value) and value > 0 for value in (width, height)):
        raise ValueError("PDF page has invalid dimensions")
    crop = (0, 0, 0, 0)
    if region is not None:
        box = region.get("bbox")
        if region.get("unit") != "pdf_canvas_top_left" or not isinstance(box, list) or len(box) != 4 or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in box):
            raise ValueError("invalid PDF region")
        left, top, right, bottom = box
        if left < 0 or top < 0 or right > width or bottom > height or left >= right or top >= bottom:
            raise ValueError("PDF region outside displayed source page")
        crop = (left, height - bottom, width - right, top)
        width, height = right - left, bottom - top
    scale = min(4.0 if region is not None else OCR_SCALE, math.sqrt(MAX_RENDER_PIXELS / ((width + 2) * (height + 2))))
    # PDFium rounds pixel dimensions upwards; reserve room for both edges.
    while math.ceil(width * scale) * math.ceil(height * scale) > MAX_RENDER_PIXELS:
        scale *= 0.999
    if scale <= 0 or width * scale > 20_000 or height * scale > 20_000:
        raise ValueError("PDF page dimensions exceed the OCR raster limit")
    bitmap = page.render(scale=scale, crop=crop)
    try:
        # to_pil may share PDFium's buffer; detach before closing the bitmap.
        return bitmap.to_pil().copy()
    finally:
        bitmap.close()


class BoundedImageBuffer(io.BytesIO):
    def __init__(self, limit: int):
        super().__init__()
        self.limit = limit

    def write(self, data: bytes) -> int:
        if self.tell() + len(data) > self.limit:
            raise ValueError("aggregate PNG byte limit exceeded")
        return super().write(data)


def run(data: bytes, page_spec: str | None, include_images: bool = False, force_ocr: bool = False) -> dict[str, Any]:
    if len(data) > MAX_PDF_BYTES:
        raise ValueError(f"PDF exceeds {MAX_PDF_BYTES} byte limit")
    if not data.startswith(b"%PDF-"):
        raise ValueError("invalid PDF: missing PDF header")
    if force_ocr and not page_spec:
        raise ValueError("forced OCR requires explicit PDF pages")

    import pypdfium2 as pdfium

    try:
        document = pdfium.PdfDocument(data)
    except Exception as error:
        detail = str(error).lower()
        if "password" in detail or "security" in detail or "encrypted" in detail:
            raise ValueError("encrypted PDF is not supported") from error
        raise ValueError(f"invalid PDF: {error}") from error

    try:
        total = len(document)
        if total > MAX_PAGES:
            raise ValueError(f"PDF has {total} pages; limit is {MAX_PAGES}")
        pages, warnings = selected_pages(page_spec, total)
        if include_images and (not page_spec or len(pages) > MAX_IMAGE_PAGES):
            raise ValueError("images require 1–3 explicit pages")
        results: list[dict[str, Any]] = []
        images: list[dict[str, Any]] = []
        image_omissions: list[dict[str, Any]] = []
        image_bytes = 0
        ocr = None
        output_count = 0

        for number in pages:
            page = document[number - 1]
            image = None
            try:
                text = "" if force_ocr else extract_text(page)
                method = "text"
                if not text:
                    try:
                        if ocr is None:
                            # Imports happen before sockets are disabled so native modules can
                            # initialize normally. The model paths are local wheel resources.
                            from rapidocr import RapidOCR

                            socket.socket.connect = deny_network  # type: ignore[method-assign]
                            socket.create_connection = deny_network  # type: ignore[assignment]
                            ocr = RapidOCR()
                        image = render_for_ocr(page)
                        outcome = ocr(image)
                        text = "\n".join(outcome.txts or ()).strip()
                        method = "ocr"
                        if not text:
                            warnings.append(f"OCR found no text on page {number}")
                    except Exception as error:
                        if force_ocr:
                            raise RuntimeError(f"OCR failed on page {number}") from error
                        if not include_images:
                            raise
                        method = "ocr"
                        warnings.append(f"OCR unavailable on page {number}; visual extraction attempted separately")
                if include_images:
                    try:
                        if image is None:
                            image = render_for_ocr(page)
                        with BoundedImageBuffer(MAX_IMAGE_BYTES - image_bytes) as encoded:
                            image.save(encoded, format="PNG")
                            png = encoded.getvalue()
                        images.append({"page": number, "width": image.width, "height": image.height,
                                       "data": base64.b64encode(png).decode("ascii"), "mimeType": "image/png"})
                        image_bytes += len(png)
                    except Exception as error:
                        reason = "image_byte_limit" if "PNG byte limit" in str(error) else "page_render_failed"
                        image_omissions.append({"page": number, "reason": reason})
            finally:
                if image is not None:
                    image.close()
                page.close()

            remaining = max(0, MAX_OUTPUT_CODEPOINTS - output_count)
            if len(text) > remaining:
                text = text[:remaining]
                warnings.append(f"output truncated at {MAX_OUTPUT_CODEPOINTS} characters")
            output_count += len(text)
            results.append({"page": number, "text": text, "method": method})

        return {"pages": results, "total_pages": total, "warnings": warnings,
                **({"images": images, "image_omissions": image_omissions} if include_images else {})}
    finally:
        document.close()


def private_input(path: str, size: int | None, sha256: str | None) -> bytes:
    """Internal finite-input transport, not a retained-source operation.

    The owner supplies an exclusive source-only file and matching private argv/cwd.
    Open, identity, length and digest checks fail closed on replacement/mutation.
    """
    if size is None or size < 0 or size > MAX_PDF_BYTES or sha256 is None:
        raise ValueError("invalid private PDF input bounds")
    source = Path(path)
    directory = source.parent
    if not source.is_absolute() or source.name != "input.pdf" or str(directory) != os.getcwd() or os.path.realpath(directory) != str(directory):
        raise ValueError("private PDF input requires its owned physical cwd")
    parent = os.lstat(directory)
    named = os.lstat(source)
    if not stat.S_ISDIR(parent.st_mode) or not stat.S_ISREG(named.st_mode) or named.st_nlink != 1 or named.st_size != size:
        raise ValueError("unsafe private PDF input")
    if os.name != "nt" and (stat.S_IMODE(parent.st_mode) != 0o700 or stat.S_IMODE(named.st_mode) != 0o600 or parent.st_uid != os.getuid() or named.st_uid != parent.st_uid):
        raise ValueError("unsafe private PDF input permissions")
    descriptor = os.open(source, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(descriptor, "rb") as stream:
        opened = os.fstat(stream.fileno())
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino):
            raise ValueError("private PDF input identity changed")
        data = stream.read(MAX_PDF_BYTES + 1)
        after = os.fstat(stream.fileno())
        current = os.lstat(source)
        current_parent = os.lstat(directory)
        if (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns) or (current.st_dev, current.st_ino) != (opened.st_dev, opened.st_ino) or (current_parent.st_dev, current_parent.st_ino) != (parent.st_dev, parent.st_ino) or len(data) != size or hashlib.sha256(data).hexdigest() != sha256:
            raise ValueError("private PDF input contents changed")
    return data


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--pages")
    parser.add_argument("--include-images", action="store_true")
    parser.add_argument("--force-ocr", action="store_true")
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument("--file")
    inputs.add_argument("--private-input")
    parser.add_argument("--private-input-size", type=int)
    parser.add_argument("--private-input-sha256")
    parser.add_argument("--operation", choices=["inventory", "text", "ocr", "render"])
    parser.add_argument("--page", type=int)
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--region")
    args = parser.parse_args()
    try:
        if args.file:
            if not args.operation:
                raise ValueError("retained source operation required")
            region = json.loads(args.region) if args.region is not None else None
            if region is not None and (args.operation != "render" or region.get("page") != args.page):
                raise ValueError("PDF region requires its selected render page")
            result = run_file(args.file, args.operation, args.page, args.offset, region)
        else:
            if args.private_input:
                data = private_input(args.private_input, args.private_input_size, args.private_input_sha256)
            else:
                if args.private_input_size is not None or args.private_input_sha256 is not None:
                    raise ValueError("private PDF input metadata requires its owned file")
                data = sys.stdin.buffer.read(MAX_PDF_BYTES + 1)
            result = run(data, args.pages, args.include_images, args.force_ocr)
    except Exception as error:
        print(str(error), file=sys.stderr)
        return 2
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
