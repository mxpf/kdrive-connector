# Made-up PDFs for file-transfer checks

These small PDFs contain synthetic text, including the phrase **ORCHID-7319**. They contain no personal, financial, tax or copyrighted source documents.

There is an ordinary PDF and a password-protected copy. Their passwords are fixed test examples, not account credentials. Each file has one page. Regenerating the encrypted copy changes its file fingerprint because encryption includes random values.

## What gets checked

The tests send files through a local connection and compare the complete received file with the original. A separate PDF reader checks that text can be extracted, a wrong password is rejected and the known test password works. Other checks cover tampering, expiry, unsupported requests and damaged files.

These local results do not prove that a production secure connection or another application's file import works. Those require their own checks. No live kDrive upload or cloud credentials are used here.

The [technical reference](TECHNICAL.md) preserves the exact file sizes, fingerprints, test passwords, parser requirements and commands needed to repeat the checks.
