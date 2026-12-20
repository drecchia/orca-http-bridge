# Publishing Guide (Agent Runbook)

This document is the checklist for releasing `orca-http-bridge` from `github.com/drecchia/orca-http-bridge` and for getting it listed in the **Orca Community Plugins** directory (`https://orca.dev/plugins`). For how users install the plugin, see [README.md → Orca plugin](./README.md#orca-plugin).

> **Not listed yet.** The repository is private today. The directory only looks at public repositories (`https://orca.dev/plugins/add`). Making it public, adding the `orca-plugin` topic and pushing the first tag are owner decisions; nothing in CI does them.

> **Note on Official vs. Community Catalogs**
> - `stablyai/orca-plugins` only accepts first-party plugins maintained by Stably.
> - Third-party plugins are published via public GitHub repositories and automatically indexed into `https://orca.dev/plugins`. There is no form and no queue.

What the directory needs (`https://orca.dev/plugins/add`, "What gets a plugin left out"):
- a **public**, non-fork, non-archived GitHub repository with `orca-plugin.json` (manifest format 2) at the root;
- a **license**: `"license"` in `orca-plugin.json` or a `LICENSE` file GitHub detects (both are here: MIT);
- `"publisher"` equal to the repository owner (`drecchia`), not a reserved name;
- the `orca-plugin` **topic**;
- a **`vX.Y.Z` tag**. The directory lists the newest one, pinned to its commit and file hash. Pushes without a new tag change nothing;
- no binary files (executables, native modules, archives, symlinks, TTF/OTF fonts); images are fine.

---

## 1. Pre-Publish Audit (Privacy & Git History)

Before making the repository public, verify:

1. **Git author / committer identity**:
   - Check `git log --format="%h %an <%ae> | %cn <%ce> | %s"`.
   - Ensure no corporate email or unwanted personal identity appears in commit history. If needed, update local git identity (`git config user.name` / `git config user.email`) and rewrite history before going public.
2. **No secrets or personal data in files**:
   - Confirm no link tokens, `users.json`, `settings.json`, audio/transcription API keys, real bot IDs or private local filesystem paths exist in any tracked file. `settings.example.json` holds placeholders only.
   - Verify `.gitignore` still excludes `node_modules/`, `.orca/`, `settings.json`, `users.json`, `data/`, `.env` and `*.log`.
   - CI scans the whole history with gitleaks (see [3. Local Validation & Checks](#3-local-validation--checks)).

---

## 2. Manifest (`orca-plugin.json`)

Fields the directory relies on. Do not change them for a release:
- `"manifestVersion": 2`
- `"id": "http-bridge"`
- `"repository"`, `"homepage"`: `https://github.com/drecchia/orca-http-bridge`
- `"license": "MIT"` (matching `./LICENSE`)
- `"execution": "trusted-worker"`
- `"engines": { "orca": ">=1.4.248" }`
- Minimal capabilities: `storage:own`, `secrets:own`, `workspace:read`

Still missing before a listing (owner decision):
- `"publisher": "drecchia"`: the directory leaves out a plugin whose `publisher` differs from the repository owner.
- Optional: `"author"`, `"icon"` (256×256 static PNG), `cover` (16:10, at least `800x500`) and up to 6 `screenshots` (at least `1280x800`), each with `alt`.

For each release:

1. **Version**: do not bump `"version"` by hand; release-please does it in `orca-plugin.json` and `package.json` (see [4. Release on GitHub](#4-release-on-github)). The Git tag is `v<version>` (e.g. `"version": "1.2.3"` → tag `v1.2.3`). Once a version is listed, its commit and `contentHash` are permanent; a moved tag does not replace it.

---

## 3. Local Validation & Checks

Run the tests and the Orca CLI checks from the repository root and confirm every command succeeds (exit code `0`). On Linux, use `orca-ide` instead of `orca` here and in every command below (plain `orca` is usually the GNOME screen reader).

```sh
npm test                              # node --test "tests/*.test.ts", no Orca needed
orca plugin validate . --json
orca plugin test . --json             # tests/ plus the worker/panel tests on orca/testing
orca plugin check . --json
orca plugin release-entry . --json
```

Then type-check `src/`, `scripts/` and `tests/` (it needs Node and npm; it fetches TypeScript and `@types/node` into a temp folder, and writes the Orca typings into `.orca/types`). On Linux, prefix it with `ORCA=orca-ide`. It also runs in Git Bash on Windows:

```sh
.github/scripts/typecheck.sh
```

CI (`.github/workflows/ci.yml`) installs the Orca CLI (`orca-ide` `.deb`, `.github/actions/setup-orca`) and runs the unit tests (`npm test` and `orca-ide plugin test . --json`), this typecheck and a gitleaks scan of the whole history on every PR and every push to `main`. The vendored `public/vendor/*.min.js` is allowed in `.gitleaks.toml` (minified names look like keys). A PR that changes `src/` also needs a change in `README.md`, `PUBLISHING.md` or `docs/`, or the `sem-doc` label (`.github/workflows/doc-check.yml`).

---

## 4. Release on GitHub

The repository is `https://github.com/drecchia/orca-http-bridge` (remote `origin`).

Releases come from [release-please](https://github.com/googleapis/release-please) (`.github/workflows/release.yml`), from the [Conventional Commits](https://www.conventionalcommits.org/) on `main`: `fix:` bumps the patch, `feat:` the minor, and a breaking change (`feat!:`) also only the minor while the version is `0.x`. `ci:`, `docs:`, `chore:`, `test:` and `refactor:` alone do not make a release. Commits up to `f6c0626` (before release-please) are not read (`bootstrap-sha`).

1. After CI passes on `main`, release-please opens or updates the release PR `chore(main): release X.Y.Z`. It changes `"version"` in `orca-plugin.json`, `package.json`, `.release-please-manifest.json` and `CHANGELOG.md`. CI does not run on that PR: GitHub starts no workflows for a PR made with `GITHUB_TOKEN`. Its code is `main`, which CI already tested.
   - The repository setting **Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests"** must be on, or release-please cannot open the PR.
2. Merge the release PR. Once CI passes on that merge, release-please creates the tag `vX.Y.Z` and its GitHub Release. `orca plugin install drecchia/orca-http-bridge` (no version) now installs this tag, because Orca picks the newest `vX.Y.Z` tag.
3. The release check (`.github/workflows/release-check.yml`) then checks that the tag matches `"version"` in `orca-plugin.json` and `package.json` and runs the tests on the tag. A failure there means the tag is already public: fix it on `main` and release the next version.
4. To be listed, the repository must be public and have the `orca-plugin` topic, once:
   ```sh
   gh repo edit drecchia/orca-http-bridge --visibility public --accept-visibility-change-consequences
   gh repo edit drecchia/orca-http-bridge --add-topic orca-plugin
   ```
5. Test the install from the tag. If this folder is loaded as a development plugin, run `orca plugin dev unload .` first. A dev folder overrides an install with the same key.
   ```sh
   orca plugin install drecchia/orca-http-bridge@vX.Y.Z
   ```
   A new version that asks for new access stops with `approval_required` (exit code `3`). Check the listed access, publisher and repository, then run the printed `--approve <fingerprint>` command.
6. Check the listing status (usually updates within an hour): `https://orca.dev/plugins/drecchia/orca-http-bridge`. It says what to fix if the plugin is left out. Once listed, `orca plugin install drecchia.http-bridge` works too.

---

## 5. Optional: Claude Code on issues and PRs

`.github/workflows/claude.yml` answers `@claude` mentions. It needs the `CLAUDE_CODE_OAUTH_TOKEN` repository secret (`claude setup-token`) and the Claude GitHub App. Without the secret the job skips all its steps.
