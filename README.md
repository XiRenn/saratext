# SaraText

A fast, minimal notepad for Windows, built with Electron. Dark and light themes,
multi-document tabs, find & replace, autosave, a full keyboard shortcut set, and
a Word-like rich text mode that edits the same markdown buffer as the source
editor.

```bash
npm install
npm start
```

---

## Features

**Files** — New, Open (multi-select), Save, Save As, recent files, drag & drop onto
the window. Saves are written atomically (temp file + rename), so an interrupted
save cannot truncate the original.

**Tabs** — Multiple documents with a modified dot per tab, middle-click to close,
reopen the last closed tab, next/previous cycling.

**Editing** — Line-number gutter with current-line highlighting, a full-width
current-line band, word wrap, zoom 50–300%, duplicate/delete/move lines, line
comment toggle, indent/outdent across selections, case conversion, trim trailing
whitespace.

**IDE-style editing** — `Enter` keeps the current line's indentation, adds one
level after an opening bracket, and splits an empty `()`, `[]` or `{}` pair
across three lines with the caret on the indented middle one. Typing `(`, `[`
or `{` auto-closes the pair and wraps a selection when there is one; typing a
closing bracket directly in front of its twin steps over it instead (quotes are
left alone, so an apostrophe never turns into a pair). The matching bracket
pair at the caret is painted in the highlight layer as you move through the
document. `Ctrl+Shift+G` opens **Go to Symbol**, a fuzzy quick-pick over the
document outline — markdown headings (fenced code blocks excluded) plus common
definitions: JS/TS functions, classes and arrow/function bindings, Python
`def`/`class`, Go `func`/`type`, Rust `fn`/`struct`/`enum`/`trait`, and
indented methods — and jumps straight to the chosen line and name.

**Right-click context menus** — Right-clicking anywhere gives you the commands
that make sense *there*: the editor gets cut/copy/paste and the text transforms,
the tab strip gets close/reopen, the gutter gets go-to-line, and the chrome gets
the view and window actions. Items that cannot run are greyed out rather than
hidden, so the menu never reshuffles under you.

**Font selection** — Choose the editor font family and size from a curated list
(`Ctrl+Shift+F`). Fonts are grouped by bundled / ships-with-Windows / stacks, and
each row is probed for actual availability so you can see what is really
installed on this machine. A live sample renders as you pick. The size here
multiplies with zoom rather than replacing it, so 110% zoom on a 17px font
renders at 18.7px.

**Rich text mode (Word-like)** — `Ctrl+Shift+R` swaps the source textarea for a
WYSIWYG "paper" page with a formatting ribbon: headings, bold/italic/strikethrough,
inline code, links, bulleted/numbered/task lists, blockquotes, code blocks,
tables and horizontal rules, with Word-style shortcuts (`Ctrl+B`, `Ctrl+I`,
`Ctrl+Alt+1/2/3`, `Ctrl+K`). Paragraphs and headings can be aligned left,
centered, right or justified (`Ctrl+L` / `E` / `R` / `J`, ribbon icons, Format
menu); inside a table the same buttons align the whole column through GFM's
`:---` / `:---:` / `---:` markers. The rich view is a second lens on the same
markdown buffer — entering it parses the markdown, every edit serializes back
to canonical markdown, and leaving it refreshes the textarea. Source mode is
untouched, so the gutter, line numbers, find/replace and line operations keep
working exactly as before. The Font dialog gains a **Document font** scope for
the paper typography. `Ctrl+F` / `Ctrl+H` find and replace directly on the paper
page (matches never cross a block, hard break or image, and Replace All is one
undo step). `Ctrl+Shift+P` prints or exports the formatted document
to PDF (always light paper, independent of the app theme), and `Ctrl+Shift+W`
saves it as a real Word `.docx` file: headings become Word Heading styles (the
navigation pane works), lists and task lists become Word lists, tables keep
their column alignment, links stay clickable, paragraph alignment carries over,
and the Document font becomes the package's default font. Local images referenced
relative to the document's folder (`![alt](images/pic.png)`) render as real
pictures in the editor, the preview, the PDF and the `.docx`; unresolved or
remote images stay labelled placeholders. `Ctrl+Shift+O` (or File → Import Word)
opens a real `.docx` as an editable markdown tab: headings, alignment, lists and
task boxes, tables, quotes, code blocks, links and pictures come across, and
embedded images are written to `images/` beside the file. The importer handles
both stored and deflated Word packages and never executes anything from the
document. Opening a `.docx` from Windows Explorer (or dropping it on the window)
runs the same importer and lands directly in the Word-like rich view; the
installer registers `.docx` alongside `.txt` as a file association, and the
Open dialog accepts Word documents too. Imported tabs stay dirty in memory
(autosave only snapshots a draft) — the `.md` file is not created beside the
source until you save explicitly. `Ctrl+Shift+I` (or the ribbon's image
button, Format menu, or right-click) inserts a picture from a file picker: save
the document first, and files outside its folder are copied into `images/`
(reusing identical files and adding `-2`, `-3`… on name clashes). Dragging image
files onto the window imports them the same way; dropping a second image adds
it beside the first rather than replacing it. In source mode the command writes
`![alt](path)` markdown at the caret; in rich mode it inserts a real image node.

