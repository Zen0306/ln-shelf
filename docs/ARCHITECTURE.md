# LN Shelf — System Architecture

This document defines the modular architecture, data contracts, 10-store IndexedDB schema, EPUB security & parsing policies, Library & Bookshelf architecture, Virtual Episode Engine, Unified Reader & TTS architecture, Bookmarks & Progressive Spoiler-Safe Illustration Gallery architecture, Memory-Safe JSON Backup & Restore architecture, responsive layout tiers, and PWA caching strategy for **LN Shelf**.

---

## 1. Architectural Principles

1. **Zero Frameworks, Zero CDNs**: Built strictly with HTML5, CSS3, Vanilla ES Modules, IndexedDB, locally vendored `jszip@3.10.2` (`vendor/jszip.min.js`), Service Workers, Web App Manifest, and Web Speech API.
2. **Modular Separation of Concerns**: Domain modules remain decoupled and communicate through explicit interfaces and the core event bus (`src/core/events.js`).
3. **One Shared Reading State**: Continuous Scroll, VN Box, and Listen Mode (Phases 6–8) all read from and mutate a single canonical reading position in `STORES.PROGRESS` so mode switches, bookmark/illustration anchor jumps, and backup restores never lose place.
4. **Non-Destructive Virtual Episodes, Library & Backup Mutations**: Virtual episodes (Phase 5), manual episode adjustments inside the Reader Navigation Sheet (Phase 6), metadata edits, custom cover replacements, bookmark/note edits, progressive illustration unlocking (Phase 7), and JSON Backup & Restore (Phase 8) never modify the original imported EPUB binary stored byte-for-byte intact in `epubFiles`, nor do they mutate `chapters`, `paragraphs`, or illustration Blob bytes.
5. **Untrusted Content & Spoiler Isolation**: Imported EPUB archives, XHTML chapters, replacement cover images, and imported backup JSON files are treated as untrusted input—validated against ZIP bombs, binary magic-byte signatures, prototype pollution (`__proto__`/`constructor`/`prototype`), excessive file sizes (`15 MB`), and over-deep JSON nesting (`<= 12`), sanitized via strict allowlists without script execution or remote network fetches, rendered with strictly **zero `innerHTML`** across **all `src/**`**, and constrained by a strict Content Security Policy. Locked illustrations never expose Blob bytes, Object URLs, `alt`, `caption`, `href`, or chapter titles before unlock (including inside exported backup JSON).
6. **Relative-Path Portability**: All URLs across HTML, ES imports, Web App Manifest, and Service Worker use relative paths so the app runs cleanly at root (`/`) or under a subpath (e.g., `/ln-shelf/`).

---

## 2. Module Map (Complete Architecture — Phases 1–8)

| Directory | Responsibility | Status |
| :--- | :--- | :--- |
| `src/core/` | Event bus, router (with `#/reader/<bookId>` deep-links), viewport observer, PWA lifecycle, canonical ID builders & validators | Completed (Phases 1 & 6) |
| `src/styles/` | Design tokens (incl. Reader-scoped AMOLED Black), themes, reset, 3-tier responsive layout, UI primitives, Library, Settings, Reader, Bookmarks, Gallery/Lightbox & Backup styles | Completed (Phases 1, 4, 5, 6, 7 & 8) |
| `src/ui/` | Shell controller, inline SVG icons, Reading Pace, Storage, Backup & User Data Settings UI, Library, Reader, Bookmarks, Gallery & Desktop panel coordination | Completed (Phases 1–8) |
| `src/db/` | 10-store IndexedDB schema (`ln-shelf-db` v1), migrations, sync transactions, quota monitor, persisted settings (incl. 10 Phase 6 `reader.*` preferences) | Completed (Phases 2, 4, 5 & 6) |
| `vendor/` | Locally vendored `jszip.min.js` + license notice (zero CDN) | Completed (Phase 3) |
| `src/epub/` | Archive validation, ZIP bomb/DRM guards, SHA-256 hashing, OPF/TOC/XHTML/asset parsing, sanitization & atomic 7-store import | Completed (Phases 3 & 5) |
| `src/library/` | Bookshelf repository, query engine, CoverCache, fallback covers, Grid/List/Series UI, Book Details (with live Read/Continue Reading launch, Episodes, Metadata Edit, Cover Management & Delete Confirmation) | Completed (Phases 4, 5 & 6) |
| `src/episodes/` | Pure non-destructive episode segmentation, CJK/Latin WPM duration helpers, spoiler-safe Cold Open extractors, atomic IDB repository & manual split/merge/reset APIs | Completed (Phase 5) |
| `src/reader/` | Canonical `ReaderState` (incl. anchor-open jumps), zero-`innerHTML` content renderer + non-destructive Bionic Reading + `IllustrationUrlCache`, Continuous Scroll, VN Box, Listen view, 3-tier Navigation Sheet (live Bookmarks & Illustrations tabs) & Reader shell | Completed (Phases 6 & 7) |
| `src/tts/` | Controlled sequential single-paragraph Web Speech API controller, state machine, `voiceschanged` discovery & sleep timer | Completed (Phase 6) |
| `src/bookmarks/` | Canonical `STORES.BOOKMARKS` CRUD, active-beat upsert, pure search/filter/sort helpers & dedicated `#/bookmarks` global route | Completed (Phase 7) |
| `src/illustrations/` | Progressive spoiler-safe illustration repository, spoiler redaction, per-book Unlock All, managed `GalleryUrlCache`, reusable accessible Lightbox & dedicated `#/gallery` global route | Completed (Phase 7) |
| `src/backup/` | Versioned JSON User-State Backup schema (`ln-shelf-backup` v1), security validator, Merge/Replace dry-run planner, atomic single-tx IndexedDB restore engine & Settings Backup UI | Completed (Phase 8) |

---

## 3. Canonical Stable ID Specification

Implemented in `src/core/ids.js` and reused directly by `src/db/schema.js`, `src/epub/*`, `src/library/*`, `src/episodes/*`, `src/reader/*`, `src/bookmarks/*`, `src/illustrations/*`, and `src/backup/*`:

- **Book ID**: `bk_<16-hex-chars>` — derived from the SHA-256 digest of the original EPUB bytes (`createBookIdFromHash` / `isValidBookId`).
- **Chapter ID**: `<bookId>:ch:<0000-padded-spine-index>` (`createChapterId` / `isValidChapterId`).
- **Paragraph ID**: `<chapterId>:p:<00000-padded-ordinal>` (`createParagraphId` / `isValidParagraphId`).
- **Virtual Episode ID**: `<chapterId>:ep:<000-padded-episode-index>` (`createEpisodeId` / `isValidEpisodeId`).
- **Illustration ID**: `<bookId>:img:<0000-padded-ordinal>` (`createIllustrationId` / `isValidIllustrationId`).
- **Bookmark ID**: `bm_<timestamp-base36>_<8-hex-chars>` (`createBookmarkId` / `isValidBookmarkId`).

