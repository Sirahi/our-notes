# Our Notes

A notes and checklist app for you and the people you invite. It runs in the browser: add it to your iPhone home screen and it opens like an app. It's hosted on Cloudflare's free plan and uses no npm packages. You only need Node, plus the files in this folder.

- **Nested checkboxes and bullets.** Drag the ≡ handle to reorder an item; its sub-items move with it. Drag sideways to nest or un-nest, or drop it onto the middle of a folded item to put it inside.
- **Sign in with Google.** Every note starts private. Invite people by Gmail address as **Can edit** or **Can view**.
- **Live updates.** Changes show on the other phone in well under a second. You also see who has the note open and which line they're typing in.
- **Undo and Redo.** Buttons at the top of every note (or Ctrl+Z / Ctrl+Shift+Z). Each of you has your own undo history per note, and undo never overwrites what the other person changed since. **History** (in the ⋯ menu) shows who added, checked, edited or deleted what; undone changes stay listed, greyed out. Deleted notes go to **Recently deleted** for 30 days.
- **Works offline.** Changes are kept on the phone and sync when you're back online.

## Files

| File | What it is |
|---|---|
| `src/worker.js` | Server: Google sign-in, permissions, sync, history, the live-update hub |
| `src/public/` | The app itself (HTML, CSS, JS, icons, offline support) |
| `build.mjs` | Packs everything into `dist/worker.js` |
| `deploy.mjs` | Uploads to Cloudflare through its API |
| `dev-server.mjs` | Runs the whole app on your PC for testing, live updates included |

## Try it locally

```powershell
node dev-server.mjs                  # this PC only: http://localhost:8787
node dev-server.mjs --host 0.0.0.0   # also reachable from your phone on the same Wi-Fi
```

Local mode skips Google. Sign in by typing `me@example.com` or `wife@example.com`. To test sharing, use a normal window and a private window. Local data lives in the `.dev/` folder; delete that folder to start fresh.

## Deploy

Deploys run on GitHub (**Actions → Release**). All settings live in the repo's `production` environment secrets: **Settings → Environments → production → Add environment secret**.

### 1. Cloudflare token (5 min)

1. In the Cloudflare dashboard, open **Workers & Pages** once so your `*.workers.dev` name gets set up.
2. Create an API token: **API Tokens → Create Token → Start from scratch**.
   - **Permissions:** Workers Scripts → Edit, and D1 → Edit. Nothing else.
   - **Resources:** your account.
   - **No IP filter**, because GitHub's machines change IP.
   - **Expiry:** about a year. Set a reminder to replace it.
3. Add these GitHub secrets:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`. It's in the dashboard URL (`dash.cloudflare.com/<account id>/...`) or under **Account details**.
   - `ALLOWED_EMAILS`: the Gmail addresses that may create notes, e.g. `you@gmail.com,wife@gmail.com`
4. Run **Actions → Release → Run workflow** with tag `v1.0.0`, or push the tag. The deploy log prints the app URL and the Google **redirect URI**, e.g. `https://our-notes.<you>.workers.dev/auth/google/callback`.

### 2. Google sign-in (10 min, one time)

1. Go to https://console.cloud.google.com and create a project, for example "Our Notes".
2. Open **APIs & Services → OAuth consent screen** (also called **Google Auth Platform**):
   - **App name:** Our Notes. **User type:** External. Add your email where it asks for contact details.
   - **Audience:** add your and your wife's Gmail addresses as **test users**. While the app is in Testing mode, only test users can sign in, which is an extra lock. If you later invite friends, add them here too, or click **Publish app**. The app only asks for name and email, so Google doesn't need to review it.
3. Open **Credentials → Create credentials → OAuth client ID → Web application**. Under **Authorized redirect URIs**, paste the redirect URI from the deploy log. Create it.
4. Add the **Client ID** and **Client secret** as GitHub secrets `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
5. Run **Actions → Release → Run workflow** again with the same tag. Then open the app URL.

### Releasing updates

Move your notes from `[Unreleased]` in `CHANGELOG.md` into a new `## [x.y.z] - date` heading (the app's footer shows this number), then:

```powershell
git tag v1.0.1
git push origin v1.0.1
```

GitHub builds the app, runs the server tests, creates a release, and deploys. Every deploy also re-applies the Google and email secrets, so to change those, edit the GitHub secret and deploy again.

Every push and pull request runs the tests. Pull requests must update `CHANGELOG.md`. Run the tests yourself with `node tests/api.test.mjs`.

**Deploying from your PC** also works, but isn't needed: set `$env:CLOUDFLARE_API_TOKEN` and run `node deploy.mjs`. It asks for the Google settings on the first run. `node deploy.mjs --setup` changes them.

### 3. Put it on the iPhones

Open the URL in **Safari**, sign in with Google, then tap **Share → Add to Home Screen**.

## Using it

- **Enter** adds a new item. On an empty sub-item, Enter moves it out a level. Press it again and the checkbox goes away.
- **Toolbar above the keyboard:** checkbox, bullet, text, outdent, indent, move up, move down, delete.
- **Backspace** at the start of an item joins it with the item above.
- Tap the ▾ arrow to fold an item's sub-items. Checking or unchecking a parent does the same to everything under it. A parent checks itself when all its checkbox children are checked, and unchecks when one of them is unchecked.
- **Pasting** several lines makes one item per line. It understands `- [ ]`, `- [x]`, `-` and indentation.
- **The pill at the top of a note** (Private / Shared) opens sharing. From there you can invite people, change them between edit and view, or remove them.
- **↶ ↷ in the top bar** undo and redo your changes to the note.
- **The ⋯ menu:** pin, **History**, expand/collapse all, uncheck all, delete checked items, delete note (or leave note, if it isn't yours).
- **Your avatar** (top right of the list) has **Recently deleted**, sign out, and sign out on all devices.
- **On a laptop:** Tab / Shift+Tab indents and outdents, Alt+↑ / Alt+↓ moves items, Ctrl+Enter checks an item.

## Who can do what

| | Owner | Can edit | Can view |
|---|---|---|---|
| See the note live | ✓ | ✓ | ✓ |
| Add, edit, check, move, delete items | ✓ | ✓ | |
| Rename the note, undo/redo their own changes | ✓ | ✓ | |
| Invite, change roles, remove people | ✓ | | |
| Delete or restore the note | ✓ | | |

Only emails on your allowed list can create notes. People you invite can sign in, but they only see what was shared with them. The server enforces all of this, not just the screen.

## Security

- **Sign-in is Google only.** The app never handles passwords. Your session is a random token in a cookie that page scripts can't read. The database stores only a scrambled (hashed) copy of it. Sessions last 60 days from last use. "Sign out on all devices" ends every session at once.
- **Other websites can't act as you.** The server rejects requests and live connections that don't come from the app's own address.
- **Notes can't run code.** Text is always shown as plain text, and the page blocks scripts from anywhere else. There are no third-party libraries.
- **Abuse:** sign-in attempts cost no database writes until they succeed. People who aren't on your list can't create notes.
- **Limits worth knowing:**
  - Notes are stored readable in your Cloudflare database, not end-to-end encrypted. Anyone who gets into your Cloudflare account can read them, so turn on 2FA there.
  - Someone could spam the public URL to use up the free daily request limit. Your data would be safe, but the app would stop until the next day.
  - Don't store passwords or bank details in it.