**Markdown preview** — `Ctrl+Shift+M` splits the pane and renders the document
side by side; `Ctrl+Shift+E` gives the preview the whole window. Headings (ATX
and setext), ordered/unordered/nested/task lists, blockquotes, fenced code with a
Copy button, GFM tables with column alignment, horizontal rules, and inline
emphasis, code spans, links and strikethrough all render. The view is per tab, so
each document comes back to the view it was left in. Web links open in your
browser; a link to another document in the same folder opens it as a new tab.
Images referenced relative to the document's folder render once the file has been
saved; remote URLs are never fetched, and anything that cannot be resolved stays
a labelled placeholder — see [Markdown preview](#markdown-preview) below.

**Read aloud** — `Ctrl+Shift+A` (or the **Read** menu, the status bar's ▶ Read button, or the editor's right-click menu) speaks the document with Microsoft Edge's neural voices. It reads the selection when there is one, otherwise from the caret to the end. Burmese and English are detected per word run, so a mixed sentence like "ဒါက Electron app ပါ" is spoken by the Burmese voice for the Burmese parts and the English voice for the English parts; markdown syntax, link URLs, images and fenced code are stripped before speaking. The sentence being read is highlighted in the source editor and scrolled into view, and the next two sentences are synthesised ahead so the pauses stay short. `Ctrl+Shift+A` again pauses/resumes, `Esc` or ✕ Stop ends the session. **Read → Read Aloud: Voices & Speed…** picks the Burmese voice (Nilar / Thiha), the English voice (US/UK, male/female) and a 0.5×–2× rate, with a bilingual test button. Synthesis happens online (Edge's read-aloud WebSocket service; no API key), so it needs an internet connection; the text itself is only sent to Microsoft's speech service while reading.

**Find & Replace** — Match case, whole word and regex modes, live match count,
amber highlighting of every match with the active one emphasized, Replace and
Replace All, `F3` / `Shift+F3` navigation. The same bar drives both views: on
the source textarea it paints the highlight layer, on the rich paper page it
paints ProseMirror decorations, and it stays open across a mode switch.

**Command palette** — `Ctrl+Space` fuzzy-searches every command in the app and
doubles as a quick-open for recent files.

**Autosave & recovery** — Unsaved work is snapshotted to the app's data folder
every few seconds and restored after a crash. Files that already have a path are
written straight through. The session (open tabs, carets, scroll positions)
survives a restart.

**Other** — Global hotkey to summon the window from any app, always-on-top,
fullscreen, custom dark-theme menu bar, native unsaved-changes guards.

---

## Shortcuts

### File
| Shortcut | Action |
|---|---|
| `Ctrl+N` | New document |
| `Ctrl+O` | Open file |
| `Ctrl+S` | Save |
| `Ctrl+Shift+S` | Save As |
| `Ctrl+Shift+P` | Print / Export PDF |
| `Ctrl+Shift+W` | Save as Word (.docx) |
| `Ctrl+Shift+O` | Import Word (.docx) |
| `Ctrl+W` | Close tab |
| `Ctrl+Shift+T` | Reopen closed tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab |
| `Ctrl+P` | Open recent (quick-open) |
| `Ctrl+Q` | Exit |

