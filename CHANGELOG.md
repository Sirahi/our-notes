# Changelog

All notable changes to this project are documented in this file.

The format is based on Keep a Changelog.

## [Unreleased]

## [1.0.3] - 2026-12-06

### Changed
- Undo and Redo rebuilt on the command pattern. Every edit (typing, ticking, new lines, indenting, moving, dragging, pasting, deleting, renaming) runs as a command through the note's history, with an undo stack and a redo stack, like any editor. A new edit clears Redo.
- **Undo** and **Redo** buttons sit in the note's top bar; Ctrl+Z / Ctrl+Shift+Z (or Ctrl+Y) work on a laptop, and so does the iPhone's own undo. Continuous typing in one line undoes as one step, and the cursor goes back to where it was.
- Each person has their own undo stack per note. On a shared note, undo only reverts your own change and leaves anything someone else changed since untouched.
- History is now a read-only log: undoing no longer adds an entry on top; the undone change stays listed, greyed out and crossed through.
- Existing databases are upgraded automatically on first use.

## [1.0.2] - 2026-12-06

### Added
- Drop an item onto the middle of a folded parent to put it inside, without unfolding it.
- Moving, indenting, outdenting and deleting items also keep parent ticks up to date.
- Footer with `Copyright Sirahi` and the app version (taken from this changelog's newest release heading), kept below the scrolling list.

## [1.0.1] - 2026-12-06

### Added
- A parent checkbox ticks itself when all its checkbox children are ticked, and unticks when one is unticked. Unticking a parent unticks everything under it.

### Fixed
- A slow Google sign-in (such as the very first one) could fail: the offline helper replaced the sign-in page with the cached app after 4 seconds. Sign-in pages now always go straight to the server.

### Changed
- GitHub Actions updated to their Node 24 releases (checkout v7, setup-node v7, action-gh-release v3).

## [1.0.0] - 2026-12-05

### Added
- Notes with nested checkboxes, bullets and plain text, any depth.
- Drag-to-reorder (whole sub-tree moves with its parent; drag sideways to nest/un-nest), indent/outdent and move buttons on a toolbar above the keyboard.
- Google sign-in; invite-only access (`ALLOWED_EMAILS` may create notes, invitees can sign in to see what was shared).
- Per-note sharing by email with Owner / Can edit / Can view roles, enforced on the server.
- Live updates over WebSockets (Durable Object hub) with presence: who is viewing a note and which line they are editing.
- History per note with plain-language entries and undo; Recently deleted notes kept for 30 days.
- Offline support (service worker + local queue), installable on the iPhone home screen.
- Dependency-free build, local dev server, server test suite, and Cloudflare deploy from GitHub Actions (all settings kept as GitHub secrets).
