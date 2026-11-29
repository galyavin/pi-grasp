#!/usr/bin/env python3
"""Optional, pinned offline layout worker. Setup is never part of preparation."""
import argparse
import importlib.metadata
import io
import json
import math
import os
from pathlib import Path
import socket
import stat
import sys


def denied(*_args, **_kwargs):
    raise RuntimeError("layout worker network is disabled; prefetch models during explicit setup")


def convert(path: str, number: int, models: Path, profile: str) -> dict:
    required = [
        "docling-project--docling-layout-heron/model.safetensors",
        "docling-project--docling-layout-heron/config.json",
        "docling-project--docling-layout-heron/preprocessor_config.json",
        "docling-project--docling-models/model_artifacts/tableformer/accurate/tableformer_accurate.safetensors",
        "docling-project--docling-models/model_artifacts/tableformer/accurate/tm_config.json",
    ]
    if any(not (models / name).is_file() for name in required):
        raise ValueError("offline layout models incomplete; explicitly prefetch layout and tableformer")
    if importlib.metadata.version("docling") != "2.126.0":
        raise ValueError("layout worker requires qualified Docling 2.126.0")
    socket.socket.connect = denied
    socket.socket.connect_ex = denied
    socket.create_connection = denied
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HOME=str(models))
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 128_000_000 or stream.read(5) != b"%PDF-":
            raise ValueError("invalid retained PDF admission")
        stream.seek(0)
        data = stream.read(128_000_001)
    import pypdfium2 as pdfium
    with pdfium.PdfDocument(data) as pdf:
        if len(pdf) > 10000 or not 1 <= number <= len(pdf):
            raise ValueError("structure page outside retained source")
        page = pdf[number - 1]
        width, height = page.get_size()
        page.close()
    from docling.datamodel.base_models import InputFormat, DocumentStream
    from docling.datamodel.pipeline_options import PdfPipelineOptions, TableFormerMode
    from docling.document_converter import DocumentConverter, PdfFormatOption
    options = PdfPipelineOptions(artifacts_path=models, do_ocr=False)
    options.table_structure_options.mode = TableFormerMode.ACCURATE
    options.accelerator_options.num_threads = 2
    options.accelerator_options.device = "cpu"
    converter = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=options)})
    outcome = converter.convert(DocumentStream(name="retained.pdf", stream=io.BytesIO(data)), page_range=(number, number))
    raw = outcome.document.model_dump(mode="json")
    if str(outcome.status) != "ConversionStatus.SUCCESS" or {int(n) for n in raw["pages"]} != {number}:
        raise ValueError("layout conversion did not return exactly its requested successful page")
    size = raw["pages"].get(str(number), raw["pages"].get(number))["size"]
    if abs(size["width"] - width) > 0.1 or abs(size["height"] - height) > 0.1:
        raise ValueError("layout geometry disagrees with displayed original page")
    return normalize(raw, number, width, height, profile)