Because bookmarks, reading progress, TOC fragments, footnotes, illustration source positions, and cross-device JSON backups anchor to `(bookId, chapterId, paragraphId, charOffset)` and `contentHash`, splitting, merging, resetting, regenerating virtual episodes, or restoring backups across devices never invalidates reading progress, bookmarks, or illustration jumps (`resolveAnchorToEpisode` resolves stably by `paragraphId`).

---

## 4. Shared Reading State Contract (Implemented in Phases 6–8 — `src/reader/reader-state.js`)

All three reading modes (**Continuous Scroll**, **VN Box**, and **Listen / TTS**) consume and mutate a single canonical `ReaderState` persisted in `STORES.PROGRESS` (`ln-shelf-db` v1):

```js
{
  bookId: 'bk_...',
  chapterId: 'bk_...:ch:0003',
  episodeId: 'bk_...:ch:0003:ep:001',
  paragraphId: 'bk_...:ch:0003:p:00018',
  paragraphIndex: 18,
  scrollOffset: 24,
  charOffset: 0,
  percent: 42.5,
  mode: 'scroll' | 'vn' | 'listen',
  completedEpisodeIds: ['bk_...:ch:0000:ep:000', '...'],
  completedAt: 0,
  updatedAt: 1765900000000
}
```

- **Exact-beat auto-resume & anchor jumps (Phases 6–7)**: `openBook(bookId, { modeOverride, anchor })` loads saved progress, lazily ensures episodes via `episodeStore.ensureBookEpisodes`, resolves either the requested canonical `{ chapterId, paragraphId }` anchor (skipping Cold Open, highlighting `"Resumed here"`, preserving existing `completedEpisodeIds` & `completedAt`, and degrading gracefully via `classifyOpenAnchor` to chapter start or saved progress if an anchor cannot be resolved) or the saved `paragraphId`, and updates `book.lastOpenedAt` while preserving `book.updatedAt`.
- **Debounced + dirty-only lifecycle persistence**: Beat changes schedule a debounced flush (`650ms` trailing / `2000ms` maxWait); episode transitions, mode switches, anchor jumps, and manual re-anchoring flush immediately via synchronous `db.transaction([STORES.PROGRESS, ...], 'readwrite')`; `visibilitychange` (`hidden`) and `pagehide` flush **only** when `dirty === true`, clearing pending timers immediately.
- **Refinement #1 `completedEpisodeIds` reconciliation & post-restore sync**: `reanchorAfterEpisodeEdit()` reconciles `completedEpisodeIds` by paragraph-ID coverage across splits, merges, and resets; on `'backup:restored'` (Phase 8 Refinement #3), `shell.js` resets any cached in-memory Reader session via `readerState.closeBook()` so the next `#/reader` visit loads restored progress, episode boundaries, and settings fresh from IndexedDB.

---

## 5. IndexedDB Storage Architecture (`ln-shelf-db`, v1 — Unchanged Through Phase 8)

Database name: `ln-shelf-db` (`DB_VERSION = 1`). All 10 object stores are declared in `src/db/schema.js` and initialized synchronously by `src/db/migrations.js`:

| # | Store | `keyPath` | Indexes | Relationship & Responsibility |
| :- | :--- | :--- | :--- | :--- |
| 1 | **`books`** | `id` | `by_contentHash` (unique), `by_addedAt`, `by_lastOpenedAt`, `by_title` (`sortTitle`) | Lightweight catalog metadata, normalized nested TOC, counts, Phase 4 fields (`hasCustomCover`, `coverUpdatedAt`, `manualStatus`), Phase 5 episode fields (`episodeCount`, `episodesGeneratedAt`, `episodeSettingsSnapshot`, `hasManualEpisodeEdits`), and Phases 6–7 `lastOpenedAt` updates (preserving `updatedAt`). |
| 2 | **`epubFiles`** | `bookId` | *(none)* | **1:1 with `books`**. Immutable original EPUB `Blob`, filename, MIME type, byte size, and SHA-256 digest. Never mutated after import. |
| 3 | **`covers`** | `bookId` | *(none)* | **0..1:1 with `books`**. Magic-byte verified raster cover `Blob`. Custom covers store `isCustom: true` and preserve `originalCover` across repeated replacements so original EPUB covers can always be restored. |
| 4 | **`chapters`** | `id` | `by_bookId`, `by_book_spine` (`[bookId, spineIndex]`, unique) | **N:1 with `books`**. Chapter metadata, resolved footnotes, and `anchors` map (`origId -> paragraphId`). Immutable after import. |
| 5 | **`paragraphs`** | `id` | `by_bookId`, `by_chapterId`, `by_chapter_order` (`[chapterId, ordinal]`, unique), `by_book_order` (`[bookId, chapterIndex, ordinal]`, unique) | **N:1 with `books` & `chapters`**. Dedicated sanitized paragraph records addressable by stable `paragraphId` and ordered per chapter or whole book. Immutable after import. |
| 6 | **`episodes`** | `id` | `by_bookId`, `by_chapterId`, `by_book_order` (`[bookId, globalIndex]`, unique) | **N:1 with `books` & `chapters`**. Non-destructive virtual episode ranges referencing canonical `paragraphIds[]`, effective word counts, illustration counts/IDs, boundary reasons, manual flags (`isManual`), and spoiler-safe Cold Opens (Phases 5–6). |
| 7 | **`illustrations`** | `id` | `by_bookId`, `by_chapterId`, `by_book_ordinal` (`[bookId, ordinal]`, unique) | **N:1 with `books`**. Verified raster artwork `Blob` + source-position `(chapterId, chapterIndex, paragraphId, paragraphOrdinal, ordinal)` + numeric `unlockedAt` (`0` = spoiler-locked) and `unlockSource` (`'reading'` or `'manual-spoiler-override'`, populated idempotently in Phase 7 without ever altering Blob bytes). |
| 8 | **`progress`** | `bookId` | `by_updatedAt` | **1:1 with `books`**. Live canonical shared `ReaderState` persisted by `src/reader/reader-state.js` (Phases 6–7), read live by Library cards & Book Details (`Read Volume` / `Continue Reading` / `Completed`). |
| 9 | **`bookmarks`** | `id` | `by_bookId`, `by_book_chapter` (`[bookId, chapterId]`), `by_createdAt`, `by_updatedAt` | **N:1 with `books`**. Live canonical `(bookId, chapterId, paragraphId)` bookmarks, pinned quotes, and scene notes managed by `src/bookmarks/bookmark-store.js` (Phase 7) and wiped cleanly by 10-store cascade deletion. |
| 10 | **`settings`** | `key` | *(none)* | Persisted preferences (`ui.theme`, `library.viewMode`, `library.sortBy`, `reader.wpm`, `episodes.targetWords`, all 10 Phase 6 `reader.*` typography/mode/TTS keys, and optional per-book `book:<bookId>:*` keys) with automatic corrupt-default repair on startup. |