### Edit
| Shortcut | Action |
|---|---|
| `Ctrl+Z` / `Ctrl+Y` | Undo / Redo |
| `Ctrl+X` / `Ctrl+C` / `Ctrl+V` | Cut / Copy / Paste |
| `Ctrl+A` | Select all |
| `Ctrl+D` | Duplicate line |
| `Ctrl+Shift+D` | Delete line |
| `Alt+↑` / `Alt+↓` | Move line up / down |
| `Ctrl+/` | Toggle line comment (`//`) |
| `Tab` / `Shift+Tab` | Insert an indent at the caret, or indent/outdent the selected lines |
| `(` / `[` / `{` | Auto-close the bracket pair (wraps a selection) |
| `)` / `]` / `}` | Step over the twin bracket when it is right in front of the caret |
| `Enter` | Auto-indent: keep indentation, +1 level after an opening bracket, split `{|}` |

Right-click adds **Cut / Copy / Paste / Select All**, the case conversions
(UPPER, lower, Title Case), Trim Trailing Whitespace, and Truncate Selection —
all scoped to the current selection.

### Search
| Shortcut | Action |
|---|---|
| `Ctrl+F` | Find |
| `Ctrl+H` | Find & Replace |
| `F3` / `Shift+F3` | Find next / previous |
| `Ctrl+G` | Go to line |
| `Ctrl+Shift+G` | Go to symbol (headings / functions / classes quick-pick) |
| `Alt+C` / `Alt+W` / `Alt+R` | Toggle match case / whole word / regex |
| `Esc` | Close the find bar |

### View
| Shortcut | Action |
|---|---|
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Zoom in / out / reset |
| `Ctrl`+wheel | Zoom |
| `Alt+Z` | Toggle word wrap |
| `Ctrl+Shift+L` | Toggle dark / light theme |
| `F11` | Fullscreen |
| `Ctrl+\`` | Always on top |
| `Ctrl+Shift+F` | Editor font |
| `Ctrl+Shift+M` | Markdown preview: side by side |
| `Ctrl+Shift+E` | Markdown preview: full pane |
| `Ctrl+Shift+R` | Rich text mode (Word-like) |
| `Ctrl+Space` | Command palette |

### Rich mode
| Shortcut | Action |
|---|---|
| `Ctrl+B` / `Ctrl+I` | Bold / italic |
| `Ctrl+Shift+X` | Strikethrough |
| `Ctrl+K` | Insert link |
| `Ctrl+Shift+I` | Insert image from file (also works in source mode) |
| `Ctrl+Alt+0` | Paragraph |
| `Ctrl+Alt+1` / `2` / `3` | Heading 1 / 2 / 3 |
| `Ctrl+L` / `E` / `R` / `J` | Align left / center / right / justify (paragraph, heading, or table column) |
| `Tab` / `Shift+Tab` | Nest / un-nest list item, next table cell, indent code |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo through the rich history |
| `Ctrl+F` / `Ctrl+H` | Find / replace on the paper page (`F3` / `Shift+F3` navigate) |
| `Ctrl+Click` a link | Open it (web links go to the browser) |

Formatting commands also live in the **Format** menu, the command palette, the
ribbon, and the right-click menu on the rich page. Source-only commands (line
operations, go-to-line, text transforms) are greyed out in rich mode. Find &
replace works in whichever view owns the buffer — the find bar never switches
modes, and if it is open while you switch views it re-scans the new one.

### Read aloud
| Shortcut | Action |
|---|---|
| `Ctrl+Shift+A` | Read aloud / pause / resume (selection, else caret → end) |
| `Esc` | Stop reading |

Voices, speed and a test sample live in **Read → Read Aloud: Voices & Speed…**;
the status bar shows ▶ Read / ⏸ Pause / ▶ Resume plus a ✕ Stop button while active.

### System
| Shortcut | Action |
|---|---|
| `Ctrl+,` | Settings |
| `F1` | Keyboard shortcut reference |
| `Ctrl+Alt+N` | Summon the window from any application (global) |

---

## Architecture

