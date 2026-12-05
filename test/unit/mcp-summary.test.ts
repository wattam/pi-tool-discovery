import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { formatMcpSummaries, readMcpSummaries } from "../../mcp-summary.ts";
import { workspace, writeJson } from "../fixtures/pi-host.ts";

test("summarizes only enabled indirect agent servers with normalized, sorted exposures and short descriptions", (t) => {
    const paths = workspace(t);
    const cap = `${"x".repeat(249)}🧪`;
    const config = { mcpServers: {
        zebra: { exposure: "codemode-deferred", description: `  ${cap}discarded\r\nnext line` },
        lowercase: { description: 17, enabled: true },
        BETA_2: { exposure: "direct", description: "  direct with override  \rmore", toolExposure: {
            SECRET_TOOL_NAME: "codemode-deferred", X: "deferred", Y: "deferred", Z: "hidden", invalid: "other", W: "direct",
        } },
        "A-Server": {},
        Manual: { exposure: "codemode", description: "\r\n  short\u2029not summarized", toolExposure: [] },
        disabled: { enabled: false }, null_flag: { enabled: null }, wrong_flag: { enabled: "true" },
        "bad name": {}, "bad.dot": {}, not_record: [], null_record: null,
        direct_only: { exposure: "direct", toolExposure: { a: "hidden" } },
        hidden_only: { exposure: "hidden" }, invalid_default: { exposure: "bogus", toolExposure: { a: "deferred" } },
    } };
    Object.assign(config.mcpServers.BETA_2, {
        command: "SECRET_COMMAND", args: ["SECRET_ARG"], env: { A: "SECRET_ENV" }, instructions: "SECRET_INSTRUCTIONS",
        auth: { token: "SECRET_TOKEN" }, headers: { key: "SECRET_HEADER" }, url: "https://SECRET_URL.invalid",
    });
    writeFileSync(join(paths.agentDir, "mcp.json"), `\uFEFF${JSON.stringify(config)}`);
    writeJson(join(paths.cwd, ".pi", "mcp.json"), { mcpServers: { project: { description: "PROJECT_ONLY_CANARY" } } });
    const summaries = readMcpSummaries(paths.agentDir);
    assert.deepEqual(summaries, [
        { name: "A-Server", exposure: "codemode", overrides: [], description: "" },
        { name: "BETA_2", exposure: "direct", overrides: ["codemode", "deferred", "direct", "hidden"], description: "direct with override" },
        { name: "Manual", exposure: "codemode", overrides: [], description: "short" },
        { name: "lowercase", exposure: "codemode", overrides: [], description: "" },
        { name: "zebra", exposure: "codemode", overrides: [], description: cap },
    ]);
    assert.equal(formatMcpSummaries(summaries), [
        "MCP servers:", "- A-Server (default: codemode)", "- BETA_2 (default: direct; overrides: codemode, deferred, direct, hidden): direct with override",
        "- Manual (default: codemode): short", "- lowercase (default: codemode)", `- zebra (default: codemode): ${cap}`,
    ].join("\n"));
});

test("treats missing, unreadable, or malformed optional metadata as an empty summary", (t) => {
    const paths = workspace(t);
    const path = join(paths.agentDir, "mcp.json");
    assert.deepEqual(readMcpSummaries(paths.agentDir), []);
    mkdirSync(path);
    assert.deepEqual(readMcpSummaries(paths.agentDir), []);
    rmSync(path, { recursive: true });
    for (const value of ["not JSON", "null", "{}", '{"mcpServers":[]}', '{"mcpServers":"not a record"}']) {
        writeFileSync(path, value);
        assert.deepEqual(readMcpSummaries(paths.agentDir), [], value);
    }
    assert.equal(formatMcpSummaries(readMcpSummaries(paths.agentDir)), "");
});
