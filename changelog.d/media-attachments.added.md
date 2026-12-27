**Agents attach screenshots, images, short clips and PDFs to what they report, and you see them where you review.**
`board attach <kind> <id> <file> [--caption …]` links a file to an item, report, decision, run, goal or approval;
`--attach <file>` (repeatable) works on `item report`, `item done` and `decide`; `board shot <page>` screenshots a
page of the local board (remote URLs refused) and attaches it. Files stay on this board, content-addressed beside
its database, with EXIF and other image metadata stripped and size caps you set (`media.max_image_mb` 10,
`media.max_video_mb` 25, `media.max_pdf_mb` 10). Every attach and removal is a row in a hash-chained media ledger,
and a decision row carries its files' hashes in its own chain, so `board media verify` catches a swapped file.
Thumbnails show on Board rows, in the drawer, and in Approvals' Decide, Review and Ledger lanes; a click opens a
lightbox; the Ledger lane has a gallery filtered by project, kind and date. `board media rm` is yours only and
leaves a tombstone row; agents ask to clean old unlinked files with `board media clean request`, and you apply.