```
main.js                  Window lifecycle, filesystem access, dialogs, image/Word package reading,
                         print-to-PDF, .docx writing, global hotkey, autosave storage, close guard
preload.js               contextBridge — the renderer's only privileged surface
rich-src/                Rich-text engine source (bundled, not loaded directly)
  schema.js              ProseMirror schema mirroring the markdown subset
  parse.js               markdown -> rich doc (markdown-it tokens)
  serialize.js           rich doc -> canonical markdown
  commands.js            formatting commands, list/table/link/task logic, keymap
  print.js               formatted HTML page for PDF export
  docx.js                markdown -> OOXML package (document.xml, styles, numbering, rels)
  zip.js                 minimal stored-ZIP writer for the .docx package (CRC-32, no deps)
  search.js              in-document search: flat projection -> doc positions, highlight plugin
  index.js               createEditor() + public SaraRich surface
    docx-import.js       OOXML parts -> markdown (DOMParser, no execution)
src/
  index.html             App shell and markup
  vendor/
    rich.bundle.js       Built engine (npm run build:rich); one global: SaraRich
  styles/
    theme.css            Design tokens; both themes declared up front
    app.css              Component styles
  renderer/
    commands.js          Command registry — the single source of truth
    store.js             Preferences (localStorage) + drafts & session (IPC)
    editor.js            Textarea engine: gutter, highlight layer, line ops
    tabs.js              Document / tab model
    search.js            Find & replace (drives the textarea or the rich view)
    palette.js           Command palette (fuzzy search; also drives Go to Symbol)
    outline.js           Document outline: markdown headings + common code definitions
    menubar.js           Custom menu bar
    contextmenu.js       Right-click menus (per-region item lists)
    fontdialog.js        Editor / Document font picker (family, size, ligatures)
    tts.js               Read aloud: markdown-aware bilingual segmentation + Edge neural TTS player
    ttsdialog.js         Read aloud voices & speed dialog (Myanmar + English voices, rate, test)
    statusbar.js         Status bar
    markdown.js          Markdown -> DOM renderer (never builds HTML strings)
    images.js            Image resolution cache: local src -> data URI, preview enhancer
    preview.js           Preview pane: modes, re-render, link routing
    rich.js              Rich view controller: mount, ribbon, paper font, clipboard
    app.js               Controller: registers commands, wires the UI
scripts/
  make-icon.js           Regenerates assets/icon.png (no image deps)
  build-rich.js          Bundles rich-src/ -> src/vendor/rich.bundle.js (esbuild)
  preview-server.js      Dev-only: serves the renderer for browser testing
  lib/cdp.js             Shared headless-Chromium/CDP client for the UI tests
  check-open-with.js     Shell "Open with" argv checks (npm run test:shell)
  check-image-source.js  Image path + import/copy rules in main.js (npm run test:images)
  check-docx-zip.js      Word package reading: ZIP/deflate, safety, media (npm run test:docx)
  check-preview-bridge.js Verifies the injected mock bridge parses (npm run test:bridge)
  test-menu.js           Menu bar regression suite (npm run test:menu)
  test-context-font.js   Context menu + font dialog suite (npm run test:ui)
  test-editor-keys.js    Tab / Shift+Tab editing contract (npm run test:keys)
  test-ide.js            Auto-indent, auto-pair, bracket matching, outline + Go to Symbol (npm run test:ide)
  test-preview.js        Markdown preview suite (npm run test:preview)
  test-rich.js           Rich mode suite: codec round-trip, alignment, images + insert image, editing, find/replace, PDF + .docx export/import (npm run test:rich)
  test-read-aloud.js     Read aloud suite: segmentation, playback queue, highlight, pause/stop, voices dialog, failure path (npm run test:tts)
  shot-preview.js        Dev-only: screenshots the preview into .shots/
```

### Design decisions

**One command registry.** Every action is declared once in `commands.js` with its
label, accelerator and handler. The menu bar, the palette and the keyboard layer
all read from that list, so a shortcut can never drift out of sync with the menu.
Adding a feature means registering one entry.

**A plain `<textarea>`, not a rich editor — and a separate rich view.** The
textarea keeps the native caret, IME support, system undo and OS text shortcuts
for free — exactly what a notepad needs, and what the VS Code-like features
(gutter, line operations, go-to-line) are built on. Word-like formatting is a
second view over the same markdown buffer rather than a replacement: the
`<textarea>` stays mounted while the rich page is shown, `Doc.text` stays the
single source of truth, and crossing between the two is an explicit parse /
serialize at the boundary. The trade-off is one shared undo stack across tabs
and per-view undo history, which matches Notepad++ behaviour.

