# Looma Official Plugins · Cross-AI Guidelines (`AGENTS.md`)

> Companion first-party plugin repository for [Looma](https://github.com/Jasper-Zou/Looma).
> Central architecture memory & collaboration rules live in `../Looma/AGENTS.md`, `../Looma/docs/memory/MEMORY_MANUAL.md`, and `../Looma/docs/PLUGIN_AI_SPEC.md`.

## Repository Rules

1. **Zero-Build Native ESM**: Every plugin under `plugins/official-<slug>/` must run directly in Electron/browser ESM via `looma-plugin://` (no runtime `npm install`, no importing `@looma/kernel` or `electron`).
2. **Required Files**: Each plugin dir contains `manifest.json` (`id: "official.<slug>"`, `apiVersion: "^1.0.0"`, exact `capabilities`, `main`, optional `styles`), `index.js`, optional sibling ESM modules, `styles.css`, and `README.md`.
3. **Engineering Standards**:
   - Register ALL disposables in `ctx.subscriptions.add(...)` (RAII zero-leak cleanup).
   - Subscribe to `ctx.services.onDidChange(...)` for reloadable host services (e.g. `SplitScrollBridgeToken`).
   - Status bar widgets must memoize a `lastUiSig` string and update fixed DOM nodes (zero keystroke DOM churn).
   - Register full `zh-CN` & `en-US` messages via `ctx.i18n.registerLocale(...)` for commands, settings sections, fields, descriptions, and select options.
   - Always use `--looma-*` CSS variables (never hardcode light/dark hex colors).
4. **Testing & Deterministic Release**:
   - Run `node --test tests/*.test.mjs` before every commit.
   - Pack locally with `node scripts/pack-plugin.mjs official-<slug> dist` (delete temp output before committing).
   - Release ONLY via annotated tag `<slug>-v<X.Y.Z>` — `.github/workflows/release-plugin.yml` packs and uploads ONLY the matching plugin directory.
   - After GitHub Release finishes, verify exact asset `sha256` & `sizeBytes` from the live Release before updating `../looma-registry/registry.json`.
