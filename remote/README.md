# Hosted kDrive connection

This is the hosted version of the kDrive connector. It lets a compatible AI assistant work with files in the owner's kDrive through an authenticated connection. The [main overview](../README.md) describes the file tasks it supports.

MCP is the standard the assistant uses to reach those tools. A Cloudflare Worker is the small hosted service that handles the connection. This installation uses a GitHub sign-in restricted to its owner; it is not an open service where anyone can register.

## Working with files

The connector can find and read files, prepare changes for review, and carry out approved operations. kDrive credentials stay on the server rather than being pasted into a chat. Content you ask the assistant to read is still shared with that assistant.

PDF reading can use embedded text or, when configured, OCR: recognising text from page images. OCR is off unless requested for that read; requesting it sends the selected page image to Cloudflare Workers AI. Review important figures, punctuation and checkbox meanings against the original. A successful extraction does not guarantee an accurate transcription.

Large transfers are limited by the hosting service as well as the connector. A configured 100 MiB size limit is not a promise that every file of that size will transfer reliably. The [direct local transfer guide](../docs/local-transfer.md) describes a separate route for larger files, including verification.

If an upload or another change has an uncertain result, check what happened before trying it again. Reconnecting does not reset a daily hosting quota, and repeatedly retrying a write can create unwanted copies.

## Running your own copy

Hosting this connection requires service accounts, sign-in configuration and private server settings. The [technical reference](TECHNICAL.md) preserves the deployment commands, access controls, limits and troubleshooting notes. It also explains when to refresh the assistant's tool list after an update.

The [PDF guide](../docs/pdf-extraction.md) and [transfer notes](../docs/binary-transport.md) cover the relevant file-handling details.
