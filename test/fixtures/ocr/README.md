# Test pages for text recognition

These are fabricated PDF pages used to check OCR, the process of recognising text in an image. They contain no personal source documents.

The examples cover rotated scans, small type, several languages, mixed image and text pages, forms, password protection and different checkbox appearances. A separate dense page checks longer extraction. The accompanying manifest records what each example is expected to contain.

## What the checks establish

A local check can verify page preparation and the surrounding process without calling an AI service. A result labelled `prepared_without_ocr` means the page was prepared; it does not mean its text was recognised.

An authorized live check uses a limited number of these synthetic pages. It does not upload files to kDrive or publish the connector. Automated replay checks are separate from live provider checks.

Matching expected phrases is useful evidence, but it does not prove a complete or accurate transcription. Punctuation, figures and checkbox meanings still need comparison with the page image.

The [technical reference](TECHNICAL.md) retains fixture-generation instructions, earlier failures, later results and the evidence links. Those dated records explain what was tested at the time, rather than promising how every future document will behave.
