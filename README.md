# LN Shelf

**LN Shelf** is a responsive, offline-first EPUB library and light-novel reading application built as a Progressive Web App (PWA) using native HTML5, CSS3, and Vanilla JavaScript ES Modules—with zero frontend frameworks and zero external CDNs.

## Design Goals

- **Multi-Device Responsive Experience**: Three intentional layout tiers for **Phone** (`< 768px`), **Tablet** (`768px–1199px`), and **Desktop** (`≥ 1200px`), supporting portrait and landscape orientations across touch, mouse, and keyboard inputs.
- **Personal Light-Novel Bookshelf**: Cover-first Grid, compact List, and strict metadata-based Series views with real-time Search, 7 persisted Sort modes, combinable Filters, 6 real-data Categories, typographic fallback covers, responsive Book Details (with `"Read Volume"` / `"Continue Reading"` launch and Episodes count), Metadata Editing, binary-validated Cover Replacement/Restore, and 10-store Cascade Deletion.
- **Non-Destructive Virtual Episode Engine**: Splits chapters into ~3–5 minute light-novel episodes (`~500–900` words configurable via Reading Speed `100–600 WPM` and Target Episode Length `300–1500 words`) honoring official chapter boundaries, scene breaks (`<hr>`, ornamental dividers, sub-headings), dialogue/footnote structures, CJK/Latin reading pace, spoiler-safe deterministic Cold Opens ("Previously" & "Up Next"), manual split/merge/reset controls, and lazy generation—without ever modifying original EPUBs, chapters, paragraphs, or bookmarks.
- **Unified Multi-Mode Reader Experience**: One canonical `ReaderState` (`STORES.PROGRESS`) powering **Continuous Scroll**, **Visual Novel (VN Box)**, and **Listen (Web Speech API TTS)** modes with exact-beat auto-resume (`"Resumed here"` indicator), seamless mode switching preserving the exact `paragraphId`, spoiler-safe Cold Open & Episode Complete screens, Reading Personalization (**AMOLED Black `#000000`** reader canvas + 4 app themes, font size, line height, local system font stacks, reading width, non-destructive Bionic Reading), zero-`innerHTML` Translator Note / Footnote popovers, in-reader Bookmark/Quote/Note creation, progressive illustration auto-unlocking, and a 3-tier responsive **Navigation Sheet** (Phone bottom sheet, Tablet modal drawer, Desktop persistent side panel) with live Chapters/Episodes, Bookmarks, and Illustrations tabs.
- **Bookmarks, Pinned Quotes, Scene Notes & Progressive Spoiler-Safe Gallery**: Canonical `(bookId, chapterId, paragraphId)` anchoring keeps bookmarks, quotes, and notes 100% stable across episode splits, merges, and resets; dedicated `#/bookmarks` global route provides live multi-token search, volume/kind/sort filtering, accessible Edit/Delete modals, and one-tap `"Jump to Scene"`; dedicated `#/gallery` global route and reusable accessible **Lightbox** protect unread artwork behind strict Spoiler Shields (zero `<img>`, zero metadata leaks, zero Blob URLs until unlocked via genuine reading progress or explicit per-book `"Unlock All (Spoilers)"` confirmation).
- **Memory-Safe JSON Backup & Restore**: Export and import versioned (`ln-shelf-backup` v1) JSON backups covering reading progress, bookmarks/pinned quotes/scene notes, progressive illustration unlock states, manual episode boundary overrides, volume metadata, and allowlisted settings—re-linking automatically to imported volumes by `bookId`/`contentHash` without duplicating EPUB binaries or leaking locked artwork spoilers. Includes strict payload security guards (`15 MB` ceiling, depth-12 walk, `__proto__`/`constructor`/`prototype` rejection), zero-write Dry-Run Preview, **Merge** (newer-wins + monotonic unlocks) and **Replace** (confirmation `alertdialog`, never deleting local EPUBs or creating orphans, automatically rebuilding reset manual episodes) conflict modes, and immediate cross-route synchronization.
- **Offline-First PWA & Standalone Android `.apk`**: Installable Web App Manifest and versioned Service Worker (`ln-shelf-shell-v16`, 69 local static assets including bundled `vendor/jszip.min.js`) for Web/Vercel/GitHub Pages, plus a zero-bundler **Capacitor v8** Android `.apk` package (100% offline on first launch, skipping SW registration inside native WebView, Android hardware Back button integration, native Android `TextToSpeech` adapter for Listen Mode via `@capacitor-community/text-to-speech@^8.0.0`, RAM-safe sequential multi-file EPUB batch import, and a strictly manual opt-in `#/settings` Update Check). All book content lives exclusively in a 10-store IndexedDB database (`ln-shelf-db` v1).
- **Untrusted EPUB & Backup Security**: Curated themes (**Midnight** default, **Dusk**, **Sepia**, **Paper**, plus Reader-scoped **AMOLED Black**) persisted in IndexedDB, strict Content Security Policy (`script-src 'self'`, `connect-src 'self' https://api.github.com` strictly for manual opt-in update checks, zero `unsafe-eval`), strictly **zero `innerHTML`** across all `src/**`, multi-layered ZIP bomb protection, zero-network detached XHTML parsing/sanitization, explicit SVG policy, magic-byte raster image verification, and prototype-pollution-safe JSON backup validation.
- **Modular Architecture**: Clean separation across core utilities (incl. Capacitor native bridge & opt-in update checker), database, EPUB processing, virtual episodes, library management, unified reader & TTS modes, bookmarks & notes, progressive spoiler-safe illustrations & lightbox, and backup/restore modules.

