# LN Shelf — Development Log

## Post-v1.0 (`v1.0.1`): Native Android TTS Bridge, Multi-File Sequential EPUB Import & Vercel Config

- **Date**: 2026-12-29
- **Status**: Completed & Pushed to `main` (untagged pending on-device Android verification)

### Implemented Scope
- **`vercel.json`**: Added zero-install static deployment config (`"installCommand": ""`, `"buildCommand": ""`, `"outputDirectory": "."`) with `Cache-Control: no-cache` on `/sw.js` and `/manifest.webmanifest`.
- **`package.json`**, **`src/core/update-checker.js`**, **`sw.js`**: Pinned `@capacitor-community/text-to-speech@^8.0.0` in `devDependencies`, bumped app version to `1.0.1`, and bumped Service Worker to **`ln-shelf-shell-v16` (69 allowlisted local assets, 0 EPUBs cached)**.
- **Multi-File Sequential EPUB Import (`src/library/library-view.js`, `src/ui/shell.js`)**: Enabled `multiple` selection on `#epub-file-input` and multi-file drag-and-drop on `#epub-dropzone`, added `aria-busy="true"` + disabled lock on `#btn-import-epub` during active imports, implemented a strictly sequential RAM-safe loop (decompressing 1 EPUB at a time, never `Promise.all`) with live `"Importing X of Y: <filename>…"` progress and resilient per-file continuation producing a `role="status"` / `role="alert"` batch summary (imported count, duplicates skipped, failed filenames, canceled count).
- **Native Android TTS Bridge (`src/core/native-bridge.js`, `src/tts/tts-controller.js`, `src/reader/listen-mode.js`, `src/reader/reader-view.js`)**:
  1. **Pause race guard**: `pause()` increments `utteranceSeq` (and `tts-controller.js` clears `activeUtterance` & increments `speechSessionId` when backend lacks native `resume()`) so a finishing paragraph's `onend` never advances after Pause, while Resume cleanly re-speaks the paused beat.
  2. **Long-paragraph chunking (`chunkSpeechText`)**: Splits paragraphs >3,500 chars cleanly on sentence/whitespace boundaries, firing `onend` only after the final chunk completes and canceling remaining chunks on mid-paragraph `pause()`/`cancel()`.
  3. **Distinct voice names (`formatDistinctNativeVoiceName`)**: Includes `voiceURI` to distinguish Android voices sharing identical locale/country names.
  4. **Retryable voice loading**: Never negatively caches empty or rejected `getSupportedVoices()` calls; retries on Listen Mode mount and voice picker `focus`/`pointerdown`.
  5. **Unsupported language fallback**: Retries once with device default language (`lang` omitted) before surfacing `language-unavailable` cleanly.
  6. **`pagehide` speech cleanup**: `reader-view.js` `handlePageHideCleanup()` stops active TTS synchronously in addition to closing dialogs.

### Verification Results (2026-12-29)
- **Static audits**: `ALL_REPO_JS_SYNTAX_OK (files_checked=55)`, `ZERO_HTML_SINKS_ALL_SRC_OK`, `SW_V16_DB_V1_AUDIT_OK { ver: 'v16', count: 69, dbVer: 1, stores: 10 }`.
- **All 8 Node ESM unit suites (`68/68 PASS`)**: `test_capacitor_packaging_unit.mjs` (`14/14 PASS`) + all 7 Phases 2–8 suites (`54/54 PASS`).
- **Playwright suites**: `verify_multifile_import_browser.py` (`4/4 PASS` — `multiple` input, sequential 4-file mixed valid/duplicate/corrupt batch with busy lock & resilient summary, multi-file drag-and-drop, `URL_SPY leaked === 0`, `0` errors) + `verify_capacitor_bridge_browser.py` (`6/6 PASS` — Native Android TTS without `window.speechSynthesis`, `pagehide` stop & SW `v16` offline at `/` and `/ln-shelf/`) + `verify_phase8_final_qa.py` (`5/5 PASS`).

---

## Post-v1.0: Capacitor Android `.apk` Packaging, Native WebView Guard & GitHub Actions CI

- **Date**: 2026-12-29
- **Status**: Completed (Executed across 2 approval-gated stages)

### Implemented Scope

