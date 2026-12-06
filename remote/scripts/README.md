# Checking PDF reading locally

These tools check how the hosted connector handles made-up PDF pages. The normal check runs on the computer doing the test. It needs no kDrive account, does not upload documents and does not publish a new connector.

The test pages include scans, rotations, small text, several languages, forms and password-protected examples. They let the maintainer inspect extraction, page preparation and error handling without using personal documents.

## Understanding a result

The default check uses a simulated AI response. It can test the surrounding process, but it cannot establish the accuracy of a live text-recognition service. Preparing a page for OCR is also different from successfully reading it.

Check important words, amounts and checkbox meanings against the page image. Finding an expected phrase does not establish that every part of a document was read correctly.

A separate live check can call the hosting provider's AI service. That requires explicit authorization and checks on the account's plan and permissions. Calls are limited; they are not automatically retried. Cancelling a request may still consume the provider's quota.

## Running the checks

The [technical reference](TECHNICAL.md) lists the local tools, commands, report format and limits for an authorized live check. It also explains why regenerating an encrypted fixture changes its file fingerprint.

Passing these checks does not certify a production deployment or prove that an assistant has discovered its tools.
