# Pi Tool Discovery

Find relevant unloaded tools without sending their schemas to the model. Load only the exact names you select.

- `find_tools({ query, limit? })` returns exact names and short descriptions. The query and candidate metadata go to OpenRouter. Do not put secrets or private conversation history in the query.
- `load_tools({ names })` reports which names were loaded, already loaded, or unavailable. It does not run the tools.

## Requirements

- Pi 1.10.0. Recheck compatibility before using a newer release.
- An OpenRouter account and a classifier model available in Pi.

## Install

Once the repository is public:

```sh
pi install git:github.com/Wattam/pi-tool-discovery
```

To install from a checkout, run `pi install /path/to/pi-tool-discovery`. If the checkout is already under the agent's `extensions/` directory, Pi discovers it automatically. Do not install a second copy.

Set `decisionModel` in the agent's `settings.json` to the OpenRouter classifier's model ID. Run `/login openrouter` and `/reload` in Pi. Without a valid model, credentials, or compatible codemode renderers, the extension registers neither tool.

## Presentation

While both tools are active, the extension edits each request. It does not change the session transcript.

- The built-in `codemode` description loses its `api()` lookup line. With `codemode.mode` `on`, it also loses its reference to the `codemode` section.
- The built-in `tool_search` description loses its MCP paragraph.
- The `codemode` prompt section lists no `codemode` or `deferred` tools, no namespaces of such tools, and no namespaces still connecting. `find_tools` waits for connecting MCP servers. With `codemode.mode` `on`, the section is removed. With `only`, it lists the active `direct` tools with their declarations, including `find_tools` and `load_tools`, and its namespace heading does not mention `api()`.
- The `mcp_servers` section is removed. The guidance for `load_tools` and an `MCP servers:` list read from the agent's `mcp.json` follow the `find_tools` description. MCP tools in the `codemode` section lose their namespaces, so that list is the only mention of MCP servers.

The sandbox keeps `api()`, `ALL_TOOLS`, `searchTools()`, `describeTool()`, and `describeNamespace()`.

## Pi 1.9.0 workarounds — 2026-12-09

- **Late declaration hiding.** Pi applies other tools' `hiddenDeclarations` after `context_with_system`. The extension keeps native `tool_search` declared, with its guidance and replay deltas, even when the discovery pair is visible. Only the MCP paragraph of its description is removed, so a pair hidden this late leaves no MCP guidance. Keep `tool_search` active as a fallback. Add `+tool_search` to `defaultTools` if needed. The extension does not activate or unhide it.
- **Codemode name collisions.** Pi gives the first callable tool a shared script key. For example, `find-tools` and `find_tools` both claim `tools.find_tools`. With built-in `codemode` active, a collision pauses paired presentation, removes ambiguous script listings and call notes, and adds a warning to its description. In `on` mode, use the direct tool declarations. In `only` mode, use native `tool_search` if it is active. Rename the conflicting tool or restart Pi with an exclusion such as `--exclude-tools find-tools` to restore normal paired presentation.

The sandbox and its discovery helpers keep Pi's alias behavior. Do not use an ambiguous key, including `tools["find_tools"]` when both `find_tools` and `find-tools` are callable. Both limitations remain in Pi 1.10.0. Recheck them after a Pi upgrade.

## Development

Use Node.js 26 and Pi 1.10.0. Run from the repository root:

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
