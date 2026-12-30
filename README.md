# Looma Official Plugins

Official first-party plugins for [Looma](https://github.com/Jasper-Zou/Looma), built 100% on the public `@looma/plugin-sdk` contract and distributed through the [Looma Plugin Registry](https://github.com/Jasper-Zou/looma-registry).

> [Looma](https://github.com/Jasper-Zou/Looma) 官方第一方插件源码与发版仓库，全部基于公开插件 SDK 构建，可在 Looma 内置「插件市场」(`Ctrl+Shift+M`) 中经 SHA-256 校验免重启安装。

## Plugins

| Plugin ID | Name | Description | Capabilities |
| :--- | :--- | :--- | :--- |
| `official.split-scroll-sync` | 分屏精准同步滚动与定位 | Strict source-line piecewise-linear bidirectional split scroll sync, independent click-to-locate toggle, and smart outline routing | `ui.slot`, `style.tokens` |

## Local Packaging

```bash
node scripts/pack-plugin.mjs official-split-scroll-sync dist
```

Produces deterministic `.zip` archives with `.sha256` checksums ready for GitHub Releases and `looma-registry`.

## License

MIT
