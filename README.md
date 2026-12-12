# Shelf

A personal, phone-first reading library. Installs from Chrome ("Add to Home screen") and works offline.

- Books are imported on the phone and stored only there (IndexedDB). This repository holds the app code only: no books, no keys, no personal data.
- Network use: Google Books (title/author, only for missing covers), dictionaryapi.dev (one word, only when Define is tapped).
- PDF books are turned into reflowable books on the phone (pdf.js); picture pages are kept as page images and the original PDF stays viewable.
- Share a book from Drive or Files: Share > Shelf (works once Shelf is installed to the home screen).
- Vendored: JSZip 3.10.1 (MIT), pdf.js 6.5.438 (Apache-2.0, vendor/pdfjs, with its font and decoder licences), Literata font (SIL OFL).
