# Our Notes

A notes and checklist app for you and the people you invite. It runs in the browser: add it to your iPhone home screen and it opens like an app. It's hosted on Cloudflare's free plan and uses no npm packages. You only need Node, plus the files in this folder.

- **Nested checkboxes and bullets.** Drag the ≡ handle to reorder an item; its sub-items move with it. Drag sideways to nest or un-nest.
- **Sign in with Google.** Every note starts private. Invite people by Gmail address as **Can edit** or **Can view**.
- **Live updates.** Changes show on the other phone in well under a second. You also see who has the note open and which line they're typing in.
- **History.** You see who added, checked, edited or deleted what, and each change has an **Undo** button. Deleted notes go to **Recently deleted** for 30 days.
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

### 1. Cloudflare (5 min)

1. Make a free account at https://dash.cloudflare.com. Open **Workers & Pages** once so your `*.workers.dev` name gets set up.
   - For full isolation, use an account that only holds this app. A Cloudflare token works across every app in its account.
2. Create an API token: **My Profile → API Tokens → Create Token → "Edit Cloudflare Workers"** template. Add **Account → D1 → Edit**. Under **Client IP Address Filtering**, add your home IP, and set an expiry date.
3. Run:

   ```powershell
   $env:CLOUDFLARE_API_TOKEN = "paste-token-here"
   node deploy.mjs
   ```

   It uploads the app and prints a **redirect URI** like `https://our-notes.<you>.workers.dev/auth/google/callback`. Keep that window open.

### 2. Google sign-in (10 min, one time)

1. Go to https://console.cloud.google.com and create a project, for example "Our Notes".
2. Open **APIs & Services → OAuth consent screen** (also called **Google Auth Platform**):
   - **App name:** Our Notes. **User type:** External. Add your email where it asks for contact details.
   - **Audience:** add your and your wife's Gmail addresses as **test users**. While the app is in Testing mode, only test users can sign in, which is an extra lock. If you later invite friends, add them here too, or click **Publish app**. The app only asks for name and email, so Google doesn't need to review it.
3. Open **Credentials → Create credentials → OAuth client ID → Web application**. Under **Authorized redirect URIs**, paste the redirect URI that deploy printed. Create it.
4. Paste the **Client ID** and **Client secret** into the deploy window. Then enter the Gmail addresses that may create notes, e.g. `you@gmail.com, wife@gmail.com`.

Done. Open the printed URL.

- To update the app later: `node deploy.mjs`.
- To change Google keys or the allowed emails: `node deploy.mjs --setup`.
- When you're not deploying, delete the API token in the Cloudflare dashboard.

### Automatic deploys from GitHub

Do the first deploy from your PC (steps 1 and 2), because it needs answers typed in. After that, GitHub can deploy for you:

1. In the GitHub repo, go to **Settings → Environments → production → Add environment secret** and add:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`, which is shown on the right side of the Cloudflare dashboard's Workers & Pages page
2. To release: add your notes under `[Unreleased]` in `CHANGELOG.md`, then:

   ```powershell
   git tag v1.0.1
   git push origin v1.0.1
   ```

   GitHub builds the app, runs the server tests, creates a release, and deploys. You can also run **Actions → Release → Run workflow** with an existing tag.

Every push and pull request also runs the tests. Pull requests must update `CHANGELOG.md`.

The token in GitHub is permanent, and GitHub's machines have changing IP addresses, so you can't lock the token to your home IP. Keep it in a Cloudflare account that holds only this app, with just Workers Scripts and D1 edit rights.

Run the tests yourself with `node tests/api.test.mjs`.

### 3. Put it on the iPhones

Open the URL in **Safari**, sign in with Google, then tap **Share → Add to Home Screen**.

## Using it

- **Enter** adds a new item. On an empty sub-item, Enter moves it out a level. Press it again and the checkbox goes away.
- **Toolbar above the keyboard:** checkbox, bullet, text, outdent, indent, move up, move down, delete.
- **Backspace** at the start of an item joins it with the item above.
- Tap the ▾ arrow to fold an item's sub-items. Checking a parent also checks everything under it.
- **Pasting** several lines makes one item per line. It understands `- [ ]`, `- [x]`, `-` and indentation.
- **The pill at the top of a note** (Private / Shared) opens sharing. From there you can invite people, change them between edit and view, or remove them.
- **The ⋯ menu:** pin, **History**, expand/collapse all, uncheck all, delete checked items, delete note (or leave note, if it isn't yours).
- **Your avatar** (top right of the list) has **Recently deleted**, sign out, and sign out on all devices.
- **On a laptop:** Tab / Shift+Tab indents and outdents, Alt+↑ / Alt+↓ moves items, Ctrl+Enter checks an item.

## Who can do what

| | Owner | Can edit | Can view |
|---|---|---|---|
| See the note live | ✓ | ✓ | ✓ |
| Add, edit, check, move, delete items | ✓ | ✓ | |
| Rename the note, undo changes | ✓ | ✓ | |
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
