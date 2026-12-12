import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { fakeMcp } from "../fixtures/mcp.ts";
import {
    API_LOOKUP, assertPayload, assertScriptValue, candidate, catalog, codemodeSection, description, eventually, LOAD_GUIDE, script, startPi, workspace, writeJson,
} from "../fixtures/pi-host.ts";

const METADATA_ONLY = ["MCP_CONNECTION_INSTRUCTIONS_CANARY", "MCP_ENV_CANARY", "command-canary", "MCP_URL_CANARY", "MCP_HEADER_CANARY", "MCP_TOKEN_CANARY", "override_canary"];

for (const mode of ["on", "only"] as const) {
    test(`shows the current agent MCP summary once in ${mode} mode without exposing connection details`, { timeout: 30_000 }, async (t) => {
        const paths = workspace(t);
        const server = fakeMcp(paths, "mixed-docs", { names: ["read", "direct_info"] });
        const external = fakeMcp(paths, "external", { names: ["external_info"] });
        const project = fakeMcp(paths, "project-only", { names: ["project_info"] });
        const mcpFile = join(paths.agentDir, "mcp.json");
        const old = "ORIGINAL MIXED DOCS SUMMARY";
        const fresh = "CURRENT MIXED DOCS SUMMARY";
        const metadata = {
            ...server.config, toolExposure: { direct_info: "direct", override_canary: "direct" },
        };
        const config = (exposure: string, description?: string, fields: Record<string, unknown> = {}) => {
            writeJson(mcpFile, { mcpServers: { "mixed-docs": { ...metadata, ...fields, exposure, description } } });
        };
        config("codemode", old);
        writeJson(join(paths.cwd, ".pi", "mcp.json"), { mcpServers: {
            project_only: { ...project.config, exposure: "direct", toolExposure: { absent_tool: "deferred" }, description: "PROJECT NAMESPACE PROSE" },
        } });
        const localProse = "LOCAL NAMESPACE WITH A SHARED ALIAS";
        const pi = await startPi(t, {
            paths, mode, mcp: true, projectTrusted: true,
            customTools: [{
                ...candidate("local_docs", "direct").definition,
                namespace: { name: "local_docs", aliases: ["mixed-docs"], description: localProse },
            }],
            beforeDiscovery(api) {
                api.registerMcpServer("external", {
                    ...external.config, exposure: "direct", toolExposure: { absent_tool: "deferred" }, description: "UNRELATED NAMESPACE PROSE",
                });
            },
        });
        const payload = { mcp__mixed_docs__read: "Read fixture read." };
        const request = () => pi.requests.at(-1)!;
        const pairedDescription = () => mode === "on" ? description(request(), "find_tools") : codemodeSection(request()) ?? "";
        const system = () => JSON.stringify(request().messages.filter((message) => message.role === "system"));
        const assertDiscovery = async () => {
            if (mode === "only") assertScriptValue(await pi.ask("codemode", script("await tools.find_tools({query:'read mixed-docs'})")), payload);
            else assertPayload(await pi.ask("find_tools", { query: "read mixed-docs" }), payload);
            const call = pi.classifierCalls.at(-1);
            assert.ok(call);
            assert.deepEqual(catalog(call.context).map(([, metadata]) => metadata), [{ name: "mcp__mixed_docs__read", description: "Read fixture read." }]);
            for (const canary of [...METADATA_ONLY, old, fresh]) assert.ok(!JSON.stringify(call.context).includes(canary), canary);
        };
        const assertSummary = (expected: string, prose: string) => {
            assert.ok(pairedDescription().includes(LOAD_GUIDE));
            assert.ok(pairedDescription().includes(expected), pairedDescription());
            assert.equal(system().split(prose).length - 1, 1);
            assert.doesNotMatch(system(), /mcp_servers/);
            assert.doesNotMatch(pairedDescription(), /- (project_only|external) \(default:/);
            assert.doesNotMatch(description(request(), "tool_search"), /\bMCP\b/);
            for (const canary of METADATA_ONLY) assert.ok(!system().includes(canary), canary);
        };
        await pi.ask();
        assertSummary(`- mixed-docs (default: codemode; overrides: direct): ${old}`, old);
        assert.ok(pi.api.getAllTools().some(({ name, exposure }) => name === "mcp__mixed_docs__read" && exposure === "deferred"));
        assertScriptValue(await pi.ask("codemode", script(`(await describeNamespace("mixed-docs")).description`)), old);
        if (mode === "only") {
            assert.doesNotMatch(pairedDescription(), /^- mcp__/m);
            for (const prose of ["UNRELATED NAMESPACE PROSE", "PROJECT NAMESPACE PROSE"]) assert.ok(!pairedDescription().includes(prose), prose);
            for (const name of ["mixed_docs__direct_info", "external__external_info", "project_only__project_info"]) {
                assert.match(pairedDescription(), new RegExp(`^### \`mcp__${name}\`$`, "m"));
            }
            assert.match(pairedDescription(), /^Namespaces of tools scripts can call; a namespace is not a tool:$/m);
            assert.ok(pairedDescription().includes(`\n- local_docs: ${localProse}\n`));
            assert.doesNotMatch(pairedDescription(), API_LOOKUP);
        }
        const active = pi.api.getActiveTools();
        pi.api.setActiveTools(active.filter((name) => name !== "find_tools"));
        await pi.ask();
        assert.ok(system().includes("mcp_servers"), "Pi presents its native section without the pair");
        assert.match(description(request(), "tool_search"), /For MCP tool discovery, always use `tool_search`/);
        pi.api.setActiveTools(active);

        // Change only the summary file. Pi continues using the running stdio connection.
        config("deferred", fresh, { url: "http://127.0.0.1:1/MCP_URL_CANARY", headers: { MCP_HEADER_CANARY: "MCP_TOKEN_CANARY" } });
        await pi.ask();
        assertSummary(`- mixed-docs (default: deferred; overrides: direct): ${fresh}`, fresh);
        assert.ok(!system().includes(old));
        await assertDiscovery();
        assertSummary(`- mixed-docs (default: deferred; overrides: direct): ${fresh}`, fresh);

        config("deferred");
        await pi.ask();
        assert.ok(pairedDescription().includes("- mixed-docs (default: deferred; overrides: direct)"));
        assert.ok(!system().includes(old) && !system().includes(fresh));
        rmSync(mcpFile);
        await assertDiscovery();
        assert.ok(!system().includes(old) && !system().includes(fresh));
        assert.ok(!pairedDescription().includes("MCP servers:"));
        if (mode === "only") assert.ok(!pairedDescription().includes("UNRELATED NAMESPACE PROSE"));
        assert.equal(pi.classifierCalls.length, 2);
        assert.deepEqual(server.methods().filter((method) => method === "initialize" || method === "tools/call"), ["initialize"]);
    });
}

for (const viaScript of [false, true]) {
    test(`Pi waits for indirect MCP registration at ${viaScript ? "nested" : "direct"} search time, not at startup or first provider request`, { timeout: 20_000 }, async (t) => {
        const paths = workspace(t);
        const notes = fakeMcp(paths, "slow-notes", { held: true });
        const docs = fakeMcp(paths, "slow-docs", { held: true });
        writeJson(join(paths.agentDir, "mcp.json"), { mcpServers: {
            "slow-notes": { ...notes.config, exposure: "codemode" }, "slow-docs": { ...docs.config, exposure: "deferred" },
        } });
        const pi = await startPi(t, { paths, mcp: true, mode: viaScript ? "only" : "on" });
        assert.deepEqual(pi.api.getAllTools().filter(({ name }) => name.startsWith("mcp__")), []);
        // The script names no MCP namespace. The nested find_tools call is what waits for the servers.
        const pending = viaScript
            ? pi.ask("codemode", script("await tools.find_tools({query:'read notes and docs'})"))
            : pi.ask("find_tools", { query: "read notes and docs" });
        try {
            await eventually(() => pi.requests.length > 0);
            await eventually(() => notes.methods().includes("initialize") && docs.methods().includes("initialize"));
            assert.deepEqual(pi.classifierCalls, []);
            if (viaScript) {
                const section = codemodeSection(pi.requests[0]) ?? "";
                assert.ok(section.includes(LOAD_GUIDE), section);
                assert.doesNotMatch(section, /slow_(notes|docs)|connecting/);
            }
            notes.release();
            await eventually(() => pi.api.getAllTools().some(({ name }) => name === "mcp__slow_notes__read"));
            assert.deepEqual(pi.classifierCalls, []);
        } finally {
            notes.release();
            docs.release();
        }
        const expected = { mcp__slow_notes__read: "Read fixture read.", mcp__slow_docs__read: "Read fixture read." };
        if (viaScript) assertScriptValue(await pending, expected);
        else assertPayload(await pending, expected);
        assert.equal(pi.classifierCalls.length, 1);
        assert.equal(pi.setters.mock.callCount(), 0);
        for (const server of [notes, docs]) assert.ok(!server.methods().includes("tools/call"));
    });
}

for (const mode of ["on", "only"] as const) {
    test(`lists a connecting MCP namespace in the collision section in ${mode} mode`, { timeout: 20_000 }, async (t) => {
        const paths = workspace(t);
        const notes = fakeMcp(paths, "slow-notes", { held: true });
        writeJson(join(paths.agentDir, "mcp.json"), { mcpServers: { "slow-notes": { ...notes.config, exposure: "codemode" } } });
        const collision = candidate("find-tools", "direct");
        const pi = await startPi(t, { paths, mode, mcp: true, beforeDiscovery(api) {
            api.registerTool(collision.definition);
        } });
        try {
            await eventually(() => notes.methods().includes("initialize"));
            await pi.ask();
            const request = pi.requests.at(-1)!;
            assert.ok(description(request, "codemode").includes("Ambiguous codemode keys: `find_tools`."));
            assert.match(codemodeSection(request) ?? "", /slow_notes \(connecting: /);
        } finally {
            notes.release();
        }
    });
}

for (const viaScript of [false, true]) {
    test(`uses Pi's named readiness wait without expanding ${viaScript ? "nested" : "direct"} load names`, { timeout: 20_000 }, async (t) => {
        const paths = workspace(t);
        const wanted = fakeMcp(paths, "wanted", { names: ["read", "sibling"], held: true, watch: true });
        const other = fakeMcp(paths, "other", { held: true });
        writeJson(join(paths.agentDir, "mcp.json"), { mcpServers: {
            wanted: { ...wanted.config, exposure: "deferred" }, other: { ...other.config, exposure: "deferred" },
        } });
        const pi = await startPi(t, { paths, mcp: true, mode: viaScript ? "only" : "on" });
        const runner = pi.session.extensionRunner;
        const emit = runner.emitToolCall.bind(runner);
        const loads: ToolCallEvent[] = [];
        t.mock.method(runner, "emitToolCall", (event: ToolCallEvent) => {
            if (event.toolName === "load_tools") loads.push(event);
            return emit(event);
        });
        const askLoad = (names: string[]) => {
            if (!viaScript) return pi.ask("load_tools", { names });
            // Assemble names at runtime so only the nested call supplies the namespaces.
            const parts = JSON.stringify(names.map((name) => name.split("__")));
            return pi.ask("codemode", script(`await tools.load_tools({names:${parts}.map(parts => parts.join("__"))})`));
        };
        const assertLoad = viaScript ? assertScriptValue : assertPayload;
        const name = "mcp__wanted__read";
        const sibling = "mcp__wanted__sibling";
        const unmatched = ["mcp__wanted__*", "mcp__wanted", "unregistered"];
        const pending = askLoad([name, ...unmatched]);
        try {
            await eventually(() => loads.length === 1 && wanted.methods().includes("initialize") && other.methods().includes("initialize"));
            assert.equal(loads[0].parentToolCallId !== undefined, viaScript);
            assert.ok(!pi.api.getAllTools().some((tool) => tool.name === name));
            wanted.release();
            assertLoad(await pending, { loaded: [name], alreadyLoaded: [], unavailable: unmatched });
            assert.ok(pi.api.getAllTools().some(({ name, exposure }) => name === sibling && exposure === "deferred"));
            assert.ok(!pi.api.getActiveTools().includes(sibling));
            assert.ok(!other.methods().includes("tools/list"));
            wanted.withdraw();
            await eventually(() => pi.api.getAllTools().some((tool) => tool.name === name && tool.exposure === "hidden"));
            assertLoad(await askLoad([name]), { loaded: [], alreadyLoaded: [], unavailable: [name] });
        } finally {
            wanted.release();
            other.release();
        }
        assert.deepEqual(pi.classifierCalls, []);
        assert.ok(!wanted.methods().includes("tools/call"));
    });
}

test("loads a registered indirect tool after an idle disconnect without reconnecting or invoking it", { timeout: 20_000 }, async (t) => {
    const paths = workspace(t);
    const server = fakeMcp(paths, "offline", { disconnect: true });
    writeJson(join(paths.agentDir, "mcp.json"), { mcpServers: { offline: { ...server.config, exposure: "deferred" } } });
    const pi = await startPi(t, { paths, mcp: true });
    const name = "mcp__offline__read";
    await eventually(() => pi.api.getAllTools().some((tool) => tool.name === name && tool.exposure === "deferred"));
    await eventually(() => {
        const marker = server.methods().find((method) => method.startsWith("fixture:closing:"));
        if (!marker) return false;
        try {
            process.kill(Number(marker.split(":").at(-1)), 0);
            return false;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            return true;
        }
    });
    assertPayload(await pi.ask("load_tools", { names: [name] }), { loaded: [name], alreadyLoaded: [], unavailable: [] });
    assert.deepEqual(server.methods().filter((method) => method === "initialize" || method === "tools/call"), ["initialize"]);
    assert.deepEqual(pi.classifierCalls, []);
});
