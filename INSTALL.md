# Installation Runbook (`@shuind/dsh-codex-connect`)

Install `@shuind/dsh-codex-connect` into one requested DeepSeek Harness (DSH) profile without changing its current default model, search route, global configuration, or OAuth state.

Codex Connect `0.2.17` requires **DeepSeek Harness `0.4.0-rc.1`–`0.4.0-rc.2`** and **Node.js `^24.22.3 || >=26.13.1`**. Keep Codex Connect `0.2.15` on DSH `0.3.0-rc.1`–`0.3.0-rc.5`.

> **Mutual exclusion**: `@shuind/dsh-codex-connect` registers the same `openai-codex` provider (`id: llm-openai-codex`) as the unscoped upstream `dsh-codex-connect` and legacy `dsh-codex`. Do not install them side-by-side in the same profile.

## Safety requirements

- Never read, print, copy, move, or modify `~/.codex/auth.json`.
- Never print or inspect `$DSH_HOME/.openai-codex-auth.json`; `doctor` inspects pathname metadata only.
- Never commit OAuth URLs, codes, tokens, account identifiers, or generated profile state to Git.
- Preserve every unrelated profile dependency and patch row.
- Do not start login unless the user explicitly asks to authenticate.

## Web profile installation

1. Check the installed DSH version first (`dsh --version`) and verify it is `0.4.0-rc.1` or `0.4.0-rc.2`.
2. Install from npm into the requested profile (replace `web` if targeting another profile):

   ```sh
   dsh plugin --profile web add @shuind/dsh-codex-connect
   ```

   To pin a specific version, pass `@shuind/dsh-codex-connect@<version>`.
   For offline installation, download the release `.tgz` from [GitHub Releases](https://github.com/shuind/dsh-codex-connect/releases) and install by absolute path:

   ```sh
   dsh plugin --profile web add file:/absolute/path/to/shuind-dsh-codex-connect-<version>.tgz
   ```

3. Compose and verify the installed profile without starting the server:

   ```sh
   dsh web --help
   dsh --profile web --dump-config
   ```

   Confirm there is exactly one `llm-openai-codex` row loading `@shuind/dsh-codex-connect`, and confirm `agent-default-model` and `web.searchProvider` are unchanged.

4. For package-manager-free diagnostics, invoke the installed binary directly with the target `DSH_HOME` and host install anchor:

   ```sh
   node /absolute/profile/node_modules/@shuind/dsh-codex-connect/lib/bin.js doctor --json \
     --install-anchor /absolute/dsh/node_modules/@deepseek-ai/dsh/package.json
   ```

5. If the user explicitly requests login, open **Settings → Models → Openai-Codex → Authorize** (or **Settings → Plugins → Codex Connect**), or run `dsh-codex-connect login` on the host machine.

## Official Desktop installation

Desktop owns a separate `desktop` profile and its bundled runtime; a Web installation does not enable the plugin in Desktop. Do not replace Desktop's runtime or copy a Web profile over it.

- **Recommended (UI)**: Open **Settings → Plugins / Plugin Market**, search for `@shuind/dsh-codex-connect` (or enter `@shuind/dsh-codex-connect` in **Add plugin**), install, and restart Desktop.
- **Bundled CLI (macOS example)**: Quit Desktop fully before CLI package operations, then run:

  ```sh
  "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" --version
  "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add @shuind/dsh-codex-connect
  ```

  Reopen Desktop after installing and verify the bundle is active on the **Plugins** page.

- **Offline `.tgz`**: Download the `.tgz` from [GitHub Releases](https://github.com/shuind/dsh-codex-connect/releases) and enter its absolute path in **Plugins → Add plugin** (or pass `file:/absolute/path/to/shuind-dsh-codex-connect-<version>.tgz` to the bundled CLI), then restart Desktop.
- **pnpm 11 `ERR_PNPM_IGNORED_BUILDS` workaround** *(only for legacy `<= 0.2.3`; `0.2.4+` removed the `pi-ai` / `@google/genai` / `protobufjs` transitive tree)*: If an optional transitive dependency build script blocks activation in the Desktop profile, explicitly decline it in that profile's `pnpm-workspace.yaml` (preserving all other keys) and retry installation:

  ```yaml
  allowBuilds:
    '@google/genai': false
    protobufjs: false
  ```

## Remote browser access

The default Web OAuth boundary is loopback-only. When DSH runs on one host and you open it from another trusted-network device via IP or hostname, allow the exact browser origin (`http://` or `https://` with port, no path/query/fragment) on the DSH host:

```sh
dsh plugin --profile web exec dsh-codex-connect trust-origin http://192.168.1.20:3080
dsh plugin --profile web exec dsh-codex-connect trusted-origins
```

Use `untrust-origin <origin>` to revoke it. Never expose the route publicly, and never add `dsh-app://app` to the HTTP trusted-origin list.

## Optional configuration

Use **Settings → Plugins → Codex Connect** (or **Settings → Models → Openai-Codex**) for live edits. Optional capabilities (`enableSearch`, `enableImageGeneration`, `enableNativeCompaction`) all default to `false`.

If editing profile configuration directly, preserve all unrelated keys:

```yaml
- id: llm-openai-codex
  config:
    transport: auto # auto (WebSocket + SSE fallback) | websocket | sse
    enableSearch: false
    enableImageGeneration: false
    enableNativeCompaction: false
```

## Conflict handling and migration from unscoped `dsh-codex-connect`

`openai-codex` can have only one adapter. If you previously installed the unscoped `dsh-codex-connect` (or legacy `dsh-codex`):

1. Remove the conflicting package from the target profile before installing `@shuind/dsh-codex-connect`.
2. Uninstalling a plugin does not automatically remove saved rows from `cordis.patch.yml`. If the settings UI reports that plugin settings are unavailable for the profile, open that profile's `cordis.patch.yml` and change `name: dsh-codex-connect` under `id: llm-openai-codex` to `name: "@shuind/dsh-codex-connect"` (or delete that stale row), then restart DSH.
3. Do not delete OAuth credential files or unrelated providers during conflict cleanup.

## Update and removal

```sh
dsh plugin --profile web update @shuind/dsh-codex-connect
dsh plugin --profile web remove @shuind/dsh-codex-connect
```

Removing the package does not delete the separate OAuth credential file (`$DSH_HOME/.openai-codex-auth.json`). Run `dsh plugin --profile web exec dsh-codex-connect logout` only when the user explicitly requests removing saved credentials.
