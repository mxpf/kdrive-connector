# kDrive Connector

<p align="center">
  <img src="assets/kdrive-connector-logo.png?v=3" width="240" alt="kDrive Connector logo">
</p>

Work with files in Infomaniak kDrive through an AI assistant.

You can ask the assistant to find a document, read a PDF, compare files or organize a folder. It works with ordinary file and folder names, so you do not have to look up the storage service's internal identifiers.

The connector is the software that carries out those requests. It uses MCP, an open standard for connecting assistants to other tools, and Infomaniak's own file-service interface.

## What it can do

- Browse folders and search for files or supported document content.
- Read documents and PDFs, or prepare a file for download.
- Compare files using a digital fingerprint of their original contents.
- Create folders and upload new files without replacing an existing file of the same name.
- Prepare renames, moves, replacements and moves to Trash for approval.
- Restore files that can still be recovered from Trash.

For example, you might ask, "Find the latest proposal in my project folder," or "Check whether these two files are identical."

Permanent deletion and emptying Trash are not offered. Changes such as replacing or moving a file use a prepared approval step in supported assistants. The safeguards also check the file's version so a prepared action is not silently applied to a different version.

## Why I made it

I wanted to use kDrive with an assistant without making a larger platform's storage service the default home for my files. kDrive is run by Infomaniak, a Swiss provider. Using an open connection standard lets the storage service and the assistant remain separate choices.

When you ask an assistant to read a file, its contents are shared with that assistant's service. The connector keeps the kDrive sign-in credential out of the conversation. Ordinary file reading does not use another AI service. If you explicitly request text recognition for a scanned PDF, the selected page image is also sent to Cloudflare Workers AI for transcription.

## What to expect

Everyday file work is the main use. Moving a large file from one application into another is more dependent on the assistant and its file-handling support. A file appearing in a conversation does not always mean another tool can download it.

The hosted version also has file-size and processing limits. Large transfers need separate verification; keep the original until the destination has been checked. The local transfer tool can move files directly between a computer and kDrive without passing their contents through the hosted connector.

## Running your own connection

The code supports a connection running on your computer and a hosted connection running on Cloudflare. The documented hosted configuration is restricted to its configured owner; it is not a public file-sharing service.

Setup requires a kDrive account, permission to connect to it and some development or server-administration work. Start with the [technical reference](TECHNICAL.md) for the local version or the [hosted connection guide](remote/README.md). The [PDF reading guide](docs/pdf-extraction.md) explains document extraction and its limits.