**IDE niceties ride on the same textarea.** Auto-indent and bracket pairing are
keydown handlers that funnel through `Editor.replaceRange` (`execCommand
insertText`), so every auto-inserted character is a normal edit in the native
undo stack, and both bail out while an IME is composing (`isComposing` /
keyCode 229). Bracket matching reuses the existing highlight layer: the
matching pair is painted as `<mark class="hl-bracket">` alongside find matches,
and matches win when the two overlap. The layer is rebuilt only when its inputs
change — the text, the find matches, or the bracket pair at the caret — through
a small version key, so moving the caret across plain text costs nothing even
with a large match set open. The outline is pure text analysis —
markdown headings outside fences plus regex-recognised definitions — and Go to
Symbol is the command palette in a second mode, so it inherits the same fuzzy
scoring and keyboard navigation without a second overlay.

**The rich engine is a local bundle.** `rich-src/` is a ProseMirror schema whose
nodes are exactly the markdown subset `markdown.js` renders. It is bundled by
esbuild into `src/vendor/rich.bundle.js` — a classic script exposing one global
(`SaraRich`) — so the renderer keeps its `<script src>` loading model and
`script-src 'self'` CSP, and no runtime dependency ships. The serializer emits
one canonical markdown style (so a mode switch never churns the file), and the
regression suite asserts parse → serialize → parse is idempotent.

**Alignment lives in the markdown.** Markdown has no syntax for paragraph
alignment, so the rich view stores it in-band as an own-line HTML comment
directly before the block:

```markdown
<!-- align: center -->
Centered paragraph

<!-- align: right -->
## Right-aligned heading
```

It is invisible in other markdown renderers, readable in source mode, and
round-trips canonically (`left` is the default and writes nothing). Only
top-level paragraphs and headings are alignable — list items, quotes and code
blocks have no representation for it, so the ribbon buttons grey out there.
Table columns use GFM's native `:---` / `:---:` / `---:` delimiter syntax
instead; the preview renderer (`markdown.js`) understands both forms, so the
split/preview pane shows the same alignment without ever displaying the
directive. A directive inside a fenced code block is left as literal code.

**Printing renders a standalone page.** `toPrintHTML` serializes the rich
document with the same schema into a self-contained light "paper" HTML page;
the main process loads it in an offscreen window with JavaScript disabled and
calls `printToPDF`. Raw HTML in a document is text (markdown-it runs with
`html: false`) and `javascript:` / `data:` links never receive a link mark, so
the exported page is inert.

**Word export is a real OOXML package.** `toDocx` walks the same parsed
document and emits WordprocessingML: `document.xml`, `styles.xml` (built-in
Heading 1–6 styles so Word's navigation pane works, a `CodeBlock` style and a
`Hyperlink` character style), `numbering.xml` (one `numId` per ordered list so
its `start` survives; nesting uses `ilvl`), and hyperlink relationships. The
parts are wrapped by `zip.js`, a small stored-ZIP (method 0) writer with its own
CRC-32 — the renderer has no zlib, and Word opens uncompressed packages fine.
The renderer hands the bytes to main as base64; main only shows the save dialog
and writes the file, like PDF export. Mapping notes: paragraph/heading
alignment becomes `<w:jc>` (`justify` → `both`), GFM table column alignment
becomes cell alignment, task items get a `☐`/`☑` glyph with checked text struck
through, resolved images become real inline pictures (`word/media/*` parts with
relationships and DrawingML, sized from the image's natural dimensions and
capped to the page width; unresolved images and SVG export as their placeholder
label), and only `safeHref`-approved
links become hyperlink relationships — a `javascript:` link exports as plain
text. The export never changes the open document: the markdown buffer stays the
source of truth, so a `.docx` is a snapshot, not a new tab.

**Word import is ZIP reading plus a careful XML walk.** `file:read-docx` uses
the central directory, so it accepts both stored and deflated entries (Word
normally deflates). Before inflating anything it caps entries and total
uncompressed size, rejects absolute/traversing names, and only ever writes
whitelisted image media — to `images/` beside the `.docx`, reusing identical
files and suffixing collisions. The renderer's `fromDocx` walks the extracted
XML with `DOMParser`: style IDs and `numbering.xml` decide headings, code and
bullet/ordered/nesting (including `startOverride`), paragraph borders decide
quotes and rules, and the `☐`/`☑` glyphs written by our exporter become task
items. Relationship targets are filtered with the same `safeHref` used by
export, so a hostile `javascript:` URL stays inert text. The result opens as a
new, dirty markdown tab pointed at the matching `.md` path in the rich (Word)
view, which makes the extracted pictures resolve immediately; the tab carries
an `imported` flag so autosave never creates that `.md` behind the user's back —
nothing is written until the user saves explicitly, which clears the flag.