### Transaction & Durability Guarantees (`src/db/database.js`)
- **Strict synchronous scheduling**: `db.transaction()` enforces synchronous IDB request scheduling inside `workFn` and aborts immediately with `DB_TRANSACTION_ASYNC_MISUSE` if a callback returns a Promise.
- **Durability**: `db.transaction()` resolves **only** inside `tx.oncomplete`.
- **Atomic rollback**: Synchronous exceptions or `IDBRequest` errors abort the transaction so zero partial writes commit.
- **10-store cascade deletion**: `db.deleteBookCascade(bookId)` atomically deletes records for a book across all 10 object stores (`books`, `epubFiles`, `covers`, `chapters`, `paragraphs`, `episodes`, `illustrations`, `progress`, `bookmarks`, and any `book:<bookId>:*` keys in `settings`) while preserving global settings and sibling books.

---

## 6. Secure EPUB Processing & Sanitization Architecture (Phase 3 — `src/epub/`)

### 6.1 Multi-Layered ZIP Bomb & Archive Protection (`src/epub/zip-reader.js`)
- Validates ZIP local file header magic bytes (`PK\x03\x04`) and enforces archive caps (`250 MB` max archive, `5,000` max entries, `15 MB` single text entry, `25 MB` single image entry, `300 MB` absolute cumulative extracted ceiling).
- Inspects `entry.unsafeOriginalName` (raw untrusted ZIP header filename preserved by JSZip 3.10+) alongside normalized names, rejecting `../`, leading `/`, and NUL/control characters with `EPUB_PATH_TRAVERSAL`.
- Enforces **compression-ratio guard** (`> 100:1` on entries `>= 1 MB` uncompressed) and **cumulative expansion factor** (`<= max(32 MB, 25 × archiveSize)`).
- Uses JSZip's `internalStream('uint8array')` with chunk-by-chunk byte counting to abort mid-decompression if a spoofed ZIP header inflates past safe byte caps.
- Lazily reads only required archive entries (never inflates unused files or nested archives).
- Distinguishes real content DRM (`META-INF/rights.xml` or encrypted XHTML/images in `META-INF/encryption.xml` → `EPUB_DRM_PROTECTED`) from benign IDPF/Adobe font obfuscation on `.ttf`/`.otf`/`.woff`/`.woff2`.

### 6.2 SHA-256 Hashing & Fallback Decision (`src/epub/hash.js`)
- **Primary**: Native Web Crypto API (`crypto.subtle.digest('SHA-256', bytes)`), hardware-accelerated across all secure PWA origins (HTTPS and loopback localhost).
- **Justified Fallback**: Zero-dependency FIPS 180-4 pure-JS SHA-256 (`sha256PureJs`), invoked strictly when `crypto.subtle` is unavailable (e.g., plain LAN HTTP testing). Cross-verified bit-for-bit against NIST vectors and `crypto.subtle`.

### 6.3 Detached Zero-Network XHTML Parsing & Explicit SVG Policy (`src/epub/sanitizer.js`, `src/epub/asset-extractor.js`)
- **Detached parsing**: Parses chapter markup via `DOMParser('application/xhtml+xml')`, falling back on malformed XML to detached `DOMParser('text/html')` (`defaultView === null`). Untrusted nodes are never attached to the live `document`; verified in Playwright to emit **zero outbound network requests** even on malformed HTML containing remote `<img>`, `<link>`, and `<iframe>` tags.
- **Allowlist inline serialization**: Drops executable/active subtrees, strips all `on*` handlers, `style`, and external/dangerous URLs, preserves literary formatting (`em`, `strong`, `<ruby>` furigana, `br`, `q`, `code`), and converts internal/footnote links into inert `data-ln-*` attributes.
- **Explicit SVG policy**: Raw `<svg>` elements are never retained in `paragraph.html`; inline chapter `<svg><image>` wrappers for local rasters are promoted cleanly to illustration blocks; standalone `.svg` and disguised non-raster files are rejected via `detectSafeRasterMime` (JPEG, PNG, GIF, WebP only).

### 6.4 Precise Cancellation & Atomic 7-Store Transaction Semantics (`src/epub/importer.js`)
- Cooperatively checks `AbortSignal` between every pre-commit stage (`validating`, `hashing`, `unpacking`, `parsing-metadata`, `extracting-chapters`, `extracting-assets`, `segmenting-episodes`, `checking-quota`), chapter, and asset (`EPUB_IMPORT_CANCELED` with zero DB writes).
- Runs pre-commit virtual episode segmentation via `segmentBookIntoEpisodes` using the optional `settings` store's `episodes.targetWords` (defaulting safely to `700` when `settings` is omitted), pre-validates all records synchronously against `validateStoreRecord`, and commits `books`, `epubFiles`, `covers`, `chapters`, `paragraphs`, `episodes`, and `illustrations` atomically inside one synchronous `db.transaction(..., 'readwrite')` after pre-flight `quota.canStoreBytes()` verification.

---

## 7. Library & Bookshelf Architecture (Phase 4 — `src/library/`)

### 7.1 Pure Query Engine & Reading-Status Precedence (`src/library/query.js`)
- **Reading-status precedence (`deriveReadingState`)**:
  1. `automaticStatus` derives exclusively from real, read-only `STORES.PROGRESS` records (`percent >= 100 || completedAt > 0` → `completed`; `percent > 0 || paragraphId || chapterId` → `reading`; else `not-started`).
  2. Optional `book.manualStatus` (`null | 'not-started' | 'reading' | 'completed'`) overrides `displayStatus` only (`statusSource: 'manual'`) without ever altering `STORES.PROGRESS` or fabricating percentages.
- **Search, Sorting, Filters & Facets**: Multi-token search across `title`, `author`, and `series`; 7 sort orders (`recent-added`, `recent-updated`, `recent-read`, `title-asc`, `title-desc`, `author-asc`, `series-order` with numeric volume extraction via `parseVolumeNumber`); combinable Status, Author, Series, and Cover Presence filters; live category counts (`computeCategoryCounts`).
- **Strict Series Grouping (`groupBooksBySeries`)**: Groups volumes strictly by trimmed case-insensitive `series` metadata (never auto-merging unrelated books with similar titles), sorting volumes numerically (`1`, `2`, `10`, decimals, unnumbered last) while leaving standalone books accessible under `All Books`.
- **Incremental Pagination (`paginateItems`)**: Renders `DEFAULT_PAGE_SIZE = 24` items initially and expands cleanly in 24-item increments for large libraries without eager off-page DOM creation or cover decoding.

### 7.2 Library Repository & Safe Mutations (`src/library/library-store.js`)
- **`loadLibrary()`**: Joins `books` and `progress` inside a single synchronous `readonly` transaction with a monotonic `loadSeq` token (`isLatest`) preventing stale async reads from overwriting newer state.
- **`getBookDetail(bookId)`**: Reads `books`, `progress`, and `covers` metadata inside one synchronous `readonly` transaction.
- **`updateBookMetadata(bookId, patch)`**: Validates required non-empty `title`, recomputes `sortTitle`, preserves all unrelated fields, never modifies `STORES.EPUB_FILES` or `STORES.PROGRESS`, and emits `'library:changed'`.
- **`replaceBookCover(bookId, file)` & `restoreBookCover(bookId)`**: Runs binary magic-byte validation (`validateCoverFile`, max `25 MB`, JPEG/PNG/WebP/GIF only; rejects SVG/HTML/executables) and `quota.canStoreBytes()` **before** opening the synchronous atomic `[books, covers]` write transaction. Preserves `originalCover` across repeated custom replacements (with a read-only `epubFiles` fallback helper if needed) and restores either the original EPUB cover or the generated typographic fallback when removing a custom cover.
- **`deleteBook(bookId)`**: Delegates exclusively to `db.deleteBookCascade(bookId)`, invalidates `coverCache`, refreshes quota, and emits `'library:changed'`.

