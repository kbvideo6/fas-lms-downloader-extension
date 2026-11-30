# FAS LMS Coursework Downloader

A fast, zero-dependency Chrome Extension (Manifest V3) for downloading coursework from `https://lms.fas.sjp.ac.lk/` into a cleanly organized ZIP archive.

## Install & Use (3 Steps)

1. **Load the unpacked extension in Chrome**
   - Open `chrome://extensions` in Google Chrome.
   - Enable **Developer mode** (top-right toggle).
   - Click **Load unpacked** and select `d:\FAS\lms\fas-lms-downloader-extension`.

2. **Sign in to FAS LMS**
   - Make sure you are logged in to `https://lms.fas.sjp.ac.lk/` in Chrome.
   - Click the **FAS LMS Coursework Downloader** icon in your Chrome toolbar to open the dashboard tab (or click **Open LMS Login** inside the dashboard if not signed in yet).

3. **Filter, Select & Download as ZIP**
   - Use the search bar, quick filter chips (`2nd Year Sem II`, `2026 / Current`, `Physics`, `EES`, `Mathematics`, `Hide Archives`), and grouping toggle to pick the courses you want.
   - Choose your preferred ZIP folder structure (`Subject / Course / Section` or `Course / Section`), optionally toggle `Include external_links.txt` or a max file size limit, and click **Download Selected as ZIP**.
   - Keep the dashboard tab open until the `.zip` download triggers; you can cancel anytime with **Cancel**.

## Features

- **Dedicated Tab UI**: Runs in its own browser tab so long downloads never abort when a popup closes.
- **Blob-backed Streaming PKZIP (`lib/zip.js`)**: Computes CRC-32 over chunks and packages via `Blob` parts so large archives (100+ MB files) stay memory-safe.
- **Smart USJP FAS Classification (`lib/moodle.js`)**: Automatically classifies Physics, Electronics & Embedded Systems, Mathematics, English, General/Timetables, Year/Semester, `2026` current courses, and `2017–2023` archives.
- **Resource Coverage**: Handles direct Moodle files, Moodle Folders (preserving nested subfolders), Assignment briefs/attachments (excluding student submissions), embedded Page/Book attachments, and external links (`external_links.txt`).