def normalize(raw: dict, number: int, width: float, height: float, profile: str, heading_levels: bool = False) -> dict:
    """Retain the inventory first. Logical body order supplies page-local inferred context only."""
    warnings = ["Native-only inferred layout; scans/notation may require explicit OCR or original images. Relationships are not exhaustive."]

    def geometry(item):
        prov = next((p for p in item.get("prov", []) if p["page_no"] == number), None)
        if not prov:
            return None
        box = prov.get("bbox")
        if not box:
            return None
        if box.get("coord_origin") == "TOPLEFT":
            result = [box["l"], box["t"], box["r"], box["b"]]
        elif box.get("coord_origin") == "BOTTOMLEFT":
            result = [box["l"], height - box["t"], box["r"], height - box["b"]]
        else:
            return None
        if not all(math.isfinite(v) for v in result) or result[0] < 0 or result[1] < 0 or result[2] > width or result[3] > height or result[0] >= result[2] or result[1] >= result[3]:
            if len(warnings) < 99:
                warnings.append("Invalid inferred box omitted; inspect original page.")
            return None
        return result

    blocks = []
    for category in ("texts", "tables", "pictures"):
        for item in raw.get(category, []):
            if not any(p["page_no"] == number for p in item.get("prov", [])):
                continue
            label = item.get("label", "")
            kind = "table" if category == "tables" else "figure" if category == "pictures" else "caption" if label == "caption" else "heading" if label in ("section_header", "title") else "formula" if label == "formula" else "paragraph"
            block = {"id": item["self_ref"], "kind": kind, "text": item.get("text", ""), "provenance": "inferred", "related_ids": list(dict.fromkeys(r["cref"] for key in ("captions", "footnotes") for r in item.get(key, [])))}
            # PDF layout defaults all section headers to level 1. Retain levels only
            # when the caller actually enabled a meaningful hierarchy source.
            level = item.get("level")
            if heading_levels and kind == "heading" and type(level) is int and 1 <= level <= 32:
                block["heading_level"] = level
            box = geometry(item)
            if box:
                block["bbox"] = box
            if category == "tables":
                table = item["data"]
                block["table"] = {"rows": table["num_rows"], "columns": table["num_cols"], "cells": [{
                    "row": c["start_row_offset_idx"], "column": c["start_col_offset_idx"],
                    "row_span": c["end_row_offset_idx"] - c["start_row_offset_idx"], "column_span": c["end_col_offset_idx"] - c["start_col_offset_idx"],
                    "text": c["text"], "column_header": bool(c.get("column_header", False)), "row_header": bool(c.get("row_header", False)),
                } for c in table["table_cells"]]}
            blocks.append(block)
    # Reverse only declared links, so caption/note hits can open their associated object.
    by_id = {block["id"]: block for block in blocks}
    raw_by_id = {item["self_ref"]: item for category in ("groups", "texts", "tables", "pictures") for item in raw.get(category, [])}
    order, seen, headings = [], set(), []
    # Iterative traversal bounds malformed depth/cycles without dropping retained objects.
    pending = [r.get("cref") for r in reversed(raw.get("body", {}).get("children", []))]
    steps = 0
    while pending:
        ref = pending.pop()
        steps += 1
        if steps > 100000:
            warnings.append("Logical order exceeded its bound; remaining section membership is unresolved.")
            break
        item = raw_by_id.get(ref)
        if ref in seen or not item:
            headings = []
            continue
        seen.add(ref)
        if item.get("content_layer", "body") != "body":
            continue
        block = by_id.get(ref)
        if block:
            order.append(ref)
            if block["kind"] == "heading":
                level = block.get("heading_level")
                headings = [h for h in headings if level is not None and h.get("heading_level") is not None and h["heading_level"] < level]
                if headings:
                    block["section_ids"] = [h["id"] for h in headings]
                headings.append(block)
            elif headings:
                block["section_ids"] = [h["id"] for h in headings]
        children = item.get("children", [])
        if ref.startswith(("#/pictures/", "#/tables/")):
            # Internal picture text/cell text remains in the inventory, but must
            # not establish a section for subsequent body paragraphs.
            allowed = {r["cref"] for key in ("captions", "footnotes") for r in item.get(key, [])}
            children = [r for r in children if r.get("cref") in allowed]
            child_refs = {r.get("cref") for r in children}
            children.extend({"cref": r} for r in sorted(allowed - child_refs))
        pending.extend(r.get("cref") for r in reversed(children))
    for block in blocks:
        if block["kind"] in ("table", "figure"):
            for target in tuple(block["related_ids"]):
                if target in by_id and block["id"] not in by_id[target]["related_ids"]:
                    by_id[target]["related_ids"].append(block["id"])
    return {"page": number, "width": width, "height": height, "coordinate_system": "pdf_canvas_top_left", "profile": profile, "blocks": blocks, "reading_order": order, "warnings": warnings}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", required=True)
    parser.add_argument("--page", required=True, type=int)
    parser.add_argument("--models", required=True, type=Path)
    parser.add_argument("--profile", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(convert(args.file, args.page, args.models, args.profile), ensure_ascii=False, separators=(",", ":")))
        return 0
    except Exception as error:
        print(str(error), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
