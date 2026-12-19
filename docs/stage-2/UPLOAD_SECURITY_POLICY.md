# Upload security policy

Excel endpoints accept one `.xlsx`/`.xls` file, maximum 15 MiB, using expected spreadsheet MIME types (with a documented browser `application/octet-stream` compatibility allowance). Layout endpoints accept one PDF/JPEG/PNG/SVG file, maximum 10 MiB. Filenames are not used directly for local storage; generated safe filenames are used.

Validation is extension/MIME based; it is not malware scanning and cannot prove complex document safety. Production should add an asynchronous quarantine and malware scanning service before accepting untrusted large-scale document uploads. Current memory buffering remains appropriate only for the bounded limits; a future document pipeline should stream/direct-upload to private object storage.