### 7.3 Cover Object-URL Lifecycle & Fallback Covers (`src/library/cover-cache.js`, `src/library/fallback-cover.js`)
- **CoverCache**: Validates stored cover Blobs via a fast 16-byte `.slice(0, 16)` header check (`detectSafeRasterMime`), caches at most one Object URL per `(bookId, revision)`, deduplicates concurrent loads, exposes a synchronous `peek()` fast path for zero-flicker Grid ↔ List / sort / pagination renders, and self-heals truncated/corrupted images via `<img>` `onerror` → `markCorrupted(bookId)` → fallback cover swap.
- **Safe Pruning & Route Cleanup**: While active on `#/library`, pruning above a 72-URL working threshold inspects every mounted `img[data-cover-book-id]` in the active Library DOM so URLs attached to rendered images are **never** revoked; navigating away (`libraryView.unmount()`) detaches DOM first and calls `coverCache.revokeAll()`, paired with a `pagehide` safeguard.
- **Typographic Fallback Covers**: Deterministic FNV-1a palette selection across 6 theme-harmonized archival book-cloth palettes, built strictly with `document.createElement` (zero `innerHTML`), Unicode/surrogate-pair safe monograms, and WCAG AA contrast across all 4 themes.

### 7.4 Bookshelf UI & Accessible Book Details Dialog (`src/library/library-view.js`, `src/library/book-detail-modal.js`)
- **Non-Destructive Toolbar Updates**: Typing in `#library-search-input`, changing sorts/filters/categories, or resizing viewports updates only `#library-results-region` and count badges—preserving input focus, caret position, and query state across Grid ↔ List toggles.
- **Series Drill-Down Ergonomics**: Entering a series moves focus to `#btn-series-back`, exiting via Back or `Escape` restores focus to the exact series card, and editing/deleting the last book inside an active series drill-down automatically exits the orphaned series and restores focus via `focusBookOrFallback()`.
- **Accessible Dialog / Sheet / Side Panel**: `role="dialog"` (and `role="alertdialog"` for Delete Confirmation with default focus on `Cancel`), `aria-modal="true"`, `#app-shell` `inert` + `aria-hidden="true"`, `Tab`/`Shift+Tab` focus trap, `html.modal-open` scroll lock, multi-level `Escape` hierarchy (never leaking to `#context-panel` or series underneath), isolated `stagedPreviewUrl` with live `onload`/`onerror` decode verification before enabling `Save Cover`, read-only `#detail-spec-episodes` row with `openSeq`-guarded, subview-safe lazy `ensureBookEpisodes` hydration for legacy pre-Phase-5 books (updating text in place only when `mode === 'details'` and `#detail-spec-episodes` is connected), and live `#btn-detail-read` launch into `#/reader/<bookId>` (`Read Volume` / `Continue Reading` / `Completed`).

---

## 8. Virtual Episode Engine Architecture (Phase 5 — `src/episodes/`)

### 8.1 Non-Destructive Virtual Reference Contract
- Virtual episodes stored in `STORES.EPISODES` are pure reference windows (`startOrdinal..endOrdinal`, `startParagraphId`, `endParagraphId`, `paragraphIds[]`) pointing at immutable records in `STORES.PARAGRAPHS`.
- Original EPUB binaries (`STORES.EPUB_FILES`), chapters (`STORES.CHAPTERS`), paragraphs (`STORES.PARAGRAPHS`), illustrations (`STORES.ILLUSTRATIONS`), bookmarks (`STORES.BOOKMARKS`), and reading progress (`STORES.PROGRESS`) are **never** opened in `'readwrite'` mode by `src/episodes/episode-store.js`.

### 8.2 Intelligent Segmentation Heuristics (`src/episodes/segmenter.js`)
- **Strict official chapter boundaries**: `segmentBookIntoEpisodes` orders chapters by `spineIndex` and segments each chapter independently—never merging across official EPUB chapter boundaries.
- **Configurable word bounds (`normalizeTargetWords`)**: Clamps `targetWords` to `[300, 1500]` (presets: Short `500`, Standard `700` default, Long `900`), deriving `minWords = 0.72×`, `maxWords = 1.28×` (`504–896` words at default `700`), `hardMaxWords = 1.45×`, `minSceneBreakWords = max(150, 0.30×)`, and `minTailWords = max(120, 0.35×)`.
- **Natural scene breaks**: Detects `<hr>`, ornamental divider text (`* * *`, `◇ ◇ ◇`, `———`, `※ ※ ※`, `❦`) while explicitly excluding light-novel ellipsis/reaction dialogue beats (`"..."`, `……`, `?!`, `「……！」`), grouping consecutive dividers onto the closing episode, and starting new episodes on interior sub-headings once both sides meet `minSceneBreakWords`.
- **Scored paragraph boundaries & anti-orphan balancing**: Within `[minWords, hardMaxWords]`, penalizes splitting inside short dialogue exchanges (`<= 35` words per turn), detaching `footnote` blocks from `footnoteRefs` paragraphs, stranding headings at episode ends, or starting episodes with dividers; absorbs or midpoint-rebalances trailing orphan tails (`< minTailWords`).
- **Edge cases & partition verification**: Short chapters and illustration-only frontispieces stay single episodes (`wordCount: 0`, `isIllustrationOnly: true`); single oversized paragraphs (`>= hardMaxWords`) isolate cleanly without mid-paragraph splits; massive single-chapter volumes (30,000+ words) partition in O(N) time; every chapter partition is strictly verified by `validateEpisodePartition` (zero gaps, zero overlaps, schema-valid `STORES.EPISODES` records).

### 8.3 Reading Pace & Duration Estimation (`src/episodes/duration.js`)
- **Mixed-script word counting (`countEffectiveWords`)**: Combines Latin whitespace-delimited alphanumeric words with CJK/Kana/Hangul character conversion (`ceil(cjkChars / 2)`) while counting `hr` and `illustration` blocks as `0` reading words, without mutating stored `paragraphs`.
- **Configurable WPM (`reader.wpm`)**: Valid integer range `100–600 WPM` (default `220 WPM`), driving `estimateDurationSeconds`, `formatDurationLabel` (`Illustration`, `0 min`, `< 1 min`, `3 min`, `1 hr 15 min`), `estimateEpisodeDuration`, `estimateRemainingEpisodeDuration(episode, chapterParagraphs, currentParagraphId, wpm, { includeCurrent })`, and `estimateBookReadingStats`.