#### Stage 1 — Capacitor v8 Packaging, Native Bridge, Opt-In Update Check & SW `v14`
- **`package.json`**, **`capacitor.config.json`**, **`scripts/prepare-capacitor-www.mjs`**, **`.gitignore`**: Added minimal `devDependencies`-only packaging manifest pinning `@capacitor/core`, `@capacitor/cli`, `@capacitor/android`, and `@capacitor/app` to **`^8.0.0`** (Guardrail #1, zero web runtime dependencies), configured `appId: "io.github.zen0306.lnshelf"`, `webDir: "www"`, and `server.androidScheme: "https"`, added deterministic `prepare-capacitor-www.mjs` staging strictly the 69 clean static web assets while excluding `node_modules/`, `.git/`, `docs/`, `scripts/`, `sw.js`, `.epub`, and `.apk`, and gitignored `www/`, `android/`, and `*.apk` (Guardrail #2).
- **`src/core/native-bridge.js`**, **`src/core/pwa.js`**, **`src/app.js`**, **`src/ui/shell.js`**: Implemented zero-bundler Capacitor detection (`isNativeApp`, `getRuntimeKind`, `getRuntimeLabel`) skipping `sw.js` registration inside native WebViews (`swStatus: 'native-bundled'`), extracted shared `handleDismissTopOverlay()` for layered `Escape` and Android hardware Back precedence (`handleHardwareBack` → Lightbox → Backup Replace → Book Details → Reader overlays/NavSheet → Bookmarks/Gallery → Library Series → Context Panel → route back → `App.exitApp()` on `#/library`).
- **`src/core/update-checker.js`**, **`index.html`**, **`sw.js`**: Added strictly manual/opt-in `#/settings` **Check for Updates** (`#btn-check-updates`, `0` automatic fetches on load, offline short-circuit with `0` network calls, strict `https://github.com/Zen0306/ln-shelf/` URL validation), widened CSP strictly to `connect-src 'self' https://api.github.com`, and bumped `sw.js` to **`ln-shelf-shell-v14` (69 allowlisted local assets, 0 EPUBs cached)**.

#### Stage 2 — Automated GitHub Actions `.apk` CI Workflow & Documentation
- **`.github/workflows/build-android-apk.yml`**: Added automated CI workflow triggered on `workflow_dispatch`, `main` pushes, and `v*` tags with `permissions: contents: write` (Guardrail #1), `~/.gradle/caches` & `~/.gradle/wrapper` caching, out-of-the-box sideloadable `./gradlew assembleDebug` fallback (and automatic signed `./gradlew assembleRelease` when optional `ANDROID_KEYSTORE_*` secrets are configured — Guardrail #2), 30-day artifact upload (`ln-shelf-v<version>.apk`), and automatic `gh release` attachment on `v*` tags.

### Verification Results (2026-12-29)
- **Full-repo static & staging audits**: `ALL_REPO_JS_SYNTAX_OK (files_checked=55)`, `ZERO_HTML_SINKS_ALL_SRC_OK`, `SW_V14_DB_V1_CAP8_AUDIT_OK { ver: 'v14', count: 69, unique: 69, missing: [], epubs: 0, dbVer: 1, stores: 10, webDir: 'www', capPinnedV8: true }`, `[cap:prepare --dry-run] Verified 69 clean static assets for Capacitor www/ (0 forbidden files)`, `WORKFLOW_YAML_STRUCTURE_OK (lines=131, zero_tabs=true, guardrails=2/2)`.
- **All 8 Node ESM unit suites (`62/62 PASS`)**: `test_capacitor_packaging_unit.mjs` (`8/8 PASS`) + all 7 Phases 2–8 unit suites (`54/54 PASS`).
- **Capacitor & Web PWA Playwright suite (`scratch/verify_capacitor_bridge_browser.py` — `5/5 PASS`)**: Mocked native WebView SW skip (`swRegisterAttempts=0`, `swStatus=native-bundled`), hardware Back button precedence, manual Update Check (offline `0` fetches + mocked `v1.2.0` APK link, `0` CSP errors), 4-theme WCAG AA contrast (`min=5.57:1`), and Web PWA SW `v14` (`69` assets, `0` EPUBs) offline at `/` and `/ln-shelf/`.
- **Master Full-App 5-Route E2E QA (`scratch/verify_phase8_final_qa.py` — `5/5 PASS`)**: Continuous 5-route lifecycle + Backup/Restore Merge & Replace, 4-theme + AMOLED Black WCAG AA contrast (`min=5.57:1`), 5-viewport `0px` overflow + 10-store cascade delete, `URL_SPY={'created': 42, 'revoked': 42, 'leaked': 0}` (`0` CSP, `0` external requests, `0` console/page errors), and SW `v13 → v14` (`69` assets, `0` EPUBs) offline at `/` and `/ln-shelf/`.

---

## Phase 8: Memory-Safe JSON Backup, Restore & Final Release Hardening (Final Phase)

- **Date**: 2026-12-29
- **Status**: Completed (Executed across 3 approval-gated stages — All 8 Phases Complete)

### Implemented Scope

#### Stage 1 — Pure Backup Schema, Security Validation, Dry-Run Planner & Atomic IndexedDB Engine
- **`src/backup/backup-schema.js`**: Implemented versioned JSON User-State Backup (`format: 'ln-shelf-backup'`, `schemaVersion: 1`, `appDbVersion: 1`) on unchanged `ln-shelf-db` v1 (Decision #1: memory-safe JSON user-state backup that re-links automatically to imported volumes by `bookId`/`contentHash` without duplicating EPUB binaries or leaking locked artwork metadata):
  - **Security Validation (`parseAndValidateBackupJson`)**: Upfront `MAX_BACKUP_BYTES` (`15 MB`) check executed before `.trim()` / `JSON.parse`, prototype-pollution defense (`__proto__`, `constructor`, `prototype`) in both `JSON.parse` reviver and recursive object-tree depth walk (`MAX_JSON_NESTING_DEPTH = 12`), strict canonical ID/hierarchy/enum validation, and **Guardrail #1 (Export/import allowlist symmetry)** sharing `isValidAllowlistedSetting` (`SETTING_KEYS` + valid `book:<validBookId>:*`) across `buildBackupPayload` and `parseAndValidateBackupJson` so every exported backup round-trips with `0` warnings.
  - **Dry-Run Planner (`planBackupRestore`)**: Pure, non-mutating planner computing matched vs. unmatched volumes and exact per-store counts for **Merge** (newer-wins progress with reconciled `completedEpisodeIds` union, bookmark add/update/preserve, monotonic illustration unlocks preferring `'reading'` over `'manual-spoiler-override'`, and existing manual episode preservation) and **Replace** (**Refinement #2**: never deletes `STORES.BOOKS` and never inserts orphaned records for unmatched volumes; **Guardrail #2**: cleanly rebuilds reset manual episode overrides on every local volume—including local volumes omitted from the backup—via `segmentChapterIntoEpisodes` + `validateEpisodePartition` so no volume ever ends up with `0` episodes).
- **`src/backup/backup-store.js`**: Implemented `createBackupStore({ db, settings, quota, events })` providing `getUserDataSummary`, `exportBackupJson`, `inspectBackupText`, `inspectBackupFile`, `applyBackupRestore`, and `restoreBackupFile`. Runs all parsing, planning, episode rebuilding, and `validateStoreRecord` checks pre-commit, executes all restore writes inside ONE strictly synchronous `db.transaction([BOOKS, EPISODES, ILLUSTRATIONS, PROGRESS, BOOKMARKS, SETTINGS], 'readwrite')` (never opening `EPUB_FILES`, `COVERS`, `CHAPTERS`, or `PARAGRAPHS` in `'readwrite'` mode), updates `STORES.ILLUSTRATIONS` strictly in place (preserving raster Blob bytes byte-for-byte), rolls back atomically on any mid-transaction error, and post-commit reloads `settings.init()`, refreshes `quota.refresh()`, and emits `backup:restored`, `library:changed`, `bookmarks:changed`, and `illustrations:updated`.

#### Stage 2 — Settings Backup & Restore UI, Live Storage Summary, Shell Wiring & Final SW `v13`
- **`src/backup/backup-panel.js`** & **`src/styles/backup.css`**: Built the stateful zero-`innerHTML` `#card-backup-restore` and `#card-user-data-summary` Settings cards (preserving all Phase 2–5 Settings IDs while replacing stale Phase 5/6/roadmap placeholders): live User Data Summary (`booksCount`, `bookmarksCount`, `unlockedIllustrationsCount / totalIllustrationsCount`, `progressCount`, `manualOverrideChaptersCount`, `totalEpubBytes`), JSON Backup Export with deterministic temporary Object-URL revocation (`URL_SPY leaked === 0`), file picker → zero-write Dry-Run Preview surviving quota/viewport refreshes, crisp Merge/Replace conflict pills (zero `background-color`/`color` transition dip), unmatched-volume notice, accessible `#backup-replace-dialog` (`role="alertdialog"`, `aria-modal="true"`, Cancel focused by default, `Tab`/`Shift+Tab` focus trap, `Escape` focus restoration, unconditional `body` scroll-lock cleanup), **Guardrail #1** in-flight busy lock (`aria-busy="true"`), and **Guardrail #2** staged preview auto-clear on restore + live re-planning on `library:changed`/`epub:imported`.
- **`src/ui/icons.js`**, **`index.html`**, **`src/app.js`**, **`src/ui/shell.js`**, **`sw.js`**: Added local inline SVG icons (`download`, `shieldAlert`), linked `backup.css`, wired `backupStore` and `backupPanel` (with Desktop `#context-settings-stats`, `Alt+1..5` modal blocking, layered `Escape`, route unmount & `pagehide` teardown, and **Refinement #3** `'backup:restored'` immediate theme application + `readerState.closeBook()` + live Settings/context-panel sync), and bumped `sw.js` to **`ln-shelf-shell-v13` (67 allowlisted local assets, 0 EPUBs cached)**.

### Issues Caught & Fixed During Staged Testing
1. **Validation & percent edge cases (`src/backup/backup-schema.js`)**: Stage 1 review/tests caught operator precedence on `typeof p.mode !== 'string'`, `computeBookProgressPercent` parameter shape + explicit `resolveAnchorToEpisode(...)?.episode` null checks, and ordering `MAX_BACKUP_BYTES` ahead of `rawText.trim()` so oversized whitespace payloads reject immediately with `BACKUP_OVERSIZED`.
2. **Initial detached card render & literal `"null"` text nodes (`src/backup/backup-panel.js`)**: Stage 2 caught `isConnected` blocking first paint before `viewRoot.replaceChildren(viewNode)` and—via 5-viewport visual screenshot inspection—native `Element.replaceChildren(...)` rendering optional `null` alerts as literal `"null"` strings; fixed with `.filter(Boolean)` and locked in with a `strayNullText` assertion.

### Verification Results (Stage 3 Master Release-Readiness QA — 2026-12-29)

#### Full-Repo Static Security, Syntax, Schema & SW `v13` Audits (`4/4 PASS`)
- Full-repo `node --check` across all `src/**/*.js`, `scripts/serve.mjs`, and `sw.js`: **PASS (`ALL_REPO_JS_SYNTAX_OK (files_checked=52)`)**.
- Global HTML sink audit (`\.innerHTML`, `\.outerHTML`, `insertAdjacentHTML(`, `document.write(`) across **ALL `src/**`**: **PASS (`ZERO_HTML_SINKS_ALL_SRC_OK`)**.
- Strict CSP & Zero-CDN audit across `index.html`, `manifest.webmanifest`, `sw.js`, and `src/**`: **PASS** (`script-src 'self'`, `object-src 'none'`, `frame-src 'none'`, zero external CDN URLs — strictly 4 standard W3C SVG/XLink & EPUB DRM XML namespace URI constants).
- IndexedDB schema & SW `v13` integrity audit: **PASS (`SW_V13_DB_V1_AUDIT_OK { ver: 'v13', count: 67, unique: 67, missing: [], epubs: 0, dbVer: 1, stores: 10 }`)**.

#### All 7 Node ESM Unit Suites (`54/54 PASS`)
- `test_phase2_unit.mjs`: **6/6 PASS**.
- `test_phase4_stage1_unit.mjs`: **6/6 PASS**.
- `test_phase5_stage1_unit.mjs`: **12/12 PASS**.
- `test_phase6_stage1_unit.mjs`: **6/6 PASS**.
- `test_phase6_stage3_unit.mjs`: **7/7 PASS**.
- `test_phase7_stage1_unit.mjs`: **7/7 PASS**.
- `test_phase8_stage1_unit.mjs`: **10/10 PASS** (Guardrail #1 allowlist symmetry, malformed/depth-12, >15 MB, format/version, prototype pollution, canonical IDs/enums, Merge planning, Replace Refinement #2 + Guardrail #2, manual override validation, immutability).

#### All 10 Staged Phases 5–8 Chromium Regression Suites (`74/74 PASS`)
- `verify_phase5_stage2_browser.py`: **8/8 PASS**.
- `verify_phase5_stage3_browser.py`: **8/8 PASS** (SW `v13` / 67 assets, Phase 3 ZIP-bomb/DRM/sanitization checks intact).
- `verify_phase6_stage1_browser.py`: **6/6 PASS**.
- `verify_phase6_stage4_browser.py`: **8/8 PASS** (SW `v12 → v13` purge, 67 assets).
- `verify_phase7_stage1_browser.py`: **6/6 PASS**.
- `verify_phase7_stage2_browser.py`: **8/8 PASS** (SW `v12 → v13` purge, 67 assets).
- `verify_phase7_stage3_browser.py`: **7/7 PASS** (SW `v12 → v13` purge, 67 assets).
- `verify_phase7_stage4_browser.py`: **8/8 PASS** (SW `v12 → v13` purge, 67 assets).
- `verify_phase8_stage1_browser.py`: **6/6 PASS** (`pageErrors=0`, `consoleErrors=0`, `cspViolations=0`, `externalReqs=0`, `urlLeaked=0` — Guardrail #1 round-trip, zero-write dry-run, Merge & Replace Refinement #2 + Guardrail #2 + byte-exact illustration Blob equality, strict readwrite store spy, mid-transaction atomic rollback, and 10-store zero-orphan cascade delete).
- `verify_phase8_stage2_browser.py`: **9/9 PASS** (`minContrast=5.32:1` at `sepia #btn-backup-apply`, 5-viewport `0px` overflow & `>= 44px` touch targets + visually inspected screenshots, `URL_SPY leaked=0`, offline SW `v13` at `/` & `/ln-shelf/`).

#### Unified Master Full-App 5-Route End-to-End QA (`verify_phase8_final_qa.py`: `5/5 PASS`)
- **Check 1 (Continuous 5-Route Lifecycle + Backup/Restore)**: **PASS** — `#/library` (2 EPUB imports + metadata edit) → `#/reader` (Cold Open `0` premature unlocks, Scroll + AMOLED Black + Bionic Reading + Footnote Popover + progressive Ill #0 auto-unlock, Scroll ↔ VN Box ↔ Listen TTS mode parity, active-beat bookmark/note upsert with `0` TTS disruption, live Navigation Sheet Split → Merge → Reset → Split) → `#/bookmarks` (live search focus/caret intact + `"Jump to Scene"`) → `#/gallery` (strict Spoiler Shield `0 <img>` + Lightbox + Unlock All) → `#/settings` (Desktop `#context-settings-stats`, Export JSON Backup, mutate/wipe user state, Merge & Replace Restore enforcing Refinement #2/#3 & Guardrail #2).
- **Check 2 (Cross-App 4-Theme + AMOLED Black WCAG AA Contrast `>= 4.5:1`)**: **PASS** — overall minimum **`5.57:1`** (`sepia:#/settings:#btn-backup-export`); per-theme minimums: `midnight: 7.93:1`, `dusk: 7.08:1`, `sepia: 5.57:1`, `paper: 5.70:1`, `amoled: 8.95:1`.
- **Check 3 (Cross-App 5-Viewport Responsive, Reduced Motion & Cascade Delete)**: **PASS** — `0px` horizontal overflow across all 5 viewports (`390×844`, `844×390`, `768×1024`, `1024×768`, `1440×900`) on all 5 routes, `prefers-reduced-motion` verified, and 10-store cascade delete left `0` orphaned records across all 9 book-scoped stores.
- **Check 4 (`URL_SPY`, CSP & Network Hygiene)**: **PASS** — `URL_SPY {'created': 42, 'revoked': 42, 'leaked': 0}`, `0` CSP violations, `0` external requests, `0` console/page errors.
- **Check 5 (Offline PWA SW `v12 → v13` Purge at `/` & `/ln-shelf/`)**: **PASS** — verified `ln-shelf-shell-v12` purge, exact **67**-asset `ln-shelf-shell-v13` cache (`0` EPUBs), and 100% offline Library, Reader, Bookmarks, Gallery Lightbox, and JSON Backup Export + Dry-Run Import at both `/` and `/ln-shelf/`.

### Final Platform Notes
- **Cross-device EPUB re-linking**: JSON backups intentionally store lightweight user state (not multi-megabyte EPUB binaries) for mobile memory safety; re-importing the original EPUB on a new device reproduces the exact deterministic `bookId`/`contentHash` so backups re-link automatically.
- **Web Speech API background playback**: Mobile browsers may pause or throttle `speechSynthesis` when the screen locks or tab backgrounds; Listen Mode surfaces this platform behavior transparently via `#listen-bg-notice`.

---

## Phase 7: Bookmarks, Pinned Quotes, Scene Notes & Progressive Spoiler-Safe Illustration Gallery

- **Date**: 2026-12-29
- **Status**: Completed (Executed across 5 approval-gated stages)

### Implemented Scope

#### Stage 1 — Data Layer: Bookmark Repository, Progressive Illustration Store & Reader Anchor-Open
- **`src/bookmarks/bookmark-store.js`**: Implemented canonical `STORES.BOOKMARKS` CRUD (`createBookmark`, `updateBookmark`, `deleteBookmark`, `upsertForParagraph`, `getBookBookmarks`, `getAllBookmarks` joined read-only with `STORES.BOOKS` and `STORES.CHAPTERS`), Unicode-safe input normalization (`normalizeBookmarkInput`), Refinement #2 active-beat upsert ergonomics (upgrading an existing entry on the same `paragraphId` instead of creating duplicates), and pure search/filter/sort/stat helpers (`filterAndSortBookmarks`, `computeBookmarkStats`) on `ln-shelf-db` v1.
- **`src/illustrations/illustration-store.js`**: Implemented progressive spoiler-safe illustration repository (`getBookIllustrations`, `getAllIllustrations`, idempotent synchronous `unlockIllustration`, atomic cursor-validated `unlockAllForBook` preserving Blob bytes and existing `'reading'` unlock timestamps), strict spoiler redaction (`toSafeIllustrationItem` stripping `blob`, `alt`, `caption`, `href`, `mimeType`, `byteSize` whenever `!(unlockedAt > 0)`), pure summary/filter helpers, and `createGalleryUrlCache` enforcing both lock status and binary raster magic bytes (`detectSafeRasterMime`) with active-ID-safe `prune()` and full `revokeAll()`.
- **`src/reader/reader-state.js`**: Extended `openBook(bookId, { modeOverride, anchor })` with canonical `(chapterId, paragraphId)` resolution (`classifyOpenAnchor`), Cold Open skipping + `"Resumed here"` highlighting, Refinement #3 graceful fallback to chapter start or saved progress, and Guardrail #1 preservation of existing `completedEpisodeIds` & `completedAt` on anchor jumps.

#### Stage 2 — In-Reader Bookmark/Quote/Note UI, Progressive Auto-Unlock Hook, Live Navigation Sheet Tabs & SW `v10`
- **`src/reader/reader-view.js`**, **`src/reader/vn-mode.js`**, **`src/reader/listen-mode.js`**, **`src/styles/reader.css`**, **`src/ui/icons.js`**: Added quick Bookmark / Pin Quote / Scene Note triggers across Scroll, VN Box (strict tap/key click isolation), and Listen Mode (zero interruption to active speech synthesis), scoped selection prefill inside active reading prose only, accessible `#reader-bookmark-dialog` backed by `upsertForParagraph`, and automatic non-destructive progressive illustration unlocking across all 3 reading modes with Refinement #1 Scroll-mode gating (blocked during Cold Open, initial layout, and `suppressScrollTracking` resume scrolling).
- **`src/reader/navigation-sheet.js`**, **`src/app.js`**, **`src/ui/shell.js`**, **`sw.js`**: Replaced both Phase 7 placeholders in Navigation Sheet with live **Bookmarks** (live episode badge resolution, Jump with synchronous TTS stop, Edit/Delete) and **Illustrations** (strict Spoiler Shields with zero `<img>` / zero Blob decodes, dedicated `GalleryUrlCache` thumbnails, and per-book `"Unlock All (Spoilers)"` `alertdialog` with nested modal scroll-lock preservation), wired `bookmarkStore` / `illustrationStore` / `openReaderAtAnchor`, added 5 inline SVG icons (`bookmarkFilled`, `quote`, `note`, `lock`, `unlock`), and bumped `sw.js` to `v10`.

#### Stage 3 — Dedicated `#/bookmarks` Global Route & SW `v11`
- **`src/bookmarks/bookmarks-view.js`**, **`src/styles/bookmarks.css`**, **`index.html`**, **`src/ui/shell.js`**, **`sw.js`**: Built the dedicated `#/bookmarks` global route with a stable two-region DOM shell preserving search input focus/caret during live multi-token filtering, Volume filter (auto-resetting when a filtered volume is deleted), Kind filter pills (`All`, `Bookmarks`, `Pinned Quotes`, `Scene Notes`), 3-way Sort (`newest`, `oldest`, `book`), active filter summary & Clear Filters, honest empty vs. no-match states, accessible Edit modal (`#bookmarks-edit-dialog` with `role="alert"` validation) and Delete confirmation `alertdialog` (`#bookmarks-delete-dialog`, Cancel focused by default), one-tap `"Jump to Scene"` preserving exact `paragraphId` across episode Splits/Merges/Resets, Desktop `#context-bookmarks-stats`, Guardrail #1 monotonic `loadSeq` stale-refresh protection, Guardrail #2 modal `Alt+1..5` blocking & unconditional scroll-lock cleanup, and SW `v11` (**60** local assets).

#### Stage 4 — Dedicated `#/gallery` Global Route, Accessible Lightbox Viewer & SW `v12`
- **`src/illustrations/lightbox.js`**: Implemented reusable accessible Lightbox (`createIllustrationLightbox`) + module-level coordinator (`isAnyLightboxOpen`, `closeActiveLightbox`) with `role="dialog"`, `aria-modal="true"`, `Tab`/`Shift+Tab` focus trap, `ArrowLeft`/`ArrowRight` stepping strictly across unlocked artwork only, readonly chapter title lookup, `"Jump to Scene"`, nested scroll-lock preservation over Phone/Tablet modal Navigation Sheets, dedicated `GalleryUrlCache` revoked unconditionally on close/destroy/`pagehide`, Guardrail #1 orphan-proof teardown on route/history transitions, and Guardrail #2 graceful corrupted/missing artwork fallback (`#lightbox-fallback`).
- **`src/illustrations/gallery-view.js`**, **`src/styles/gallery.css`**, **`index.html`**, **`src/reader/navigation-sheet.js`**, **`src/ui/shell.js`**, **`sw.js`**: Built the dedicated `#/gallery` route (Volume & Status filters with Guardrail #3 instantaneous pill contrast, per-book unlock progress strip with `role="progressbar"`, strict Spoiler Shield cards with zero `<img>` / zero metadata / zero Blob URLs, managed `GalleryUrlCache` thumbnails, per-book `"Unlock All (Spoilers)"` `alertdialog`, and Desktop `#context-gallery-stats`), wired unlocked Navigation Sheet illustration thumbnails into the Lightbox with AMOLED/4-theme sync and VN focus isolation, prioritized Lightbox Escape & `Alt+1..5` blocking in `shell.js`, and bumped `sw.js` to `ln-shelf-shell-v12` (**63 allowlisted local assets**, `0` EPUBs cached).

### Issues Caught & Fixed During Staged Testing
1. **Scoped quote-selection container check (`src/reader/reader-view.js`)**: Stage 2 caught `getScopedReadingSelectionText()` checking a wrapper instead of `#reader-scroll-article` / `articleEl`; tightened so UI chrome selections never leak into quote prefills.
2. **Bookmark kind pill transition contrast dip & dialog centering (`src/styles/reader.css`)**: Stage 2 contrast checks caught a brief mid-transition dip (`1.19:1`) on `.reader-bm-kind-btn`; removing `background-color`/`color` transition lag raised contrast to `>= 5.57:1` instantaneously and centered the mobile dialog cleanly.
3. **`GalleryUrlCache.getImageUrl` contract mismatch (`src/illustrations/lightbox.js`, `src/illustrations/gallery-view.js`)**: Stage 4 caught calling `getImageUrl(item)` expecting `status === 'ok'` instead of Stage 1's `getImageUrl(item.id)` returning `status === 'ready'`; aligned both modules cleanly.
4. **Canonical CSS token alignment (`src/styles/gallery.css`)**: Stage 4 Guardrail #3's instantaneous active-pill contrast assertion caught `--accent-ink`/`--bg-elevated`/`--shadow-lg` instead of `--accent-contrast`/`--bg-surface-elevated`/`--shadow-md`; fixed in `gallery.css`, bringing instant active-pill contrast to `7.93:1`.

### Verification Results (Stage 5 Combined Final QA — 2026-12-29)

#### Static Integrity, Security, Schema & SW `v12` Audits (`ALL PASS`)
- `node --check` across all `src/**/*.js`, `scripts/serve.mjs`, and `sw.js`: **PASS (`ALL_REPO_JS_SYNTAX_OK (files_checked=49)`)**.
- Live-DOM HTML sink audit (`\.innerHTML`, `\.outerHTML`, `insertAdjacentHTML(`, `document.write(`) across `src/bookmarks/`, `src/illustrations/`, `src/reader/`, `src/tts/`: **PASS (`ZERO_INNERHTML_OK`)**.
- Zero-CDN audit across `index.html`, `manifest.webmanifest`, `sw.js`, and `src/`: **PASS (`ZERO_EXTERNAL_CDN_OK` — only W3C SVG/XLink & EPUB DRM XML namespace URI constants present)**.
- SW `v12` & DB schema audit: **PASS (`SW_V12_63_ASSETS_EXIST_ZERO_EPUB_DB_V1_OK { ver: 'v12', count: 63, epubs: 0, dbVer: 1, stores: 10 }`)**.

#### Node ESM Unit Suites (`44/44 PASS`)
- **Phase 2 Unit (`test_phase2_unit.mjs`)**: **6/6 PASS**.
- **Phase 4 Stage 1 Unit (`test_phase4_stage1_unit.mjs`)**: **6/6 PASS**.
- **Phase 5 Stage 1 Unit (`test_phase5_stage1_unit.mjs`)**: **12/12 PASS**.
- **Phase 6 Stage 1 Unit (`test_phase6_stage1_unit.mjs`)**: **6/6 PASS**.
- **Phase 6 Stage 3 Unit (`test_phase6_stage3_unit.mjs`)**: **7/7 PASS**.
- **Phase 7 Stage 1 Unit (`test_phase7_stage1_unit.mjs`)**: **7/7 PASS** — `normalizeBookmarkInput`, `filterAndSortBookmarks` & `computeBookmarkStats`, strict spoiler redaction (`toSafeIllustrationItem`), unlock stats/filters, `createGalleryUrlCache` lock & raster magic-byte enforcement + zero leaks, `classifyOpenAnchor` exact/chapter/saved fallbacks, and input immutability.

#### Browser Integration, E2E, Contrast, Responsive, Security & Offline Suites (Playwright Chromium — `56/56 PASS`)
- **Phase 5 Stage 2 Browser Regression (`verify_phase5_stage2_browser.py`)**: **8/8 PASS**.
- **Phase 6 Stage 1 Browser Regression (`verify_phase6_stage1_browser.py`)**: **6/6 PASS**.
- **Phase 6 Stage 4 Browser Regression (`verify_phase6_stage4_browser.py`)**: **8/8 PASS** (SW `v12` / `63` assets).
- **Phase 7 Stage 1 Browser (`verify_phase7_stage1_browser.py`)**: **6/6 PASS** — Bookmark CRUD & active-beat upsert (`0` duplicates), post-Split/Merge/Reset anchor stability + completion history preservation, Refinement #3 graceful anchor fallback, spoiler redaction & `unlockAllForBook`, `createGalleryUrlCache` locked refusal + `URL_SPY leaked=0` + strict readwrite store boundaries (`['bookmarks', 'books', 'illustrations', 'progress']`), and 10-store zero-orphan cascade delete.
- **Phase 7 Stage 2 Browser (`verify_phase7_stage2_browser.py`)**: **8/8 PASS** — In-reader bookmark/quote/note across Scroll/VN/Listen (`0` TTS disruption, VN click isolation), Refinement #1 auto-unlock gating (Cold Open `0`, resume `0`, genuine reading unlock), live Navigation Sheet Bookmarks & Illustrations tabs + Spoiler Shields (`0 <img>`) + Unlock All Cancel/Confirm + nested modal lock + `URL_SPY leaked=0`, 5-theme WCAG AA contrast (`min=5.57:1`), 5-viewport `0px` overflow & `>= 44px` targets, 10-store zero-orphan cascade delete, and offline SW `v12` at `/` & `/ln-shelf/`.
- **Phase 7 Stage 3 Browser (`verify_phase7_stage3_browser.py`)**: **7/7 PASS** — Empty state, live multi-token search preserving focus/caret, Volume/Kind/Sort & Clear Filters, Edit validation/upgrade, Delete `alertdialog` Cancel-default/Confirm & `Alt+1` blocking, `"Jump to Scene"` post-Split & post-Merge preserving `completedEpisodeIds`, Desktop `#context-bookmarks-stats` & volume-delete auto-reset, 4-theme WCAG AA contrast (`min=4.5:1`), 5-viewport `0px` overflow + `URL_SPY leaked=0`, and offline SW `v12` at `/` & `/ln-shelf/`.
- **Phase 7 Stage 4 Browser (`verify_phase7_stage4_browser.py`)**: **8/8 PASS** — Empty state & strict Spoiler-Shield audit (`0 <img>`, `0` metadata/chapter leaks, `0` Blob URLs), progressive unlock live reflection & Guardrail #3 instant active-pill contrast (`7.93:1`), unlocked-only Lightbox stepping + Guardrail #1 `history.back()` teardown + Unlock All Cancel/Confirm preserving `'reading'` timestamps, 2-item Lightbox stepping + `Tab` focus trap + Guardrail #2 corrupted-Blob `#lightbox-fallback` + `"Jump to Scene"`, Navigation Sheet → Lightbox (Phone nested scroll-lock, VN isolation, synchronous Listen TTS cancel), Desktop `#context-gallery-stats` & volume-delete sync, 4-theme + AMOLED Black contrast (`min=5.32:1` at `sepia:#btn-gallery-unlock-confirm`) + 5-viewport `0px` overflow + `URL_SPY leaked=0`, and offline SW `v12` at `/` & `/ln-shelf/`.
- **Phase 7 Combined Final Acceptance QA (`verify_phase7_final_qa.py`)**: **5/5 PASS** — Full continuous multi-volume E2E journey (`Import → Cold Open 0 unlocks → Scroll auto-unlock → Scroll/VN/Listen bookmarks + upsert + 0 TTS disruption → genuine Ep 0 completion + Split/Merge/Reset reconciliation → live Nav Sheet Bookmarks & Illustrations + Lightbox → #/bookmarks live search/edit/Jump → #/gallery Spoiler Shields + Unlock All Cancel/Confirm + Lightbox stepping/Jump → 10-store zero-orphan cascade delete`), cross-route 4-theme + AMOLED Black WCAG AA contrast (`overall min=5.57:1 at sepia:#btn-bm-filter-all`; per-theme `{'amoled': 8.95, 'midnight': 7.73, 'dusk': 6.67, 'sepia': 5.57, 'paper': 5.7}`), 5-viewport responsive (`0px` overflow, `>= 44px` touch targets, `prefers-reduced-motion`, clean scroll-lock), `URL_SPY zero leaks ({'created': 29, 'revoked': 29, 'leaked': 0})` & `0` CSP violations, and SW `v11 → v12` purge (`63` assets, `0` EPUBs) + 100% offline Phase 7 workflow at `/` & `/ln-shelf/` (`0` console errors, `0` page errors, `0` CSP violations, `0` external requests).

### Known Limitations & Deferred Scope (By Design)
- **Web Speech API background playback**: Mobile browsers may pause or throttle `speechSynthesis` when the screen locks or the tab moves to the background; Listen Mode surfaces this platform limitation clearly via `#listen-bg-notice`.
- **Deferred Phase 8**: JSON & archive library backup/restore (export/import of progress, bookmarks, notes, settings, and EPUBs with conflict resolution and integrity checks) plus final Phase 8 offline/security hardening remain intentionally scoped to Phase 8.

---

## Phase 6: Unified Reader Experience (Scroll, VN Box, Listen TTS, Auto-Resume & Navigation Sheet)

- **Date**: 2026-12-17
- **Status**: Completed (Executed across 5 approval-gated stages)

### Implemented Scope

#### Stage 1 — Reader Preferences, Router Deep-Links, Unified `ReaderState` & Safe Content Renderer
- **`src/db/settings-store.js`**: Added 10 persisted Phase 6 `reader.*` preferences (`reader.mode`, `reader.theme` with `'inherit' | 'midnight' | 'dusk' | 'sepia' | 'paper' | 'amoled'`, `reader.fontSize` `14–26`, `reader.lineHeight` `1.4–2.2` with float-safe 1-decimal validation, `reader.fontFamily` `serif|sans|mono`, `reader.width` `narrow|standard|wide`, `reader.bionicReading`, `reader.ttsRate`, `reader.ttsVoiceUri`, `reader.autoAdvanceEpisode`) with startup corrupt-value self-repair.
- **`src/core/router.js`**: Extended hash router for `#/reader/<bookId>` deep-links, plain `#/reader` resolution, `param` change events, and `try/catch` safety around `decodeURIComponent` for malformed percent-encoded URL hashes.
- **`src/reader/reader-state.js`**: Implemented canonical `createReaderState({ db, episodeStore, settings, events })` backed by `STORES.PROGRESS` (`ln-shelf-db` v1) — exact-beat auto-resume, Cold Open skip on mid-episode resume (`shouldShowColdOpen`), debounced + dirty-only `visibilitychange`/`pagehide` synchronous IndexedDB flushes, `book.lastOpenedAt` updates preserving `book.updatedAt`, seamless `setMode()` preserving exact `paragraphId`, and `reanchorAfterEpisodeEdit()` with Refinement #1 `reconcileCompletedEpisodeIds` paragraph-coverage reconciliation.
- **`src/reader/content-renderer.js`**: Implemented zero-`innerHTML` detached `DOMParser` allowlist renderer (`renderParagraphContent`, `renderFootnoteContent`), non-destructive Bionic Reading (`computeBionicPrefixLength`, skipping `<rt>` furigana, contractions' apostrophes, and CJK text), clickable footnote/internal link upgrades, and magic-byte-verified read-only `createIllustrationUrlCache` (`unlockedAt` untouched).

#### Stage 2 — Reader View Shell, Cold Open / Episode Complete, Continuous Scroll, Personalization (+ AMOLED Black), Footnotes & SW `v7`
- **`src/reader/reader-view.js`**, **`src/styles/reader.css`**, **`src/styles/tokens.css`**, **`src/ui/icons.js`**, **`index.html`**: Built the `#/reader` view shell with Quick-Pick / Empty / invalid-link recovery, spoiler-safe Cold Open cards (zero decoded artwork), Continuous Scroll mode with debounced active-beat scroll tracking, inline illustration rendering, Episode Complete screens (including final-episode `percent = 100` & `completedAt > 0`), Reading Personalization drawer (including Reader-scoped true AMOLED Black `#000000`, local system fonts, typography reflow scroll-anchor suppression, and live Bionic Reading), and zero-`innerHTML` Footnote Popovers with layered `Escape` focus restoration.
- **`src/library/book-detail-modal.js`**, **`src/ui/shell.js`**, **`src/app.js`**: Instantiated `readerState`, enabled Book Details' `#btn-detail-read` (`"Read Volume"` / `"Continue Reading"`), synced live `'reader:progress'` events to Library cards and Desktop Reader Context, and bumped `sw.js` to `v7`.

#### Stage 3 — Mode A (VN Box), Mode C (Controlled Web Speech API Listen/TTS) & SW `v8`
- **`src/tts/tts-controller.js`**: Implemented controlled sequential single-paragraph `SpeechSynthesisUtterance` queue strictly reading raw `paragraph.text` (never Bionic markup), explicit state machine (`idle`, `speaking`, `paused`, `stopped`, `unsupported`, `error`), monotonic `speechSessionId` stale-callback rejection, `1.0×`–`1.75×` playback rates, async `voiceschanged` discovery with empty-list fallback, `15m`/`30m` sleep timer, Refinement #2 clean non-speaking handling of 0-word illustration-only episodes, and synchronous `speechSynthesis.cancel()` teardown.
- **`src/reader/vn-mode.js`**: Built Mode A Visual Novel Box with bottom-anchored single-beat dialogue card, lower-area tap-to-advance with strict interactive-control/selection/overlay isolation, horizontal touch swipe, `Space` (`event.preventDefault()` scroll lock) / `ArrowRight` / `ArrowLeft` keyboard controls, inline illustration stage, and Bionic/Footnote support.
- **`src/reader/listen-mode.js`**, **`src/reader/reader-view.js`**, **`src/styles/reader.css`**, **`src/ui/icons.js`**, **`sw.js`**: Built Mode C Listen view (spotlight, transport deck, speed pills, voice selector, sleep timer countdown, highlighted clickable transcript, Refinement #2 `#listen-illustration-notice`, and honest mobile background-speech limitation notice `#listen-bg-notice`), activated `#btn-mode-vn` and `#btn-mode-listen` with exact `paragraphId` mode-switch parity and shared `illustrationCache`, wired final-beat Episode Complete handoff, and bumped `sw.js` to `v8`.

#### Stage 4 — Responsive Navigation Sheet, Live Manual Episode Controls & SW `v9`
- **`src/reader/navigation-sheet.js`**: Implemented 3-tier responsive Navigation Sheet — Phone Portrait bottom sheet (`role="dialog"`, `aria-modal="true"`, focus trap + `body` scroll lock), Phone Landscape / Tablet centered modal drawer, and Desktop persistent sticky `340px` docked side panel (`role="complementary"`, unobstructed prose, mutually exclusive with Shell's `#context-panel`), with unconditional modal scroll-lock/backdrop/listener cleanup on close, `destroy()`, `pagehide`, and live `modal ↔ docked` resize re-parenting.
- **Accessible Tabs & Live Episode Controls**: Added 3-tab `role="tablist"` (`ArrowLeft`/`ArrowRight`/`Home`/`End` roving tabindex) covering **Chapters & Episodes** (expandable Chapter Accordion with WPM durations, illustration count badges, completion checkmarks, `"Jump to Current Spot"`, and live **Split at Current Beat**, same-chapter **Merge with Next Episode**, and **Reset Chapter Episodes** wired to `episodeStore` + `readerState.reanchorAfterEpisodeEdit()` with Cold Open / Episode Complete safety), plus strictly honest Phase 7 placeholders for **Bookmarks** and **Illustrations** (`0` writes to `STORES.BOOKMARKS` / `STORES.ILLUSTRATIONS.unlockedAt`).
- **`src/reader/reader-view.js`**, **`src/styles/reader.css`**, **`src/ui/shell.js`**, **`src/ui/icons.js`**, **`sw.js`**: Enabled `#btn-reader-nav-pill`, coordinated layered `Escape` (`Footnote → Appearance → Navigation Sheet → Shell Context`), extended `renderedEpisodeKey` for unchanged-ID Merge/Reset rebuilds, added 4 inline SVG icons (`chevronDown`, `scissors`, `merge`, `locate`), and bumped `sw.js` to `ln-shelf-shell-v9` (**56 allowlisted local assets**, `0` EPUBs cached).

### Issues Caught & Fixed During Staged Testing
1. **Bionic contraction apostrophe handling (`src/reader/content-renderer.js`)**: Stage 1 unit tests caught `computeBionicPrefixLength("Don't")` bolding the apostrophe; updated to count strictly Latin letters and never bold straight/curly apostrophes.
2. **Dusk contrast, Phone Landscape touch height & Appearance refresh polish (`src/styles/reader.css`, `src/reader/reader-view.js`)**: Stage 2 contrast/responsive checks caught Dusk active-pill contrast, `< 44px` Phone Landscape mode buttons, and literal `"null"` text nodes on Appearance refresh; resolved all to `>= 5.57:1` contrast and `>= 44px` targets.
3. **Accordion collapse & canonical `ep.isManual` flag (`src/reader/navigation-sheet.js`)**: Stage 4 tests caught `ensureBookState` re-expanding the only collapsed chapter and `isManualSplit` vs canonical `ep.isManual`; fixed both cleanly.
4. **Outer-window scroll drift from Desktop docked panel (`src/reader/navigation-sheet.js`, `src/reader/reader-view.js`)**: Stage 4 Guardrail #3 caught `target.scrollIntoView()` scrolling the outer `window` on Desktop and overwriting the active Scroll beat; replaced with container-only `panelBodyEl.scrollTop` adjustment plus brief scroll suppression on dock toggle.
5. **Visual layout polish from 5-viewport screenshots (`src/styles/reader.css`, `src/reader/navigation-sheet.js`)**: Tightened mobile portrait VN card spacing, switched Navigation Sheet tabs to stacked icon-over-label (`1.35fr 0.95fr 1fr`, eliminating label ellipsis across all 5 viewports), and ordered Table of Contents above Adjust Virtual Episodes.

### Verification Results (Stage 5 Combined Final QA — 2026-12-17)

#### Static Integrity, Security, Schema & SW `v9` Audits (`ALL PASS`)
- `node --check` across all `src/**/*.js`, `scripts/serve.mjs`, and `sw.js`: **PASS (`ALL_REPO_JS_SYNTAX_OK`)**.
- Live-DOM HTML sink audit (`\.innerHTML`, `\.outerHTML`, `\.insertAdjacentHTML`, `document.write`) in `src/reader/` & `src/tts/`: **PASS (`ZERO_INNERHTML_OK`)**.
- Zero-CDN audit across `index.html`, `manifest.webmanifest`, `sw.js`, and `src/`: **PASS (`ZERO_EXTERNAL_CDN_OK`)**.
- SW `v9` & DB schema audit: **PASS (`SW_V9_56_ASSETS_EXIST_ZERO_EPUB_DB_V1_OK { ver: 'v9', count: 56, epubs: 0, dbVer: 1 }`)**.

#### Node ESM Unit Suites (`37/37 PASS`)
- **Phase 2 Unit (`test_phase2_unit.mjs`)**: **6/6 PASS**.
- **Phase 4 Stage 1 Unit (`test_phase4_stage1_unit.mjs`)**: **6/6 PASS**.
- **Phase 5 Stage 1 Unit (`test_phase5_stage1_unit.mjs`)**: **12/12 PASS**.
- **Phase 6 Stage 1 Unit (`test_phase6_stage1_unit.mjs`)**: **6/6 PASS** — 10 `reader.*` settings + float-safe `lineHeight`, router deep-links + malformed hash safety, `computeBookProgressPercent`, `shouldShowColdOpen`, Refinement #1 `reconcileCompletedEpisodeIds`, and lossless Bionic prefix computation.
- **Phase 6 Stage 3 Unit (`test_phase6_stage3_unit.mjs`)**: **7/7 PASS** — Single-paragraph raw-text TTS chaining, state machine + synchronous teardown, monotonic `speechSessionId` stale-callback rejection, recoverable synthesis error vs benign cancel, `1.0×`–`1.75×` rate + `voiceschanged`, `15m`/`30m` sleep timer, and Refinement #2 illustration-only idle handling.

#### Browser Integration, E2E, Contrast, Responsive, Security & Offline Suites (Playwright Chromium — `48/48 PASS`)
- **Phase 5 Stage 2 Browser Regression (`verify_phase5_stage2_browser.py`)**: **8/8 PASS**.
- **Phase 5 Final QA Regression (`verify_phase5_final_qa.py`)**: **5/5 PASS** (aligned to SW `v8 → v9` / `56` assets).
- **Phase 6 Stage 1 Browser (`verify_phase6_stage1_browser.py`)**: **6/6 PASS** — Persisted `reader.*` settings + corrupt repair, router deep-links, `ReaderState` open/auto-resume/dirty-only flush/preserved `book.updatedAt`, `reanchorAfterEpisodeEdit` + Refinement #1 reconciliation, zero-`innerHTML` Bionic + hostile-HTML defense, and `IllustrationUrlCache` magic-byte guard + `URL_SPY leaked=0`.
- **Phase 6 Stage 2 Browser (`verify_phase6_stage2_browser.py`)**: **8/8 PASS** — Quick-Pick/invalid-link recovery & spoiler-safe Cold Open, Continuous Scroll + Footnote Popover `Escape`, AMOLED `#000000` + Bionic (`956` leads, `0` in `<rt>`), exact-beat auto-resume & live Library sync, Episode Complete + final-volume `percent=100`/`Completed` + `URL_SPY leaked=0`, 5-theme WCAG AA contrast (`min=5.57:1`, AMOLED `8.95:1`), 5-viewport `0px` overflow + `>= 44px` targets, and offline SW `v9` at `/` & `/ln-shelf/`.
- **Phase 6 Stage 3 Browser (`verify_phase6_stage3_browser.py`)**: **8/8 PASS** — VN Box tap/swipe/`Space` scroll-lock/Arrows/click isolation, Scroll ↔ VN ↔ Listen exact `paragraphId` parity, Listen raw-text single-utterance chaining + Pause/Resume + Episode Complete handoff + `1.5×`/voice persistence, `15m` sleep timer + sync exit cancel + Refinement #2 illustration-only Listen (`0` spoken) + unsupported banner, `URL_SPY leaked=0`, 5-theme WCAG AA contrast (`min=5.57:1`, AMOLED `8.93:1`), 5-viewport `0px` overflow, and offline SW `v9` at `/` & `/ln-shelf/`.
- **Phase 6 Stage 4 Browser (`verify_phase6_stage4_browser.py`)**: **8/8 PASS** — Enabled `#btn-reader-nav-pill` + Chapter Accordion + completion checkmarks, accessible 3-tab keyboard navigation + honest Phase 7 placeholders (`0` Blob decodes) + `Appearance → NavSheet` Escape hierarchy, `"Jump to Current Spot"` + Desktop dock mutual exclusion + live `1440px ↔ 1024px` scroll-lock release, live Split/Merge/Reset Chapter + Refinement #1 reconciliation + cross-chapter guard + sibling preservation + `0` protected-store mutations, VN/Listen cross-mode parity + Episode Complete split recovery + sync TTS cancel + `URL_SPY leaked=0`, 5-theme WCAG AA contrast (`min=5.57:1`, AMOLED `8.93:1`), 5-viewport `0px` overflow + unmount scroll-lock release, and offline SW `v9` at `/` & `/ln-shelf/`.
- **Phase 6 Combined Final Acceptance QA (`verify_phase6_final_qa.py`)**: **5/5 PASS** — Full continuous E2E journey (`Import → Book Details Read Volume → Cold Open → Scroll + AMOLED Black + Bionic + Footnote → Reload Auto-Resume "Resumed here" → Scroll ↔ VN ↔ Listen TTS → Navigation Sheet Split/Merge/Reset → Save & Take a Break → Live Library & Continue Reading Sync → 10-Store Zero-Orphan Cascade Delete`), 5-theme WCAG AA contrast (`min=5.57:1`; `midnight: 7.93`, `dusk: 7.04`, `sepia: 5.57`, `paper: 5.70`, `amoled: 8.95`), 5-viewport responsive (`0px` overflow, `>= 44px` targets, `body.style.overflow = ''`), SW `v8 → v9` purge (`56` cached assets, `0` EPUBs) + 100% offline Reader workflow at `/` & `/ln-shelf/`, and `0` console errors / `0` page errors / `0` CSP violations / `0` external requests.

### Known Limitations & Deferred Scope (By Design)
- **Web Speech API background playback**: Mobile browsers may pause or throttle `speechSynthesis` when the screen locks or the tab moves to the background; Listen Mode surfaces this platform limitation clearly via `#listen-bg-notice`.
- **Deferred Phases 7–8**: Bookmarks, pinned quotes, and scene notes CRUD (`STORES.BOOKMARKS`), progressive spoiler-locked illustration unlocking (`STORES.ILLUSTRATIONS.unlockedAt`) & `#/gallery` lightbox, and JSON/archive library backup & restore remain intentionally scoped to Phases 7–8.

---

## Phase 5: Virtual Episode Engine

- **Date**: 2026-12-16
- **Status**: Completed (Executed across 4 approval-gated stages)

### Implemented Scope

#### Stage 1 — Settings Preferences & Pure Virtual Episode Core Engine
- **`src/db/settings-store.js`**: Added persisted `reader.wpm` (`100–600`, default `220`) and `episodes.targetWords` (`300–1500`, default `700`) with `EPISODE_LENGTH_PRESETS` (`{ short: 500, standard: 700, long: 900 }`), strict integer-range validation, and corrupt-value self-repair on startup while preserving memory-fallback warnings.
- **`src/episodes/errors.js`**: Structured `EPISODE_ERROR_CODES` (12 codes) and `EpisodeError` taxonomy.
- **`src/episodes/duration.js`**: Pure Latin + CJK/Kana/Hangul effective word counting (`countEffectiveWords`, treating `hr` and `illustration` as `0` reading words), configurable WPM duration calculations (`estimateDurationSeconds`, `formatDurationLabel`, `estimateEpisodeDuration`, `estimateRemainingEpisodeDuration` from any `paragraphId`, and `estimateBookReadingStats`).
- **`src/episodes/cold-open.js`**: Pure spoiler-safe deterministic extractors — `extractPreviouslyExcerpt` (walks backward skipping `hr`, `illustration`, `footnote`, and dividers; pulls prior context for `< 45`-char closing beats; handles cross-chapter transitions) and `extractUpNextHook` (strictly opening blocks only; reports `hasIllustrations` / `illustrationCount` without ever accessing `STORES.ILLUSTRATIONS` Blobs, alt text, or captions), composed via `buildEpisodeColdOpen`.
- **`src/episodes/segmenter.js`**: Pure O(N) non-destructive segmentation engine (`normalizeTargetWords`, `isSceneBreakParagraph` protecting light-novel `"..."`/`……`/`?!` dialogue beats, `isDialogueParagraph`, `buildEpisodesFromBoundaries`, `segmentChapterIntoEpisodes`, `segmentBookIntoEpisodes`, `validateEpisodePartition`, `findEpisodeForParagraph`, and `resolveAnchorToEpisode`). Enforces official chapter boundaries, honors natural scene breaks (`<hr>`, ornamental dividers, sub-headings), protects short dialogue exchanges and footnotes, balances trailing orphan tails, handles short / illustration-only / 1,600-word oversized / 30,000-word massive / CJK chapters, and validates every generated record against `validateStoreRecord(STORES.EPISODES, ...)` on `ln-shelf-db` v1.

#### Stage 2 — Atomic IndexedDB Episode Repository, Manual Split/Merge/Reset & Lazy Generation
- **`src/episodes/episode-store.js`**: Implemented `createEpisodeStore({ db, settings, events })` (`EPISODE_ALGORITHM_VERSION = 1`):
  - Indexed read/lookup APIs: `getBookEpisodes` (`by_book_order`), `getChapterEpisodes` (`by_chapterId`), `getEpisode`, and `resolveAnchor`.
  - Resilient per-book serialization lock (`withBookLock`) preventing concurrent races while recovering cleanly after any rejected operation (verified via concurrent failing + valid `Promise.allSettled` tests).
  - Idempotent lazy generation (`ensureBookEpisodes`) for legacy pre-Phase-5 books without episodes.
  - Manual boundary adjustment APIs: `splitEpisode`, `mergeAdjacentEpisodes` (strictly same-chapter & adjacent), `resetChapterEpisodes` (preserving sibling chapters' manual edits and refreshing adjacent cross-chapter Cold Opens), and `regenerateBookEpisodes`.
  - Strictly synchronous `db.transaction([STORES.EPISODES, STORES.BOOKS], 'readwrite', ...)` chaining `booksStore.get` → `ctx.deleteByIndexCursor('by_bookId')` → `episodesStore.put` → `booksStore.put`, guaranteeing zero `DB_TRANSACTION_ASYNC_MISUSE`, zero `by_book_order` `ConstraintError`, atomic mid-write rollback, untouched `liveBook.updatedAt`, and zero `'readwrite'` access to `epubFiles`, `covers`, `chapters`, `paragraphs`, `illustrations`, `progress`, `bookmarks`, or `settings`.

#### Stage 3 — Importer Integration, App Wiring, Settings UI, Book Details Episodes Count & SW `v6`
- **`src/epub/importer.js`**: Added optional backwards-compatible `settings = null` dependency, cancellable pre-commit `segmenting-episodes` stage, additive `books` metadata (`episodeCount`, `episodesGeneratedAt`, `episodeSettingsSnapshot`, `hasManualEpisodeEdits: false`), pre-transaction `STORES.EPISODES` schema validation, single atomic 7-store commit including `STORES.EPISODES`, and `summary.episodeCount`.
- **`src/app.js`**: Instantiated `episodeStore`, passed `settings` to `createEpubImporter`, and wired `episodeStore` into `createAppShell`.
- **`src/library/book-detail-modal.js`**: Added read-only `#detail-spec-episodes` row with `openSeq`-guarded, subview-safe lazy `hydrateLegacyEpisodes` fallback for legacy pre-Phase-5 books (patching `#detail-spec-episodes` in place only when `mode === 'details'` and connected, so switching immediately into Edit Metadata / Cover / Delete never disrupts form state or focus); kept `#btn-detail-read` strictly disabled as an honest Phase 6 placeholder.
- **`src/ui/shell.js`** & **`src/styles/components.css`**: Added `#/settings` **Reading Pace & Virtual Episodes** card (`#card-reading-pace`) with synced WPM slider/number (`100–600`), Target Episode Length presets (`Short 500`, `Standard 700`, `Long 900`) + custom numeric input (`300–1500`), inline `role="alert"` validation, live duration preview, Reset Defaults, persistent vs. memory-fallback warnings, and explicit non-overwriting scope copy (`#settings-episode-scope-note`); surfaced episode count in import success feedback.
- **`sw.js`**: Bumped `CACHE_VERSION` `'v5'` → `'v6'` (`ln-shelf-shell-v6`) with **48 allowlisted local assets** (adding all 5 `src/episodes/*.js` modules, 0 EPUBs cached).

### Verification Results (Stage 4 Combined Final QA — 2026-12-16)

#### Static Integrity, SW `v6` & Zero-CDN Audits (`ALL PASS`)
- `node --check` across all `src/**/*.js`, `scripts/serve.mjs`, and `sw.js`: **PASS (`ALL_SYNTAX_OK`)**.
- SW `v6` allowlist audit: **PASS (`SW_V6_ASSETS=48 MISSING=0 EPUBS=0`)**.
- Zero-CDN audit across `index.html`, `manifest.webmanifest`, `sw.js`, and `src/`: **PASS (`ZERO_EXTERNAL_CDN_URLS`)**.

#### Node ESM Unit Suites (`34/34 PASS`)
- **Phase 5 Stage 1 Unit (`test_phase5_stage1_unit.mjs`)**: **12/12 PASS** — Settings validation/presets, `EpisodeError`, Latin/CJK/mixed duration & remaining duration, scene-break vs light-novel ellipsis/dialogue predicates, natural scene breaks (`<hr>`, `◇ ◇ ◇`, sub-headings), dialogue & footnote protection, anti-orphan tail balancing, edge cases (short, illustration-only, single 1,600-word paragraph, 30,000-word massive chapter, CJK chapter), strict chapter boundaries & cross-chapter Cold Open, deep-frozen immutability, `STORES.EPISODES` + additive `STORES.BOOKS` v1 validation, partition gap detection & anchor stability, and UTF-16 surrogate-pair safety.
- **Phase 2 Unit Regression (`test_phase2_unit.mjs`)**: **6/6 PASS**.
- **Phase 4 Stage 1 Unit Regression (`test_phase4_stage1_unit.mjs`)**: **6/6 PASS**.
- **Phase 4 Stage 2 Unit Regression (`test_phase4_stage2_unit.mjs`)**: **6/6 PASS**.
- **Phase 4 Stage 3 Unit Regression (`test_phase4_stage3_unit.mjs`)**: **4/4 PASS**.

#### Browser Integration, E2E, Contrast, Responsive, Security & Offline Suites (Playwright Chromium — `38/38 PASS`)
- **Phase 5 Stage 2 Browser Suite (`verify_phase5_stage2_browser.py`)**: **8/8 PASS** — Lazy `ensureBookEpisodes` + 3-way concurrency dedup + idempotency + `updatedAt` preserved, indexed lookups & error taxonomy, `splitEpisode` contiguous `globalIndex` shift & cross-chapter Cold Open refresh, `mergeAdjacentEpisodes` guardrails + `withBookLock` recovery after concurrent rejected operations, `resetChapterEpisodes` (preserving sibling manual edits) & `regenerateBookEpisodes` (`500w`), anchor stability (`split → merge → regenerate`) with 0 mutations across all 6 protected stores & readwrite-store spy proving strictly `[books, episodes]`, simulated mid-write `QuotaExceededError` atomic rollback + 10-store zero-orphan cascade delete, and 0 console/page/external errors.
- **Phase 5 Stage 3 Browser Suite (`verify_phase5_stage3_browser.py`)**: **8/8 PASS** — Automatic EPUB 3 (`5` eps) & EPUB 2 (`1` ep) import generation + unmodified bytes + duplicate & cancel rollback, `#/settings` Reading Pace & Target Episode Length UI/validation/persistence/non-overwriting scope (`500w` on new volume while existing stayed `700w`) + Reset Defaults, memory-fallback `role="alert"` warning when IndexedDB unavailable, Book Details read-only `Episodes` + legacy lazy hydration + Guardrail #1 subview safety (`#edit-title` undisturbed while background generation finished) + disabled Phase 6 CTA, Phase 3 security/malicious/ZIP-bomb/DRM/malformed rejections under Phase 5 contract (`0` active tags, `0` orphans), 4-theme WCAG AA contrast (`40/40 >= 4.5:1`, lowest `dusk/preset_active_meta = 5.03:1`), 5-viewport responsive & `>= 44px` touch targets + screenshot inspection (`390×844`, `844×390`, `768×1024`, `1024×768`, `1440×900`), and offline PWA `v6` (`48` assets, `0` EPUBs cached, offline Settings & offline EPUB import at `/` and `/ln-shelf/`).
- **Phase 5 Combined Final Acceptance QA (`verify_phase5_final_qa.py`)**: **5/5 PASS** — Phase 1–2 5-route/history/`Alt+1..5`/skip-link/4-theme/10-store regression, continuous E2E journey (`Settings 260 WPM & 500w → Multi-Import → Scope Isolation 900w → Legacy Lazy Hydration → Split/Merge/Reset/Regenerate Anchor Stability → UI 10-Store Cascade Delete` with `0` protected-store mutations & `0` orphans), 4-theme WCAG AA contrast (`min = 5.03:1`) & 5-viewport responsive checks, SW `v5 → v6` purge (`48` assets, `0` EPUBs) + 100% offline Settings/Import/Book Details Episodes at `/` and `/ln-shelf/`, and `0` console/page/CSP/external errors.
- **Phase 4 Stage 1 Browser Regression (`verify_phase4_stage1_browser.py`)**: **6/6 PASS**.
- **Phase 4 Stage 3 Browser Regression (`verify_phase4_stage3_browser.py`)**: **11/11 PASS** (verified against SW `v6` / 48 assets).

### Known Limitations & Deferred Scope (By Design)
- Interactive Reader UI (Continuous Scroll, VN Box, Listen/TTS modes), unified `ReaderState` progress writes, Navigation Sheet, manual episode split/merge/reset UI inside the Reader, enabling Book Details' `#btn-detail-read` button, bookmarks/notes UI, progressive spoiler-safe illustration unlocking, and library backup/restore remain intentionally scoped to Phases 6–8.

---

## Phase 4: Library and Bookshelf UI

- **Date**: 2026-12-16
- **Status**: Completed (Executed across 4 approval-gated stages)

### Implemented Scope

#### Stage 1 — Library Data Layer, Query Engine, Cover Cache & Preferences
- **`src/db/settings-store.js`**: Added persisted `library.viewMode` (`'grid' | 'list'`, default `'grid'`) and `library.sortBy` (all 7 sort keys, default `'recent-added'`) with generalized startup validation and corrupt-value auto-repair while preserving explicit in-memory fallback warnings.
- **`src/library/query.js`**: Pure, DOM-free query utilities implementing reading-status precedence (`deriveReadingState` deriving `automaticStatus` strictly from read-only `progress` records with display-only `manualStatus` override), numeric volume extraction (`parseVolumeNumber`), all 7 sort comparators (`compareBooks`), multi-token search + combinable filters (`filterAndSortBooks`), live real-data category counts (`computeCategoryCounts`), facet extraction (`extractFacetOptions`), strict matching-metadata series grouping (`groupBooksBySeries` — never auto-merging similar titles), and incremental slicing (`paginateItems`, `DEFAULT_PAGE_SIZE = 24`).
- **`src/library/cover-cache.js`**: Revision-keyed Cover Object-URL cache with 16-byte header magic-byte verification (`detectSafeRasterMime`), concurrent load deduplication, synchronous `peek()` fast path, `markCorrupted()`, `invalidate()`, `prune()`, and `revokeAll()`.
- **`src/library/library-store.js`**: Synchronous, atomic IndexedDB library repository (`loadLibrary` with `loadSeq` stale-response guard, `getBookDetail`, `updateBookMetadata`, binary-validated `validateCoverFile` / `replaceBookCover` / `restoreBookCover` preserving original EPUB covers across repeated custom replacements, and `deleteBook` delegating to 10-store `db.deleteBookCascade`). Preserves `ln-shelf-db` v1 schema, never writes to `STORES.PROGRESS`, and never mutates `STORES.EPUB_FILES`.

#### Stage 2 — Core Library & Bookshelf UI, Series View, Fallback Covers & SW `v4`
- **`src/library/fallback-cover.js`**: Deterministic, theme-harmonized `2:3` typographic fallback cover generator built via pure `document.createElement` (Unicode/CJK/surrogate-pair safe monograms, zero `innerHTML`).
- **`src/library/library-view.js`**: Full responsive Library UI with live total/filtered header count, `Import EPUB` button + drag-and-drop dropzone reusing Phase 3's import pipeline, persisted Grid/List segmented toggle, 6 real-data category pills (`All Books`, `Recently Added`, `Recently Read`, `Currently Reading`, `Completed`, `Series`) with keyboard arrow support, real-time Search (non-destructive results rendering preserving focus & `Escape`-to-clear), persisted 7-option Sort, collapsible combinable Filters (Status, Author, Series, Cover Presence) with Reset, Series overview + numeric-ordered drill-down with focus restoration, incremental `"Load more"` pagination, safe 72-URL CoverCache pruning (never revoking URLs attached to mounted `<img>` elements; `revokeAll()` on route unmount), and honest loading/empty/error states.
- **`src/styles/library.css`**, **`src/ui/icons.js`**, **`index.html`**, **`src/app.js`**, **`src/ui/shell.js`**: Styled exclusively with `tokens.css` variables across Midnight, Dusk, Sepia, and Paper themes; added live real-data Library Overview metrics to Desktop `#context-panel`; eliminated destructive `viewport:change` re-renders on `#/library`; bumped `sw.js` to `v4`.

#### Stage 3 — Responsive Book Details, Metadata Editor, Cover Management, Delete Confirmation & SW `v5`
- **`src/library/book-detail-modal.js`**: Accessible modal/sheet/side-panel controller (`role="dialog"` / `"alertdialog"`, `aria-modal`, `#app-shell` `inert`, `Tab`/`Shift+Tab` focus trap, `html.modal-open` scroll lock, multi-level `Escape` hierarchy, and `focusBookOrFallback` recovery including orphaned series drill-down exit):
  - Displays all 15 metadata, count, status, and real-progress fields plus an honest disabled Phase 6 placeholder (`Read Volume (Phase 6)` / `Continue Reading (Phase 6)`).
  - Inline-validated Metadata Editor (all 7 fields + display-only `manualStatus` override) updating the Bookshelf immediately while keeping `STORES.PROGRESS` and `STORES.EPUB_FILES` untouched.
  - Cover Management with Stage 1 binary magic-byte validation, live `2:3` preview with `onload`/`onerror` decode verification (immediately revoking failed preview URLs and blocking Save on corrupted/truncated images), zero leaked preview URLs, and `Restore Original EPUB Cover` / `Remove Custom Cover (Use Fallback)`.
  - Explicit Delete Confirmation dialog wired to `libraryStore.deleteBook(bookId)` (`db.deleteBookCascade(bookId)`) with safe default focus on `Cancel`.
- **`src/styles/library.css`**, **`src/ui/icons.js`**, **`src/library/library-view.js`**, **`src/ui/shell.js`**, **`sw.js`**: Added responsive Book Details presentation (Phone Portrait bottom sheet, Phone Landscape compact centered modal, Tablet centered modal, Desktop right-docked slide-over side panel) and bumped `sw.js` to `ln-shelf-shell-v5` (**43 allowlisted local assets**, 0 EPUBs cached).

### Issues Caught & Fixed During Staged Testing
1. **Idempotent cover restore guard (`src/library/library-store.js`)**: Caught during Stage 1 review that calling `restoreBookCover(bookId)` on an uncustomized original EPUB cover could fall through to deleting the cover record; added an early no-op return and explicit browser test.
2. **`loadLibrary()` result field mapping (`src/library/library-view.js`)**: Caught on initial Stage 2 run that `refresh()` read `result.books`/`result.stale` instead of Stage 1's `{ items, isLatest }`; aligned immediately.
3. **Synchronous CoverCache `peek()` mounting (`src/library/library-view.js`)**: Caught by the 82-book pagination test that checking `!slot.isConnected` synchronously skipped already-cached covers during card construction before DOM insertion; split into synchronous `peek()` mounting (zero flicker) while keeping `!slot.isConnected` strictly on async `getCover()` callbacks.
4. **Sepia WCAG AA active pill contrast (`src/styles/library.css`)**: Automated 4-theme contrast audit caught `sepia/cat-active` at `4.19:1`; updated active category/filter pills to `var(--text-primary)` with accent border/fill/badge, raising all 4 themes well above AA (`>= 4.5:1`).
5. **Phone portrait search-field vertical flex-basis (`src/styles/library.css`)**: Visual screenshot inspection at `390×844` caught `.library-search-field` inheriting `flex: 1 1 240px` vertically under `flex-direction: column`; fixed to `flex: 0 0 auto; width: 100%` below `768px` (restoring horizontal `flex: 1 1 240px` at `>= 768px`) and added automated `<= 52px` height checks across all 5 viewports.

### Verification Results (Stage 4 Combined Final QA — 2026-12-16)

#### Node ESM Unit Suites (`22/22 PASS`)
- **Phase 2 Unit Regression (`test_phase2_unit.mjs`)**: **6/6 PASS** — Canonical IDs, 10-store v1 schema, record validation, error normalization, migration framework, quota & theme validators.
- **Phase 4 Stage 1 Unit (`test_phase4_stage1_unit.mjs`)**: **6/6 PASS** — Persisted library settings validation, reading-status precedence, `parseVolumeNumber`, all 7 sorts, search/categories/filters/facets/non-merging series grouping, 100-book incremental pagination.
- **Phase 4 Stage 2 Unit (`test_phase4_stage2_unit.mjs`)**: **6/6 PASS** — `fallback-cover.js` palettes, deterministic specs, missing metadata, volume labels, Unicode/CJK/surrogate-pair safety, plain-text XSS safety.
- **Phase 4 Stage 3 Unit (`test_phase4_stage3_unit.mjs`)**: **4/4 PASS** — `formatDetailDate`, required title rejection, trimming & `manualStatus` mapping, invalid `manualStatus` rejection.

#### Browser Integration, Accessibility, Contrast, Responsive & Offline Suites (Playwright Chromium — `34/34 PASS`)
- **Stage 1 Browser Integration (`verify_phase4_stage1_browser.py`)**: **6/6 PASS** — Persisted `library.viewMode`/`library.sortBy` + corrupt-value repair, single-tx `loadLibrary()` + stale `loadSeq`, metadata edit & untouched `progress`/`epubFiles`, binary cover validation + repeated replacement + exact original cover restore, CoverCache reuse/revocation/corrupt-Blob guard, and 10-store zero-orphan cascade delete.
- **Stage 2 Browser Suite (`verify_phase4_stage2_browser.py`)**: **12/12 PASS** — SW `v5` 43-asset & zero-CDN audit, empty/degraded DB states, multi-EPUB import (EPUB 3, EPUB 2, hostile security EPUB with 0 outbound requests, coverless, malformed/DRM/ZIP-bomb rejections, corrupted-PNG `onerror` self-healing, real progress bars only), rapid Search + 7 Sorts + combinable Filters + 6 Categories + Reset, Grid ↔ List persistence & Desktop context panel, strict Series grouping (`1, 2, 10`) & drill-down focus recovery, keyboard/ARIA/`prefers-reduced-motion`, 4-theme WCAG AA contrast (`>= 4.5:1` across all 12 bookshelf selectors), 82-book pagination + safe 72-URL CoverCache pruning (`0` revoked active `<img>`s; `0` URLs after route unmount), 5-viewport responsive matrix (`390×844`, `844×390`, `768×1024`, `1024×768`, `1440×900` — 0 overflows, ≥44px touch targets), offline SW `v5` reload & EPUB import (`/` & `/ln-shelf/`), and 0 console/CSP errors.
- **Stage 3 Browser Suite (`verify_phase4_stage3_browser.py`)**: **11/11 PASS** — SW `v5` allowlist & zero-CDN audit, all 15 Book Details fields + disabled Phase 6 Read button, Metadata Editor validation/persistence with untouched `progress` & byte-identical `epubFiles`, Cover Management (SVG/fake-PNG blocked with 0 URLs created; truncated PNG caught on live preview `onerror` with immediate `stagedPreviewUrl` revocation & Save blocked; Cancel revocation; repeated replace + exact original/fallback restore), Series drill-down consistency on editing/deleting the last book in a series, accessible dialog (`Tab` focus trap, `#app-shell` `inert`, scroll lock, multi-level `Escape` without leakage, post-edit focus restore), 4-theme WCAG AA contrast (`>= 4.5:1` across all 15 Stage 3 selectors), Delete Confirmation + 10-store zero-orphan cascade verification preserving sibling books & global settings, 5-viewport responsive modal/sheet/side-panel matrix + screenshot audit, SW `v4 → v5` purge & 100% offline Details/Edit/Cover/Delete (`/` & `/ln-shelf/`), and 0 console/CSP errors.
- **Combined Phase 4 Final Acceptance QA (`verify_phase4_final_qa.py`)**: **5/5 PASS** — Phase 1–2 5-route/history/skip-link/theme/10-store quota regression, continuous Stages 1→3 E2E user journey, rapid mid-load route-switching concurrency on an 84-book library (`0` errors, `0` leaked Object URLs), SW `v3+v4 → v5` purge (43 assets, 0 EPUBs) & 100% offline workflow (`/` & `/ln-shelf/`), and strict CSP / 0 console errors.

### Known Limitations & Deferred Scope (By Design)
- Reading modes (Continuous Scroll, VN Box, Listen TTS), unified `ReaderState` progress writes, virtual episode generation, bookmarks/notes UI, spoiler-safe illustration gallery unlocking, and library backup/restore remain intentionally scoped to Phases 5–8. The Read / Continue Reading button in Book Details remains an honest disabled Phase 6 placeholder.

---

## Phase 3: Local JSZip Bundling, EPUB Import, Secure Parsing & XHTML Sanitization

- **Date**: 2026-12-16
- **Status**: Completed

### Implemented Scope
- **Local JSZip Bundling**: Vendored official `jszip@3.10.2` browser dist into `vendor/jszip.min.js` + `vendor/jszip.LICENSE.txt` (zero CDN, zero runtime `node_modules/`), loaded via `<script src="./vendor/jszip.min.js" defer></script>` under strict CSP (`script-src 'self'`, no `unsafe-eval`), and pre-cached in `sw.js` (`ln-shelf-shell-v3`).
- **Core EPUB Processing Pipeline (`src/epub/`)**:
  - `src/epub/errors.js`: Structured `EpubImportError` taxonomy (`INVALID_FILE`, `CORRUPT_ARCHIVE`, `ARCHIVE_LIMIT_EXCEEDED`, `PATH_TRAVERSAL`, `DRM_PROTECTED`, `MISSING_CONTAINER`, `INVALID_OPF`, `NO_READABLE_CHAPTERS`, `DUPLICATE_BOOK`, `IMPORT_CANCELED`, `JSZIP_UNAVAILABLE`, `PARSE_ERROR`).
  - `src/epub/path-utils.js`: Archive-safe POSIX relative path resolver, UTF-8 percent-decoding, fragment splitting, traversal blocking, external/dangerous URL classification, and `normalizeSortTitle`.
  - `src/epub/hash.js`: Web Crypto SHA-256 primary with compact zero-dependency FIPS 180-4 pure-JS fallback (`sha256PureJs`) deriving canonical `bookId` via `src/core/ids.js`.
  - `src/epub/zip-reader.js`: Magic-byte check (`PK\x03\x04`), entry-count & size caps, `entry.unsafeOriginalName` path-traversal rejection (catching paths silently normalized by JSZip 3.10+), compression-ratio guard (`> 100:1` on `>= 1 MB`), cumulative expansion budget, streaming `internalStream` mid-decompression abort, case-insensitive lookup, and DRM vs benign IDPF/Adobe font-obfuscation inspection.
  - `src/epub/opf-parser.js`: `META-INF/container.xml` and EPUB 2/3 OPF metadata (including series/volume via EPUB 3 `belongs-to-collection` and Calibre meta), manifest, spine, and `<guide>` parser.
  - `src/epub/toc-parser.js`: EPUB 3 Navigation Document (`nav.xhtml`), EPUB 2 NCX (`toc.ncx`), fallback spine TOC synthesis, and canonical `(chapterId, paragraphId)` resolution.
  - `src/epub/sanitizer.js`: Detached zero-network `DOMParser` (`application/xhtml+xml` with detached `text/html` fallback), strict allowlist inline HTML serializer (preserving `<ruby>` furigana, inline formatting, inert internal/footnote `data-ln-*` links), explicit SVG policy (extracts local raster `<image>` wrappers only; discards all raw `<svg>` markup), and sanitization telemetry.
  - `src/epub/chapter-extractor.js`: Strict reading-order extraction into dedicated `paragraphs` records with canonical `ids.js` IDs, headings, blockquotes, `<hr>` scene breaks, `<figure>` captions, anchor maps, and same-chapter + cross-chapter footnote resolution.
  - `src/epub/asset-extractor.js`: 4-tier cover cascade, binary magic-byte raster image verification (`detectSafeRasterMime` accepting only JPEG/PNG/GIF/WebP; rejecting `.svg` and disguised HTML-in-`.png`), cover-wrapper deduplication, story illustration source-position mapping (`unlockedAt: 0`), and rejected-asset placeholder cleanup.
  - `src/epub/importer.js`: End-to-end orchestrator with SHA-256 duplicate check, cooperative pre-commit `AbortSignal` cancellation, `quota.canStoreBytes()` pre-flight verification, pre-transaction `validateStoreRecord` checks, and single synchronous atomic `db.transaction` commit across `books`, `epubFiles`, `covers`, `chapters`, `paragraphs`, and `illustrations` (preserving original EPUB `Blob` untouched and leaving `episodes` untouched for Phase 4).
- **Minimal Shell Integration & SW `v3`**:
  - Added drag-and-drop & file-picker EPUB import panel, progress bar with Cancel button, clear error/duplicate feedback, and concise imported-volumes verification cards with 10-store `deleteBookCascade(bookId)` delete buttons in `src/ui/shell.js` (keeping the full Bookshelf UI scoped to Phase 4).
  - Bumped `sw.js` to `ln-shelf-shell-v3` with 36 allowlisted static assets (including `./vendor/jszip.min.js` and all 10 `src/epub/*.js` modules).

### Issues Caught & Fixed During Staged Testing
1. **JSZip 3.10 Silent Path-Traversal Normalization**: During Stage 1 testing, `JSZip.loadAsync()` automatically stripped leading `../../` from `entry.name` while preserving the raw header path in `entry.unsafeOriginalName`. Updated `src/epub/zip-reader.js` to inspect `entry.unsafeOriginalName` alongside `rawName` so path-traversal archives are explicitly rejected with `EPUB_PATH_TRAVERSAL`.
2. **Strict URL Audit Comment Noise**: Removed literal loopback URL strings from a doc comment in `src/epub/hash.js` so automated URL auditing reports 0 non-namespace HTTP URLs across all app source files.

### Verification Results (2026-12-16)

#### Node ESM Unit & Archive Security Tests (`ALL PASS`)
- **Stage 1 Unit & Security Checks**: PASS — Path resolution (incl. UTF-8 `%E6%8C%BF%E7%B5%B5%201.png`), traversal blocking, external/obfuscated URL blocking, NIST FIPS 180-4 SHA-256 vectors + `crypto.subtle` parity, DRM vs benign IDPF font obfuscation, non-ZIP rejection, real 2 MB compressed ZIP bomb (`~1000:1`) rejection (`EPUB_ARCHIVE_LIMIT_EXCEEDED`), path-traversal ZIP rejection (`EPUB_PATH_TRAVERSAL`), and case-insensitive lookup.
- **Stage 2 Raster Magic-Byte & Sanitizer Checks**: PASS — Verified PNG/JPEG/GIF/WebP accepted and raw SVG + HTML-disguised-as-PNG rejected (`null`).
- **Extra Stream-Cap ZIP Bomb, Cumulative Budget & 64 KB SHA-256 Parity Checks**: PASS — Verified tight per-entry stream cap abort, cumulative multi-entry extraction cap, and bit-identical SHA-256 parity on 64 KB binary data.
- **Phase 2 Unit Regression (`test_phase2_unit.mjs`)**: PASS (`6/6`).

#### Browser Real-EPUB, Security, Offline & Responsive Suite (Playwright Chromium + `scripts/serve.mjs`) (`9/9 PASS`)
1. **SW `v3` Allowlist (36 Assets) & Zero-CDN Audit**: PASS — All 36 allowlisted assets (including `vendor/jszip.min.js`) verified on disk; 0 external CDN URLs.
2. **Real EPUB 3 Light-Novel Import (`sample_epub3_ln.epub`)**: PASS — Imported 5 chapters, 14 paragraphs (in strict `by_book_order`), 2 story illustrations (frontispiece `<svg><image>` promoted safely + percent-encoded UTF-8 `挿絵 1.png` plate; cover wrapper NOT duplicated; `unlockedAt: 0`), 2 resolved footnotes (same-chapter `<aside>` + cross-chapter `notes.xhtml#endnote-1`), nested TOC `#sec-2` resolved to canonical `paragraphId`, `<ruby>` furigana preserved, 0 `<svg>` tags retained, `episodes` count = `0`, original EPUB `Blob` byte-for-byte identical, and 0 CSP violations.
3. **Duplicate Detection (SHA-256)**: PASS — Re-importing `sample_epub3_ln.epub` rejected with `EPUB_DUPLICATE_BOOK` and 0 DB mutations.
4. **Real EPUB 2 + Font Obfuscation (`sample_epub2.epub`)**: PASS — Imported cleanly with NCX TOC, `<meta name="cover">` cover Blob, Calibre series metadata, and benign IDPF font obfuscation without false DRM blocking.
5. **Hostile Security EPUB + Malformed XHTML Zero-Network + Explicit SVG Policy (`malicious_security.epub`)**: PASS — Intercepted all browser network requests: **0 outbound network requests** (even during malformed XHTML fallback containing remote `<img>`, `<link>`, and `<iframe>`), **0 XSS script executions**, **0 CSP violations**, malicious `.svg` cover and fake HTML-in-`.png` rejected (`hasCover: false`, `illustrationCount: 0`, zero empty illustration placeholders), malformed XHTML text recovered cleanly (`Roses & Thorns`), and zero forbidden tokens in sanitized paragraphs.
6. **Malformed, DRM, ZIP Bomb & Empty-Chapter Rejection**: PASS — All 5 fixtures (`not_a_zip.epub`, `missing_container.epub`, `drm_locked.epub`, `zip_bomb.epub`, `empty_chapters.epub`) rejected cleanly with 0 partial DB records.
7. **Pre-Commit Cancellation, Quota Rejection & 10-Store UI Cascade Delete**: PASS — Mid-chapter `AbortController` cancel returned `EPUB_IMPORT_CANCELED` (0 DB writes); pre-flight quota failure returned `STORAGE_QUOTA_EXCEEDED` (0 DB writes); deleting via Library UI **Delete** button removed all records across all 10 object stores with **0 orphaned records**.
8. **SW `v2 → v3` Cache Purge & 100% Offline EPUB Import (`/` and `/ln-shelf/`)**: PASS — Stale `ln-shelf-shell-v2` cache purged on `v3` activation, 36 shell assets cached (including `vendor/jszip.min.js`, 0 `.epub` entries), and real EPUB imports succeeded completely offline and persisted across subsequent offline reloads at both `/` and `--base-path /ln-shelf`.
9. **Responsive Matrix (5 Viewports × 5 Routes with Imported EPUB)**: PASS — 0 horizontal overflows across `390×844`, `844×390`, `768×1024`, `1024×768`, and `1440×900`, plus visual screenshot verification of Desktop and Phone Library views.

### Known Limitations & Deferred Scope (By Design)
- Full Bookshelf UI (cover artwork cards, search, filtering, sorting, book detail modal), virtual episode generation, and reading modes (Continuous Scroll, VN Box, Listen TTS) remain scoped to Phases 4–6.
- DRM-encrypted EPUB files are intentionally unsupported and rejected cleanly; only DRM-free EPUBs (including legitimate IDPF/Adobe font obfuscation) are imported.

---

## Phase 2: IndexedDB Storage Layer, Settings Persistence & Quota Management

- **Date**: 2026-12-16
- **Status**: Completed

### Summary
- Implemented 10-store IndexedDB architecture (`books`, `epubFiles`, `covers`, `chapters`, `paragraphs`, `episodes`, `illustrations`, `progress`, `bookmarks`, `settings`) in `src/db/`, strict synchronous transaction wrapper resolving only on `tx.oncomplete`, 10-store atomic `deleteBookCascade(bookId)` (verified 0 orphaned records across all 10 stores), persisted `ui.theme` settings with explicit memory-fallback reload warnings, and `navigator.storage.persist()` + quota monitoring UI.
- Verified with 6/6 Node ESM unit tests and 11/11 Playwright browser tests (including 10-store zero-orphan cascade check).

---

## Phase 1: Project Foundation, Responsive Shell, Design System & PWA Core

- **Date**: 2026-12-16
- **Status**: Completed

### Summary
- Built zero-framework HTML5/CSS3/Vanilla ESM responsive PWA shell (Phone `<768px`, Tablet `768px–1199px`, Desktop `≥1200px`), 4 curated reading themes (`midnight` default, `dusk`, `sepia`, `paper`), strict CSP, local zero-dependency static server (`scripts/serve.mjs`), relative-path `manifest.webmanifest`, local icons, and offline-first `sw.js`.
- Verified with 10/10 Playwright checks and Node core module checks.
