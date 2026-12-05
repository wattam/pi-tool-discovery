# Pi Tool Discovery

Find relevant unloaded tools without sending their schemas to the model. Load only the exact names you select.

- `find_tools({ query, limit? })` returns exact names and short descriptions. The query and candidate metadata go to OpenRouter. Do not put secrets or private conversation history in the query.
- `load_tools({ names })` reports which names were loaded, already loaded, or unavailable. It does not run the tools.

## Requirements

- Pi 1.8.0. Recheck compatibility before using a newer release.
- An OpenRouter account and a classifier model available in Pi.

## Install

Once the repository is public:

```sh
pi install git:github.com/Wattam/pi-tool-discovery
```

To install from a checkout, run `pi install /path/to/pi-tool-discovery`. If the checkout is already under the agent's `extensions/` directory, Pi discovers it automatically. Do not install a second copy.

Set `decisionModel` in the agent's `settings.json` to the OpenRouter classifier's model ID. Run `/login openrouter` and `/reload` in Pi. Without a valid model, credentials, or compatible codemode renderers, the extension registers neither tool.

## Pi 1.8.0 workarounds — 2026-12-05

- **Late declaration hiding.** Pi applies other tools' `hiddenDeclarations` after `context_with_system`. The extension leaves native `tool_search`, its guidance, and its replay deltas intact even when the discovery pair is visible. Keep `tool_search` active as a fallback. Add `+tool_search` to `defaultTools` if needed. The extension does not activate or unhide it.
- **Codemode name collisions.** Pi gives the first callable tool a shared script key. For example, `find-tools` and `find_tools` both claim `tools.find_tools`. With built-in `codemode` active, a collision pauses paired presentation, removes ambiguous script listings and call notes, and adds a warning to its description. In `on` mode, use the direct tool declarations. In `only` mode, use native `tool_search` if it is active. Rename the conflicting tool or restart Pi with an exclusion such as `--exclude-tools find-tools` to restore normal paired presentation.

The sandbox and its discovery helpers keep Pi's alias behavior. Do not use an ambiguous key, including `tools["find_tools"]` when both `find_tools` and `find-tools` are callable. Recheck both limitations after a Pi upgrade.

## Development

Use Node.js 26 and Pi 1.8.0. Run from the repository root:

```sh
npm ci
npm run link:host
npm run typecheck
npm test
```

For a checkout outside the managed Pi `extensions/` directory, set `PI_HOST_NODE_MODULES` to the Pi release's `node_modules` directory before linking. Run `npm run link:host` again after `npm ci`, which replaces `node_modules`. Pi supplies these peer packages at runtime; the links are only for local checks.

The suite uses fake providers and local MCP fixtures. It needs no OpenRouter credentials. Run `npm run test:unit` or `npm run test:integration` to select a suite.

## License

[MIT](LICENSE).