**Find & replace is view-agnostic.** The find bar owns the UI and the current
match; match discovery, highlighting, selection and replacement go through a
small engine adapter — the textarea by default, or the rich engine while the
paper page is shown. ProseMirror keeps text in separate nodes, so the rich
engine builds a flat projection of the document with a map back to document
positions, marking block boundaries, hard breaks and image placeholders as
unmatchable separators (a match never spans two paragraphs). Highlights are
inline decorations owned by a plugin, never document edits, so opening the bar
never dirties the buffer; the plugin also re-scans on document changes so
highlights stay glued to the text. Replace All applies every replacement in one
transaction, which makes it a single undo step in the rich history.

**Images are resolved by main, inside the document's folder.** The renderer
cannot read files and the page CSP only allows `img-src 'self' data:`, so a
markdown image source is turned into something displayable in one place: `src`
is resolved against the document's own folder, and `file:read-image` returns
the file as a `data:` URI. Main enforces the rules — local paths only (no
`http(s)`, `data:`, `file:` or UNC), the resolved path must stay inside the
document's folder (same containment rule as relative links), image extensions
only (png/jpg/jpeg/gif/webp/bmp/svg) and a 12 MB cap. The renderer's
`images.js` caches results per (folder, src), decodes each one to learn its
natural size, and shares them across the rich editor's image node views, the
preview enhancer, PDF export (embedded as data URIs in the print HTML) and
`.docx` export (embedded as media parts). Saving calls `Images.invalidate()`:
a first save gives an unsaved document a folder, and a re-save may pick up a
changed file. Remote URLs are never fetched and `data:` sources are used
directly; anything unresolved keeps the labelled placeholder. SVG renders in
the editor, preview and print, but exports to `.docx` as its placeholder
label (Word would need a raster fallback).

**Inserting images keeps the markdown portable.** `file:pick-image` and
`file:import-image` both funnel into `importImageIntoDoc`: the extension and 12 MB
cap are checked, a source already inside the document folder is referenced in
place, and everything else is copied to `images/<name>` with a numeric suffix on
collisions (byte-identical files reuse the existing copy). Only a relative `src`
ever reaches the document, so the same markdown opens with its pictures intact
on any machine. The renderer inserts that `src` as an image node in rich mode or
escaped markdown in source mode; an unsaved document is refused before the
picker opens because there is no folder to copy into.

**Read aloud speaks each script with its own voice.** Windows' installed SAPI
voices cover English only, so Burmese audio comes from Microsoft Edge's online
read-aloud service (the same one Edge's own Read Aloud uses): a short-lived
WebSocket per sentence, a 24 kHz MP3 returned and played from a `blob:` URL.
The service only accepts handshakes whose `User-Agent` carries Edge's `Edg/`
token, and a renderer cannot set headers on a WebSocket — so `main.js` pins the
window's user agent to Edge's. The CSP allows exactly that one `wss:` origin and
`media-src blob:`; nothing else changed. Text analysis (`tts.js`) is pure and
separate from playback: it strips markdown (headings, emphasis, links, tables,
fenced code), splits at Burmese `။` and Latin sentence stops, glues hard-wrapped
lines back together, then splits each sentence into same-language word runs so
"ဒါက Electron app ပါ" is read as Burmese → English → Burmese instead of one voice
mangling the other language. Every chunk keeps its raw offsets, which drive the
`hl-read` mark in the editor's existing highlight layer (painted underneath
find matches, so search hits keep their colour) and the auto-scroll. The player
prefetches the next two chunks while the current one plays, and stops on tab
switch, view switch, typing or close so the highlight can never point at stale
text. The dialog's Test button and the regression suite use the same `start()`
path; tests swap in a generated WAV through `Tts.setSynth()` so they never touch
the network.

**Nothing privileged in the renderer.** `contextIsolation` is on and
`nodeIntegration` is off. All filesystem work happens in the main process behind a
narrow, explicitly enumerated IPC surface in `preload.js`.

**Atomic saves.** Writes go to a temp file and are renamed into place, so a crash
or power loss mid-save leaves the original file intact.