## Running Locally (Web PWA)

Requires **Node.js 18+** (uses only Node's built-in `http`, `fs`, `path`, and `url` modules—no `npm install` needed for the web app).

```bash
node scripts/serve.mjs
```

Optional flags and environment variables:

```bash
node scripts/serve.mjs --host 127.0.0.1 --port 4173
# Test subpath deployment compatibility (e.g., GitHub Pages):
node scripts/serve.mjs --port 4173 --base-path /ln-shelf
```

Then open `http://127.0.0.1:4173/` (or your configured `--base-path`) in a modern browser.

## Building & Downloading the Android `.apk` (Capacitor v8 + GitHub Actions)

LN Shelf ships with an automated GitHub Actions workflow (`.github/workflows/build-android-apk.yml`) so you do not need Android Studio installed locally:

1. **Download a CI build**: Open the repository's **Actions → Build Android APK** tab, click **Run workflow** (or select the latest run on `main`), and download the **`ln-shelf-v1.0.0-apk`** artifact.
2. **Tagged Releases**: Pushing a tag such as `v1.0.0` automatically builds `ln-shelf-v1.0.0.apk` and attaches it to the GitHub Release (discoverable via `#/settings` → **Check for Updates**).
3. **Optional Release Signing**: Out of the box, CI produces a sideloadable debug APK (`./gradlew assembleDebug`). To build signed release APKs automatically, add repository secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD`.
4. **Local Capacitor staging** (optional):
   ```bash
   npm install
   npm run cap:prepare   # Stages strictly the 69 clean static web assets into gitignored www/
   npx cap add android && npx cap sync android
   ```

## Project Structure (Complete — Phases 1–8 + Capacitor Android `.apk`)

```text
ln-shelf/
├── .github/workflows/
│   └── build-android-apk.yml     # Automated Capacitor v8 Android APK build & Release workflow
├── package.json                  # Minimal devDependencies-only Capacitor v8 packaging manifest
├── capacitor.config.json         # Capacitor Android config (webDir: www, androidScheme: https)
├── index.html                    # Semantic HTML5 shell + strict CSP + local JSZip
├── manifest.webmanifest          # PWA manifest (relative paths)
├── sw.js                         # Versioned app-shell Service Worker (v14, 69 assets)
├── assets/
│   └── icons/                    # Locally generated SVG & PNG PWA icons
├── vendor/
│   ├── jszip.min.js              # Locally bundled JSZip 3.10.2 (zero CDN)
│   └── jszip.LICENSE.txt         # JSZip license notice
├── docs/
│   ├── ARCHITECTURE.md           # Full system architecture (10-store IDB, EPUB security, Library, Episodes, Reader, Bookmarks, Gallery, Backup & Capacitor APK)
│   └── DEVLOG.md                 # Complete Phases 1–8 & Post-v1.0 engineering & verification log
├── scripts/
│   ├── serve.mjs                 # Zero-dependency local static HTTP server
│   └── prepare-capacitor-www.mjs # Deterministic clean www/ staging script for Capacitor APK builds
└── src/
    ├── app.js                    # Async bootstrap (DB, settings, quota, importer, episodes, covers, library, bookmarks, illustrations, backup, readerState, shell, PWA, native Back)
    ├── core/
    │   ├── events.js             # Lightweight pub/sub event bus
    │   ├── ids.js                # Canonical deterministic ID builders & validators
    │   ├── native-bridge.js      # Zero-bundler Capacitor native WebView detection & hardware Back button bridge
    │   ├── update-checker.js     # Strictly manual opt-in GitHub Releases update checker (0 auto-fetches)
    │   ├── pwa.js                # SW registration (skipped inside Capacitor), update & online/offline tracker
    │   ├── router.js             # Hash-based SPA router with #/reader/<bookId> deep-links & history support
    │   └── viewport.js           # 3-tier viewport & orientation observer
    ├── db/
    │   ├── errors.js             # Normalized StorageError taxonomy
    │   ├── schema.js             # Declarative 10-store schema & canonical ID validators (ln-shelf-db v1)
    │   ├── migrations.js         # Versioned idempotent IndexedDB migration engine
    │   ├── database.js           # Connection lifecycle, sync transactions, 10-store cascade delete
    │   ├── settings-store.js     # Persisted settings (theme, library, WPM/episodes & 10 reader/TTS preferences)
    │   └── quota.js              # navigator.storage.persist() & quota budget monitor
    ├── epub/
    │   ├── errors.js             # Structured EPUB import/parse error taxonomy
    │   ├── path-utils.js         # Archive-safe POSIX path resolution & URL safety checks
    │   ├── hash.js               # SHA-256 hashing (Web Crypto + FIPS 180-4 fallback)
    │   ├── zip-reader.js         # JSZip wrapper with stream-capped ZIP bomb & DRM guards
    │   ├── opf-parser.js         # container.xml & EPUB 2/3 OPF metadata/manifest/spine parser
    │   ├── toc-parser.js         # EPUB 3 Nav & EPUB 2 NCX TOC parser + anchor resolver
    │   ├── sanitizer.js          # Detached zero-network XHTML sanitizer + explicit SVG policy
    │   ├── chapter-extractor.js  # Reading-order paragraph, furigana & footnote extractor
    │   ├── asset-extractor.js    # Magic-byte verified raster cover & illustration extractor
    │   └── importer.js           # Quota-checked, cancellable, atomic 7-store EPUB importer (incl. episodes)
    ├── episodes/
    │   ├── errors.js             # Structured EpisodeError taxonomy
    │   ├── duration.js           # CJK/Latin-aware word count & configurable WPM duration helpers
    │   ├── cold-open.js          # Spoiler-safe deterministic "Previously" & "Up Next" extractors
    │   ├── segmenter.js          # Pure non-destructive chapter/book segmenter, validator & anchor resolver
    │   └── episode-store.js      # Atomic IDB episode repository, resilient lock, lazy gen & split/merge/reset
    ├── library/
    │   ├── query.js              # Pure reading-status precedence, search, 7 sorts, filters, series & pagination
    │   ├── cover-cache.js        # Magic-byte verified Cover Object-URL cache with safe pruning & revocation
    │   ├── library-store.js      # IndexedDB library repository, metadata edit, cover replace/restore & delete
    │   ├── fallback-cover.js     # Deterministic, theme-aware typographic fallback cover generator
    │   ├── library-view.js       # Responsive Grid/List/Series bookshelf UI, categories, toolbar & pagination
    │   └── book-detail-modal.js  # Responsive Book Details (Read/Continue Reading, Episodes, Metadata, Covers, Delete)
    ├── bookmarks/
    │   ├── bookmark-store.js     # Canonical STORES.BOOKMARKS CRUD, active-beat upsert & pure search/filter/sort helpers
    │   └── bookmarks-view.js     # Dedicated #/bookmarks global route (live search, filters, Edit/Delete modals & Jump to Scene)
    ├── illustrations/
    │   ├── illustration-store.js # Progressive unlock repo, strict spoiler redaction, per-book Unlock All & GalleryUrlCache
    │   ├── lightbox.js           # Reusable accessible Lightbox viewer (unlocked-only stepping, focus trap, AMOLED & corrupted fallback)
    │   └── gallery-view.js       # Dedicated #/gallery global route (Spoiler Shields, volume progress, filters, Unlock All & Lightbox)
    ├── backup/
    │   ├── backup-schema.js      # Pure v1 JSON backup builder, security validator (15 MB/depth-12/pollution guards) & Merge/Replace dry-run planner
    │   ├── backup-store.js       # Single-tx synchronous atomic IndexedDB backup/restore engine & user-data summary
    │   └── backup-panel.js       # Stateful Settings Backup & Restore UI, Dry-Run Preview, Replace alertdialog & zero-leak export
    ├── reader/
    │   ├── reader-state.js       # Canonical shared ReaderState (STORES.PROGRESS), exact-beat auto-resume, anchor open & re-anchoring
    │   ├── content-renderer.js   # Zero-innerHTML paragraph/footnote renderer, non-destructive Bionic Reading & IllustrationUrlCache
    │   ├── vn-mode.js            # Mode A: Visual Novel Box (tap/swipe/keyboard beats, inline art, bookmark & click isolation)
    │   ├── listen-mode.js        # Mode C: Listen/TTS view (transport, 1.0x–1.75x speed, voice picker, sleep timer, bookmark, transcript)
    │   ├── navigation-sheet.js   # 3-tier Navigation Sheet (Chapter Accordion, Split/Merge/Reset, live Bookmarks & Illustrations + Lightbox)
    │   └── reader-view.js        # Unified Reader shell, Cold Open/Episode Complete, Mode B Scroll, Appearance, Footnotes, Bookmarks & Auto-Unlock
    ├── tts/
    │   └── tts-controller.js     # Controlled sequential single-paragraph Web Speech API queue, state machine & sleep timer
    ├── styles/
    │   ├── tokens.css            # Design tokens, local font stacks, 4 app themes & Reader-scoped AMOLED Black
    │   ├── reset.css             # Modern CSS reset & accessibility defaults
    │   ├── layout.css            # Phone / Tablet / Desktop responsive shell grids
    │   ├── components.css        # UI primitives, Reading Pace & Episodes card, storage meter & import progress
    │   ├── library.css           # Library bookshelf, series, fallback covers & responsive Book Details styles
    │   ├── reader.css            # Unified Reader, Scroll, VN Box, Listen Mode, Appearance, Bookmark dialog & Navigation Sheet styles
    │   ├── bookmarks.css         # Dedicated #/bookmarks route, filter pills, responsive card grid & Edit/Delete dialogs
    │   ├── gallery.css           # Dedicated #/gallery route, Spoiler Shields, progress bars, Unlock All dialog & Lightbox styles
    │   └── backup.css            # Settings Backup & Restore workspace, Dry-Run Preview, crisp Merge/Replace pills & Replace alertdialog
    └── ui/
        ├── icons.js              # Local inline SVG icons (zero external icon libraries)
        └── shell.js              # Responsive shell, persisted themes, Settings (incl. Backup/Summary), Library, Reader, Bookmarks & Gallery coordination
```

## Development Phases

| Phase | Scope | Status |
| :--- | :--- | :--- |
| **Phase 1** | Project Foundation, Responsive App Shell, Design System & PWA Core | Completed |
| **Phase 2** | IndexedDB Storage Layer, Settings Persistence & Quota Management | Completed |
| **Phase 3** | Local JSZip Bundling, EPUB Import, Secure Parsing & XHTML Sanitization | Completed |
| **Phase 4** | Library & Bookshelf UI (Grid/List/Series, Search/Sort/Filter, Book Details, Metadata, Covers & Deletion) | Completed |
| **Phase 5** | Virtual Episode Engine, Non-Destructive Segmentation, Spoiler-Safe Cold Opens & Manual Split/Merge/Reset | Completed |
| **Phase 6** | Unified `ReaderState`, Continuous Scroll, VN Box, Listen (Web Speech API) Mode, AMOLED/Bionic Personalization & Responsive Navigation Sheet | Completed |
| **Phase 7** | Bookmarks, Pinned Quotes, Scene Notes & Progressive Spoiler-Safe Illustration Gallery + Lightbox | Completed |
| **Phase 8** | Memory-Safe JSON Backup & Restore, Live Storage Summary, Offline Hardening, Full-App Security Audit & End-to-End QA | Completed |

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Alt + 1` | Open Library (ignored inside inputs, Book Details, Bookmarks/Gallery/Backup modals, and Lightbox) |
| `Alt + 2` | Open Reader (auto-resumes most recently read volume or opens Quick-Pick) |
| `Alt + 3` | Open Bookmarks |
| `Alt + 4` | Open Gallery |
| `Alt + 5` | Open Settings |
| `Space` / `→` / `←` | Advance or step back beats in VN Box mode (isolated from interactive buttons, footnotes, bookmark dialog, Navigation Sheet & Lightbox) |
| `←` / `→` | Step strictly across unlocked artwork inside the accessible Illustration Lightbox |
| `←` / `→` / `Home` / `End` | Navigate Library category pills or Reader Navigation Sheet tabs when focused |
| `Escape` | Layered dismissal: Illustration Lightbox → Backup Replace Alert → Book Details → Reader overlays (Unlock-All Alert → Bookmark Dialog → Translator Note → Appearance Drawer → Navigation Sheet) → Bookmarks/Gallery dialogs → Library Series/Search → Desktop contextual panel |

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/DEVLOG.md`](docs/DEVLOG.md) for detailed technical specifications and verification logs.
