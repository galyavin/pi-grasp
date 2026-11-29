# PDF/OCR dependency notices

This optional worker uses direct APIs rather than copied donor source.
Its design was informed by Hound/master-fetch `pdf_extractor.py` and `ocr.py`
at commit `86d1b1329c0eed6133f29e3effe6a40a29f9dcdc` (MIT).

Installed dependencies retain their own licenses. In particular, pypdfium2 is
BSD-3-Clause, RapidOCR is Apache-2.0, and its bundled PaddleOCR model files are
Apache-2.0. Installation and an explicit `npm run install:documents -- --check`
verify the exact package versions and identities of the bundled model files.