**Menus are markup, not native menus.** The menu bar and the right-click menus
are ordinary DOM, so they inherit the theme, animate, and can be hit-tested by
the test suite. Both append their panel to `<body>` rather than nesting it in the
pane that opened it — a `position: fixed` panel inside `.titlebar` gets clipped
and stacked by that element's own stacking context. Consequently a context menu
takes focus off the textarea, which is why its clipboard verbs go through the
main process rather than `document.execCommand('cut')` (which silently no-ops
without focus).

**Fonts are applied through CSS custom properties**, not inline styles. The
textarea, the highlight layer and the gutter each read `--editor-font-family` /
`--editor-font-size`, with the stylesheet providing the default stack. Unsetting
the property therefore reverts cleanly to the built-in fonts, which is what makes
"Reset" a supported state rather than a special case.

**Software-rendering fallback.** Headless sessions, some VMs and remote desktops
have no usable GPU, and Chromium aborts with "GPU process isn't usable" rather
than degrading. `main.js` detects that case and falls back to software rendering.
Pass `--force-gpu` to keep hardware acceleration on unconditionally.

### Markdown preview

**It renders DOM, never HTML.** `markdown.js` builds nodes with `createElement` /
`createTextNode` and never assembles an HTML string. That is a security boundary
rather than a style preference: the source is whatever file you opened, and it is
rendered in a page that carries `window.sara` — so a string-building renderer
would turn any markdown file into a same-origin script host, which the page's
`script-src 'self'` CSP cannot stop. Raw HTML in the source is therefore shown as
literal text, and `javascript:` / `data:` / `vbscript:` links never receive an
`href` at all.

Clicks in the pane are routed through the app rather than followed by the
browser. `http(s)` and `mailto` go to the OS browser through the main process,
which re-validates the scheme before handing anything to `shell.openExternal`. A
relative link is resolved against the document's own folder and is refused if it
would climb out of it — a markdown file must not be able to talk you into opening
`..\..\Users\…\.ssh\id_rsa` by labelling the link "docs".

**A sibling pane, not a mode of the editor.** The `<textarea>` stays mounted and
keeps the caret, so toggling the view never disturbs the document, the undo stack
or the caret position. `data-mode` on `.editorWrap` carries the state (`edit` /
`split` / `preview`), alongside the `data-wrap` and `data-font` axes that were
already there. Re-renders ride the same 120 ms debounce the tab title uses, and
carry the scroll offset across, so typing does not throw the reader back to the
top.

**Images are resolved against the document's folder.** An `<img src>` cannot work
as written: the page is loaded from `src/index.html`, so a document-relative path
resolves against the wrong folder, and the CSP only permits `img-src 'self'
data:`. `markdown.js` therefore always emits a labelled placeholder, and the
preview asks `images.js` to upgrade it in place once main has read the file and
returned a `data:` URI (see the image design note above). The placeholder shows
the alt text and source path whenever the image cannot be resolved — an unsaved
document, a missing file, a path outside the folder, or a remote URL, which is
never fetched.

---

## Where your data lives