### 8.4 Spoiler-Safe Deterministic Cold Open (`src/episodes/cold-open.js`)
- **`extractPreviouslyExcerpt`**: Returns `null` for a book's first episode; otherwise walks backward from `prevEpisode.endOrdinal` skipping `hr`, `illustration`, `footnote`, and scene dividers, pulling one preceding prose line when the closing beat is brief (`< 45` chars), and trims cleanly on Unicode code-point / sentence / word boundaries (supporting same-chapter and cross-chapter transitions).
- **`extractUpNextHook`**: Inspects strictly only the opening blocks (never peeking deep into the episode body to avoid spoilers), captures an optional opening heading as `sceneHeading`, trims the first prose/dialogue line cleanly (empty string `''` on illustration-only episodes), and reports `{ hasIllustrations, illustrationCount }` strictly from `illustrationCount` / `paragraph.illustrationId` without ever accessing `STORES.ILLUSTRATIONS` Blobs, alt text, or captions.

### 8.5 Atomic Repository, Manual Adjustments & Anchor Stability (`src/episodes/episode-store.js`)
- **Indexed reads**: `getBookEpisodes` (`by_book_order`), `getChapterEpisodes` (`by_chapterId`), `getEpisode`, and `resolveAnchor`.
- **Resilient per-book serialization lock (`withBookLock`)**: Serializes lazy generation and manual edits per `bookId` (allowing distinct books to run concurrently) and recovers cleanly after any rejected operation so errors (`EPISODE_INVALID_SPLIT_POINT`, `EPISODE_CROSS_CHAPTER_MERGE`, `EPISODE_NON_ADJACENT_MERGE`, etc.) never poison or deadlock subsequent calls.
- **Strictly synchronous delete-then-put write transaction**: `replaceBookEpisodesTransaction` pre-validates all episodes and contiguous `globalIndex` before opening `db.transaction([STORES.EPISODES, STORES.BOOKS], 'readwrite', (ctx) => ...)`, verifies `liveBook` exists, deletes all existing episodes for `bookId` via `ctx.deleteByIndexCursor(STORES.EPISODES, 'by_bookId', bookId, onCount)`, queues all `episodesStore.put(ep)` calls strictly inside `onCount` (avoiding `by_book_order` unique-index `ConstraintError` and `DB_TRANSACTION_ASYNC_MISUSE`), and patches only the 4 additive episode metadata fields on `liveBook` while preserving `liveBook.updatedAt` and all user-edited metadata.
- **Manual adjustment & lazy APIs**: `ensureBookEpisodes` (idempotent lazy generation for legacy pre-Phase-5 books), `splitEpisode`, `mergeAdjacentEpisodes` (strictly same-chapter & adjacent), `resetChapterEpisodes` (preserves sibling chapters' manual edits and refreshes adjacent cross-chapter Cold Opens), and `regenerateBookEpisodes`. All operations preserve stable `paragraphId`s so existing bookmarks and progress records resolve accurately via `resolveAnchor`.
- **Settings UI (`#/settings` — `src/ui/shell.js`)**: Provides synced WPM slider/number (`100–600`), Target Episode Length presets (`Short 500`, `Standard 700`, `Long 900`) + custom input (`300–1500`), live duration preview, inline `role="alert"` validation, persistent vs. memory-fallback warnings, and explicit copy clarifying that changing target episode length applies only to newly imported books and explicit chapter/book resets without silently overwriting existing books or manual episode edits.

---

## 9. Unified Reader & TTS Architecture (Phase 6 — `src/reader/`, `src/tts/`)

### 9.1 Safe Content Rendering, Non-Destructive Bionic Reading & Illustration Cache (`src/reader/content-renderer.js`)
- **Zero-`innerHTML` live DOM pipeline**: Parses sanitized `paragraph.html` inside a detached `DOMParser('text/html')` document and walks only an explicit safe-tag allowlist (`em`, `strong`, `i`, `b`, `u`, `s`, `sup`, `sub`, `small`, `code`, `q`, `cite`, `span`, `ruby`, `rb`, `rt`, `rp`, `br`, `a`), constructing live DOM nodes exclusively via `document.createElement` / `document.createTextNode` and rejecting scripts/handlers/remote URLs.
- **Non-destructive Bionic Reading (`computeBionicPrefixLength`)**: Wraps leading Latin letters of words in `<b class="bionic-lead">` purely at render time, skipping `<rt>` furigana, `<code>`, contractions' apostrophes, and CJK text while leaving `paragraph.text` and `STORES.PARAGRAPHS` strictly untouched for TTS and storage.
- **Clickable Translator Notes / Footnotes**: Upgrades `a[data-ln-footnote-id]` anchors into accessible `<button class="ln-noteref-btn">` controls opening zero-`innerHTML` Footnote Popovers (`renderFootnoteContent`), with `Escape` returning focus directly to the triggering note button.
- **Read-only `IllustrationUrlCache`**: Validates stored illustration Blobs via `detectSafeRasterMime` (JPEG/PNG/GIF/WebP), caches one Object URL per `illustrationId` across same-episode mode switches, revokes per-episode URLs on episode transitions (`revokeEpisode`), and revokes all URLs after DOM detachment on `readerView.unmount()` (`revokeAll`). Never writes to `STORES.ILLUSTRATIONS.unlockedAt`.

### 9.2 Reading Modes, Cold Open / Episode Complete & Personalization (`src/reader/reader-view.js`, `vn-mode.js`, `listen-mode.js`, `src/tts/tts-controller.js`)
- **Router Deep-Links (`src/core/router.js`)**: Parses `#/reader/<bookId>` (with `try/catch` around `decodeURIComponent` for malformed hashes) and plain `#/reader` (auto-resuming the most recently read volume or rendering an honest Quick-Pick / Empty state). Book Details' `#btn-detail-read` launches directly into `#/reader/<bookId>` and reflects live `'reader:progress'` updates (`Read Volume` → `Continue Reading` → `Completed`).
- **Spoiler-Safe Cold Open & Episode Complete**: Fresh episodes (`paragraphIndex === 0 && scrollOffset === 0`) present Phase 5's `episode.coldOpen` (`Previously`, `Up Next`, WPM duration, illustration count badge with zero decoded Blobs); mid-episode resume skips Cold Open and displays `"Resumed here"`. Episode completion renders `"Next Episode (~X min)"` + `"Save & Take a Break"`, while final-episode completion persists `percent = 100` & `completedAt > 0` with `"Back to Library"` / `"Read from Beginning"`.
- **Mode B — Continuous Scroll**: Renders full episode beats with debounced viewport scroll tracking (`IntersectionObserver` + scroll-stop), live typography/Bionic reflow scroll-anchor suppression, and Reading Personalization persisted across 10 `reader.*` settings (`reader.mode`, `reader.theme` including Reader-scoped **AMOLED Black `#000000`**, `reader.fontSize` `14–26px`, `reader.lineHeight` `1.4–2.2`, local system `reader.fontFamily` `serif|sans|mono`, `reader.width` `narrow|standard|wide`, `reader.bionicReading`, `reader.ttsRate`, `reader.ttsVoiceUri`, `reader.autoAdvanceEpisode`).
- **Mode A — Visual Novel (VN Box) (`src/reader/vn-mode.js`)**: Bottom-anchored single-beat dialogue card with lower-area tap-to-advance, strict interactive-control/selection/overlay click isolation, touch swipe (`left`/`right`), keyboard navigation (`ArrowRight`/`ArrowLeft`/`Space` with `event.preventDefault()` scroll lock), previous-beat context line, and inline illustration staging.
- **Mode C — Controlled Listen / Web Speech API TTS (`src/tts/tts-controller.js`, `src/reader/listen-mode.js`)**: Sequential single-paragraph `SpeechSynthesisUtterance` queue feeding strictly raw `paragraph.text` (never Bionic markup), explicit state machine (`idle`, `speaking`, `paused`, `stopped`, `unsupported`, `error`), monotonic `speechSessionId` stale-callback rejection, `1.0×`/`1.25×`/`1.5×`/`1.75×` persisted speed pills, async `voiceschanged` discovery with empty-list fallback, `15m`/`30m` sleep timer, clickable highlighted transcript, clean non-speaking handling of 0-word illustration-only episodes (`#listen-illustration-notice`), synchronous `speechSynthesis.cancel()` on mode/episode/route/pagehide teardown, and an honest notice regarding mobile browser background-speech suspension.

### 9.3 Responsive Navigation Sheet & Live Manual Episode Controls (`src/reader/navigation-sheet.js`)
- **Three-Tier Presentation**: Bottom sheet modal on Phone Portrait (`390×844`), centered modal drawer on Phone Landscape (`844×390`) & Tablet (`768×1024`, `1024×768`) with `Tab`/`Shift+Tab` focus trap and unconditional `body` scroll-lock cleanup on close/unmount/`pagehide`/resize, and a toggleable persistent sticky `340px` side panel (`role="complementary"`, unobstructed prose, mutually exclusive with Shell's `#context-panel`) on Desktop (`≥ 1200px`).
- **Accessible 3-Tab Interface (`role="tablist"`)**: `ArrowLeft`/`ArrowRight`/`Home`/`End` roving-tabindex navigation across:
  - **Chapters & Episodes**: Expandable Chapter Accordion with WPM durations, illustration badges, completion checkmarks, `"Jump to Current Spot"`, and live **Split at Current Beat**, same-chapter **Merge with Next**, and **Reset Chapter Episodes** wired to `episodeStore` + `readerState.reanchorAfterEpisodeEdit()`.
  - **Bookmarks** *(Phase 7)*: Live volume bookmarks, pinned quotes, and scene notes with dynamically resolved episode badges, one-tap Jump (stopping TTS synchronously in Listen mode), Edit, and Delete.
  - **Illustrations** *(Phase 7)*: Live locked Spoiler Shield cards (zero `<img>`, zero metadata, zero Blob decodes) vs. unlocked thumbnails hydrated via a dedicated `GalleryUrlCache` (revoked on tab exit/close/`pagehide`), clickable thumbnails launching the reusable Lightbox (with AMOLED/4-theme sync and nested modal scroll-lock preservation), `"Jump to Scene"`, and per-book `"Unlock All (Spoilers)"` confirmation.

---

## 10. Bookmarks, Notes & Progressive Spoiler-Safe Illustration Gallery (Phase 7 — `src/bookmarks/`, `src/illustrations/`)

### 10.1 Canonical Bookmarks, Pinned Quotes & Scene Notes (`src/bookmarks/bookmark-store.js`, `bookmarks-view.js`)
- **Anchor Stability**: Every entry anchors strictly to `(bookId, chapterId, paragraphId)` in `STORES.BOOKMARKS` (`ln-shelf-db` v1) and resolves its live episode dynamically via `episodeStore.resolveAnchor` / `readerState.openBook(bookId, { anchor })`, surviving virtual episode splits, merges, resets, and target-word regenerations without data loss.
- **In-Reader Ergonomics (`src/reader/reader-view.js`, `vn-mode.js`, `listen-mode.js`)**: Quick triggers across Scroll, VN Box (click/keyboard isolated from beat advance), and Listen Mode (zero interruption to active speech synthesis) open `#reader-bookmark-dialog`. `upsertForParagraph` upgrades/edits an existing entry on the active `paragraphId` (Refinement #2) to avoid accidental duplicates, while `getScopedReadingSelectionText()` restricts quote prefills strictly to text selected inside active reading prose.
- **Dedicated `#/bookmarks` Global Route (`src/bookmarks/bookmarks-view.js`, `src/styles/bookmarks.css`)**: Stable two-region DOM shell preserving search input focus/caret during live multi-token search across quote, note, chapter title, and volume title; Volume filter (auto-resetting if a filtered volume is deleted); Kind pills (`All`, `Bookmarks`, `Pinned Quotes`, `Scene Notes`); 3-way Sort (`newest`, `oldest`, `book`); accessible Edit modal (`#bookmarks-edit-dialog`, `role="alert"` validation) and Delete `alertdialog` (`#bookmarks-delete-dialog`, Cancel focused by default); one-tap `"Jump to Scene"`; live Desktop `#context-bookmarks-stats`; and monotonic `loadSeq` stale-refresh protection.

### 10.2 Progressive Spoiler-Safe Illustration Gallery & Accessible Lightbox (`src/illustrations/illustration-store.js`, `gallery-view.js`, `lightbox.js`)
- **Strict Spoiler Redaction (`toSafeIllustrationItem`)**: Locked records (`!(unlockedAt > 0)`) never expose `blob`, `alt`, `caption`, `href`, `mimeType`, `byteSize`, or chapter titles. Locked gallery & Navigation Sheet tiles render strictly **zero `<img>` elements** and trigger **zero `URL.createObjectURL` calls**.
- **Gated Auto-Unlocking & Explicit Per-Book Override**: Reaching an illustration beat in Scroll, VN Box, or Listen Mode calls idempotent synchronous `unlockIllustration(id, { source: 'reading' })` — strictly gated in Continuous Scroll (Refinement #1) so Cold Open, initial layout, and `suppressScrollTracking` resume scrolling never unlock unread artwork. Readers who intentionally wish to reveal remaining art early may confirm the per-book `"Unlock All (Spoilers)"` `alertdialog` (defaulting focus safely to Cancel), running cursor-validated `unlockAllForBook(bookId)` that preserves all Blob bytes and existing `'reading'` unlock timestamps.
- **Managed `GalleryUrlCache` & Zero-Leak Hygiene**: Enforces both `record.unlockedAt > 0` and binary raster magic-byte verification (`detectSafeRasterMime`) before decoding, with active-DOM-safe `prune()` on filter changes and unconditional `revokeAll()` after DOM detachment on `unmount()` / `pagehide` (`URL_SPY leaked === 0`).
- **Reusable Accessible Lightbox (`src/illustrations/lightbox.js`)**: Shared across `#/gallery` and Navigation Sheet's `"Illustrations"` tab; implements `role="dialog"`, `aria-modal="true"`, `Tab`/`Shift+Tab` focus trap, `ArrowLeft`/`ArrowRight` stepping strictly across unlocked artwork only, readonly chapter title resolution, `"Jump to Scene"`, nested scroll-lock preservation over Phone/Tablet modal Navigation Sheets, graceful `#lightbox-fallback` for corrupted/missing rasters, and module-level coordinator (`isAnyLightboxOpen`, `closeActiveLightbox`) ensuring orphan-proof teardown on route/history transitions (`history.back()`), `Escape`, and `pagehide`, plus blocking `Alt+1..5` while modal overlays are active.

---

## 11. Memory-Safe JSON Backup & Restore Architecture (Phase 8 — `src/backup/`)

### 11.1 Versioned User-State Schema & Security Validation (`src/backup/backup-schema.js`)
- **Memory-safe JSON User-State Backup (`ln-shelf-backup` v1, Decision #1)**: Exports lightweight portable JSON capturing user reading state across all volumes without duplicating multi-megabyte EPUB binaries or illustration Blobs in memory: `books[]` (library `tags`, `manualStatus`, `lastOpenedAt`, `contentHash`, `title`), `progress[]`, `bookmarks[]`, `illustrationUnlocks[]` (unlocked IDs, `unlockedAt`, `unlockSource` — **never** exporting locked artwork metadata or Blobs), `manualEpisodes[]` (user-edited chapter episode boundaries & snapshots), and `settings` (global + per-book). Re-links restored volumes across devices by `bookId` or SHA-256 `contentHash`.
- **Export/Import Allowlist Symmetry (Stage 1 Guardrail #1)**: `buildBackupPayload()` filters `STORES.SETTINGS` through the exact same allowlist (`SETTING_KEYS` + valid `book:<validBookId>:*` keys) enforced on import so every exported JSON file round-trips cleanly with zero warnings.
- **Strict Untrusted-JSON Hardening**: `parseBackupJson()` enforces a **`15 MB` (`MAX_BACKUP_BYTES`) byte cap before `.trim()`**, rejects invalid JSON (`BACKUP_INVALID_JSON`), rejects unsupported `format`/`schemaVersion` (`BACKUP_UNSUPPORTED_SCHEMA`), walks the parsed tree up to **depth `12`** (`MAX_DEPTH`), rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`) with `BACKUP_POLLUTED_PAYLOAD`, and validates all canonical IDs (`bookId`, `chapterId`, `paragraphId`, `illustrationId`, `bookmarkId`), enums (`mode`, `kind`, `manualStatus`, `unlockSource`), and allowlisted setting values.

### 11.2 Pure Dry-Run Planner & Conflict Resolution (`planBackupRestore`)
- Computes a deterministic dry-run preview before any IndexedDB write: matched vs. unmatched volumes (by `bookId` / `contentHash`), per-store add/update/preserve/replace counts, non-fatal warnings, and normalized pre-validated writes.
- **Merge Mode (default, non-destructive)**:
  - Progress: newer `updatedAt` wins while unioning & reconciling `completedEpisodeIds` by paragraph coverage.
  - Bookmarks: merges by canonical `id` (newer `updatedAt` wins on collision) while preserving local-only entries.
  - Illustration unlocks: monotonic union (never re-locks unlocked artwork; preserves earliest `'reading'` timestamp over `'manual-spoiler-override'`).
  - Manual episodes: applies backed-up chapter boundaries only where paragraphs match cleanly without clobbering untouched local books.
  - Settings: applies valid allowlisted backup keys while preserving unspecified local keys.
- **Replace Mode (explicit confirmation required)**:
  - **Unmatched-volume safety (Refinement #2)**: Never deletes `STORES.BOOKS` records and never inserts orphaned `PROGRESS`, `BOOKMARKS`, `ILLUSTRATIONS`, or `EPISODES` records for backed-up volumes absent from local IndexedDB.
  - **Local-book episode safety (Stage 1 Guardrail #2)**: Replaces user state on matched volumes and cleanly rebuilds any reset manual episode overrides on all local books (including local books omitted from the backup) into valid non-empty automatic episodes via Stage 1's `segmentBookIntoEpisodes` + `validateEpisodePartition` so no volume is ever left with `0` episodes.

### 11.3 Atomic Single-Transaction IndexedDB Engine (`src/backup/backup-store.js`)
- **Pre-commit preparation**: Parses, validates, plans, and pre-builds/partition-validates all replacement episode partitions **before** opening the write transaction.
- **Single synchronous `'readwrite'` transaction**: Opens strictly `[STORES.BOOKS, STORES.EPISODES, STORES.ILLUSTRATIONS, STORES.PROGRESS, STORES.BOOKMARKS, STORES.SETTINGS]` (`EPUB_FILES`, `COVERS`, `CHAPTERS`, and `PARAGRAPHS` are **never** opened in `'readwrite'` mode). Runs all reads/deletes/puts strictly synchronously via request/cursor callbacks (zero `async/await` inside `db.transaction()`), updates `STORES.ILLUSTRATIONS` unlock fields in place without touching stored `Blob` bytes, and aborts atomically with zero partial writes on any validation or storage failure.
- **Post-commit synchronization (Refinement #3)**: Re-initializes `settings.init()`, refreshes `quota.refresh()`, and emits `'backup:restored'`, `'library:changed'`, `'episodes:changed'`, `'bookmarks:changed'`, `'illustrations:changed'`, and `'reader:progress'`. `shell.js` responds to `'backup:restored'` by immediately applying the restored UI theme, clearing any cached in-memory Reader session via `readerState.closeBook()` so the next `#/reader` visit hydrates fresh restored progress/episodes/settings, and refreshing `#/settings` & Desktop `#context-settings-stats`.

### 11.4 Settings Backup & Restore UI (`src/backup/backup-panel.js`, `src/styles/backup.css`)
- **Live User Data & Storage Summary (`#/settings`)**: Replaces Phase 5/6 placeholder notices with live counts across books, bookmarks/pinned quotes/scene notes, unlocked/total illustrations, manual episode overrides, and `navigator.storage.estimate()` usage/quota (paired with Desktop's live `#context-settings-stats` sidebar card).
- **Zero-Leak Export & Dry-Run Preview**: Export downloads `ln-shelf-backup-YYYYMMDD-HHMMSS.json` and immediately revokes its temporary Object URL (`URL_SPY leaked === 0`). Importing a `.json` file renders a stateful Dry-Run Preview surviving viewport/quota refreshes, crisp Merge/Replace conflict pills (zero `background-color` transition contrast dip), an in-flight busy lock (`aria-busy="true"`, disabled controls — Stage 2 Guardrail #1), automatic preview clearing/re-planning on `library:changed` / `epub:imported` (Stage 2 Guardrail #2), and an accessible `role="alertdialog"` Replace confirmation modal (`#backup-replace-dialog`, Cancel focused by default, focus trap, `Alt+1..5` shortcut blocking, and unconditional `body` scroll-lock cleanup on close/unmount/`pagehide`).

---

## 12. Three-Tier Responsive Layout System

| Tier | Breakpoint | Primary Navigation | Library, Bookmarks, Gallery & Settings Layouts | Reader & Secondary Panels |
| :--- | :--- | :--- | :--- | :--- |
| **Phone** | `< 768px` | Fixed bottom nav bar (`≥ 44px` hit targets, safe-area aware, compacted in short landscape) | 2-column Library cover Grid, single-column Bookmarks & Gallery grids, full-width Spoiler Shields & stacked Settings Backup / Storage / Reading Pace cards | Bottom-anchored Book Details & Navigation Sheet modals (`max-height: 84–92dvh`, safe-area aware), centered Lightbox & confirmation dialogs (`#backup-replace-dialog`), one-handed VN Box & compact Scroll/Listen controls |
| **Tablet** | `768px – 1199px` | Persistent left navigation rail (`82px`; compacted to `68px` icon rail on short-height landscape `844×390`) | Adaptive `auto-fill` Library Grid (3–5 cols), 1–2 col Bookmarks grid, 2-col Gallery & volume progress grids, 2-column Settings cards & Backup summary metrics | Centered Book Details, Navigation Sheet modal drawers (`560–680px` max; compact landscape modal at `844×390`), Lightbox & Replace confirmation dialogs, centered reading surface |
| **Desktop** | `≥ 1200px` | Collapsible left sidebar (`248px` expanded / `80px` collapsed) | Multi-column Library Grid (4–6 cols), 2-col Bookmarks grid, 3-col Gallery grid, structured 2-column Settings Backup, Reading Pace & Storage cards | Right-docked slide-over Book Details panel, toggleable `340px` persistent Reader Navigation side panel beside unobstructed prose, accessible Lightbox (`1040px` max), and toggleable `312px` right Context panel (live stats for Library, Reader, Bookmarks, Gallery & Settings `#context-settings-stats`) |

---

## 13. Themes, Security CSP & PWA Caching Policy

- **Themes & Persisted Settings**: `midnight` (default `#0f131a`), `dusk`, `sepia`, `paper` persisted in IndexedDB `settings['ui.theme']`, plus Reader-scoped **AMOLED Black (`#000000`)** persisted in `settings['reader.theme']` (propagated to Reader overlays and Lightbox opened from Reader), alongside library, episode, typography, Bionic Reading, and TTS preferences (all preserved across JSON Backup/Restore with explicit in-memory fallback warnings when IndexedDB is unavailable).
- **CSP** (`index.html`): `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' https://api.github.com; media-src 'self' blob:; object-src 'none'; frame-src 'none'; base-uri 'self'; form-action 'self'` (`https://api.github.com` is used exclusively when the user manually clicks `#btn-check-updates` in `#/settings`; zero `unsafe-eval`, zero automatic remote calls).
- **Service Worker (`sw.js`, `ln-shelf-shell-v16`)**: Pre-caches an explicit **69-asset** static app-shell allowlist (including `./vendor/jszip.min.js`, all 9 `./src/styles/*.css` sheets, all 7 `./src/core/*.js` modules incl. `native-bridge.js` and `update-checker.js`, all 10 `./src/epub/*.js` modules, all 5 `./src/episodes/*.js` modules, all 6 `./src/library/*.js` modules, both `./src/bookmarks/*.js` modules, all 3 `./src/illustrations/*.js` modules, all 6 `./src/reader/*.js` modules, `./src/tts/tts-controller.js`, and all 3 `./src/backup/*.js` modules) relative to `self.registration.scope`, purges obsolete `ln-shelf-shell-*` caches on `activate`, provides offline `./index.html` navigation fallback, and **never** writes imported EPUBs, book blobs, or user backups to Cache Storage.

---

## 14. Capacitor Android `.apk` Packaging, Native TTS & CI Architecture (Post-v1.0)

- **Zero-Bundler Packaging (`package.json`, `capacitor.config.json`, `scripts/prepare-capacitor-www.mjs`, `vercel.json`)**: Pins `@capacitor/core`, `@capacitor/cli`, `@capacitor/android`, `@capacitor/app`, and `@capacitor-community/text-to-speech` to `^8.0.0` strictly as `devDependencies` (zero web runtime dependencies, no bundler rewrite). `scripts/prepare-capacitor-www.mjs` deterministically stages strictly the clean static web app (`index.html`, `manifest.webmanifest`, `assets/`, `vendor/`, `src/`) into gitignored `www/`, rejecting `node_modules/`, `.git/`, `docs/`, `scripts/`, `sw.js`, `.epub`, and `.apk`. `server.androidScheme: "https"` preserves native Web Crypto (`crypto.subtle`) and IndexedDB parity with HTTPS PWAs, while `vercel.json` ensures zero-install static deployment with `Cache-Control: no-cache` on `/sw.js` and `/manifest.webmanifest`.
- **Native WebView Guard & Hardware Back Precedence (`src/core/native-bridge.js`, `src/core/pwa.js`, `src/ui/shell.js`)**: Detects Capacitor via `window.Capacitor?.isNativePlatform?.()`, skips `sw.js` registration inside Android WebViews (`swStatus: 'native-bundled'`, `runtime: 'android-apk'`), and binds `window.Capacitor.Plugins.App.addListener('backButton', ...)` to `shell.handleHardwareBack()` so hardware Back shares the exact layered dismissal stack as keyboard `Escape` (`Lightbox → Backup Replace Alert → Book Details → Reader Popover/NavSheet → Bookmarks/Gallery Dialog → Library Series → Desktop Context Panel → non-home route navigation → App.exitApp()` on `#/library`).
- **Native Android TTS Bridge (`createNativeTtsAdapter` in `src/core/native-bridge.js`, `src/tts/tts-controller.js`, `src/reader/listen-mode.js`, `src/reader/reader-view.js`)**: Activated strictly when `window.speechSynthesis` is absent inside Capacitor Android WebView (keeping browser Web Speech API 100% untouched on Web PWA). Wraps `window.Capacitor.Plugins.TextToSpeech` with monotonic `utteranceSeq` invalidation on both `cancel()` and `pause()` (preventing late `onend` beat advances after Pause), `3,500`-char sentence/whitespace paragraph chunking (`chunkSpeechText`) firing `onend` only after the final chunk, distinct `voiceURI`-qualified voice labels (`formatDistinctNativeVoiceName`), retryable voice loading without negative caching on empty/failed initial calls, single-retry device-default language fallback reporting `language-unavailable` if both fail, and synchronous `ttsController?.stop()` inside `reader-view.js`'s `pagehide` cleanup.
- **Strictly Opt-In Update Check (`src/core/update-checker.js`)**: Triggered only when clicking `#btn-check-updates` in `#/settings` (`0` background requests on boot/reading), short-circuits offline with `0` `fetch()` calls, validates release & `.apk` URLs strictly against `https://github.com/Zen0306/ln-shelf/`, and degrades cleanly on `404`/`403`/timeout/network errors.
- **Automated GitHub Actions CI (`.github/workflows/build-android-apk.yml`)**: Runs on `workflow_dispatch`, pushes to `main`, and `v*` tags using Node 22 + Temurin JDK 21 with `~/.gradle/caches` & `~/.gradle/wrapper` caching and `permissions: contents: write`. Builds a sideloadable debug APK (`./gradlew assembleDebug`) out of the box—or automatically switches to signed `./gradlew assembleRelease` when optional `ANDROID_KEYSTORE_*` secrets are configured—uploads `ln-shelf-v<version>.apk` as a 30-day workflow artifact, and attaches it to GitHub Releases on `v*` tags.
