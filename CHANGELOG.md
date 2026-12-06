# Changelog

All notable changes to this project are documented in this file.

The format is based on Keep a Changelog.

## [Unreleased]

## [1.0.3] - 2026-12-06

### Changed
- Undo and Redo now work like two stacks, shared by everyone on a note. **Undo** reverses the newest change still in effect, and **Redo** puts back the most recently undone one. Making a new change clears Redo. Undoing no longer adds its own entry to the top of History: the undone change is shown greyed out and crossed through instead. Changes saved together, such as ticking an item that also ticks its parent, undo and redo as one step.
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