`%APPDATA%\SaraText\`

| File | Contents |
|---|---|
| `session.json` | Open tabs, carets, scroll positions |
| `window-state.json` | Window size, position, maximized |
| `drafts/*.json` | Unsaved-work snapshots for crash recovery |

Preferences (theme, zoom, wrap, recents, settings) live in the app's
`localStorage`. Deleting the folder resets the app completely; your actual
documents are never touched.

---

## Development

```bash
npm start          # run the app
npm run dev        # run with DevTools detached
npm start -- --force-gpu   # force hardware acceleration
```

Regenerate the icon after editing `scripts/make-icon.js`:

```bash
npm run icon
```

Rebuild the rich-text engine after editing anything under `rich-src/`:

```bash
npm run build:rich     # esbuild -> src/vendor/rich.bundle.js
```

The committed bundle is what ships; `rich-src/` and the engine's dev
dependencies (ProseMirror, markdown-it, esbuild) are build-time only.

### Building a distributable

Packaging is handled by electron-builder. The output lands in `dist/`.

```bash
npm run dist              # NSIS installer + portable exe
npm run dist:installer    # installer only
npm run dist:portable     # portable exe only
npm run pack              # unpacked build, for quick testing
```

Two artifacts are produced:

| Artifact | Purpose |
|---|---|
| `SaraText-<version>-Setup.exe` | Installer — lets the user pick a location, creates Start Menu and desktop shortcuts, and registers an uninstaller. Per-user, so it does not require admin rights. |
| `SaraText-<version>-Portable.exe` | Single-file portable build. Runs anywhere, leaves no install behind. |

Both targets are x64. Only `main.js`, `preload.js`, `src/`, `assets/` and
`package.json` are packed into `app.asar` — the `scripts/` directory is
development-only and is deliberately excluded.

The icon is generated from `assets/icon.png`, which electron-builder converts to
a multi-resolution `.ico` automatically; no separate icon file is needed.

### Hardware acceleration and headless machines

Chromium aborts with `GPU process isn't usable. Goodbye.` on machines with no
usable GPU — headless sessions, some VMs, and certain remote desktops — rather
than degrading gracefully. `main.js` handles this in two layers:

1. **Up-front** — if the environment is known to be headless (`SARATEXT_SOFTWARE_GL=1`,
   an empty `DISPLAY`, or a Windows session with neither `SESSIONNAME` nor
   `USERNAME`), software rendering is enabled before the window exists.
2. **Reactively** — otherwise the app starts with hardware acceleration and
   listens for `child-process-gone`. A repeatedly failing GPU process triggers a
   single self-relaunch with `--saratext-software-gl`, which pins GL to
   SwiftShader and keeps GPU work in the main process. The flag makes the
   relaunch loop-proof.

Pass `--force-gpu` to opt out of both layers entirely.

If the app still will not start on an unusual machine, run it with
`SARATEXT_SOFTWARE_GL=1` to force the software path from the outset.

### Testing the renderer in a browser

`scripts/preview-server.js` serves `src/` over HTTP with a stubbed `window.sara`
bridge, so the UI can be driven by ordinary browser automation without launching
Electron:

```bash
node scripts/preview-server.js     # http://127.0.0.1:5199
```

This is a development aid only — it is not part of the shipped app.

### Running the tests

```bash
npm test                   # all browser suites, plus the unit and bridge checks
npm run test:shell         # shell "Open with" argv parsing (pure unit checks)
npm run test:images        # markdown image path rules: containment, types, schemes (pure unit checks)
npm run test:docx          # Word package reading: stored/deflated ZIP, safety, media extraction
npm run test:bridge        # the mock bridge the preview server injects parses
npm run test:menu          # menu bar: every dropdown, every item, layering, keyboard
npm run test:ui            # context menus + font dialog
npm run test:keys          # Tab / Shift+Tab: insert at caret, indent/outdent lines
npm run test:ide           # auto-indent, auto-pair, bracket matching, outline + Go to Symbol
npm run test:preview       # markdown rendering, layout modes, link routing
npm run test:rich          # rich mode: round-trip codec, alignment, images, editing, find/replace, save, PDF + .docx payloads
npm run test:tts           # read aloud: segmentation, playback, highlight, pause/stop, voices dialog, failure path
```

The suites are self-contained: the browser ones start their own copy of
`preview-server.js`, launch headless Chromium over the DevTools protocol
(`scripts/lib/cdp.js`) and tear both down afterwards. They must not run
concurrently, since they share port 5199 — `npm test` chains them for that reason.

`test:bridge` exists because `preview-server.js` injects its `window.sara` stub as
JavaScript embedded in a template literal. A stray backslash or backtick there
produces a script that fails to parse in the browser while `node --check` on the
server file stays green — which is exactly how a broken `readFile` once shipped
into the harness unnoticed. The check fetches the emitted string over HTTP and
parses that.

Why headless Chromium and not Electron: the UI logic that is worth regression-
testing lives in the renderer, and `preview-server.js` exposes it with the same
`window.sara` shape. (There is also a practical reason — see
[Hardware acceleration and headless machines](#hardware-acceleration-and-headless-machines) —
Electron cannot always start on a build machine at all.)

All browser suites assert that the page logged **zero console errors**, which is
what caught a pre-existing `Store.readDraft is not a function` boot failure that
had been silently breaking draft recovery.

`scripts/shot-preview.js` renders the preview and writes screenshots to `.shots/`
(git-ignored) — useful for eyeballing a style change, since the DOM assertions say
nothing about how it looks.

---

## Platform notes

Built and tested on Windows. The window controls, path handling and global hotkey
are Windows-oriented; the editor and file logic are platform-neutral.

## License

MIT
