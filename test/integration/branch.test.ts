import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fakeMcp } from "../fixtures/mcp.ts";
import { assertPayload, declarations, eventually, startPi, workspace, writeJson } from "../fixtures/pi-host.ts";

test("uses native branch deltas on tree, resume, fork, and both sides of the late-registration boundary", { timeout: 50_000 }, async (t) => {
    const paths = workspace(t);
    const sessionDir = join(paths.root, "sessions");
    const name = "mcp__records__read";
    const mcpFile = join(paths.agentDir, "mcp.json");
    function configure(fixtureName: string, held = false) {
        const server = fakeMcp(paths, fixtureName, { held });
        writeJson(mcpFile, { mcpServers: { records: { ...server.config, exposure: "deferred" } } });
        return server;
    }
    const supplied = configure("original");
    const manager = SessionManager.create(paths.cwd, sessionDir);
    const first = await startPi(t, { paths, mcp: true, sessionManager: manager });
    await eventually(() => first.api.getAllTools().some((tool) => tool.name === name));
    await first.ask();
    const beforeLoad = manager.getLeafId();
    assert.ok(beforeLoad);
    assert.ok(!declarations(first.requests.at(-1)!).some((tool) => tool.name === name));
    assertPayload(await first.ask("load_tools", { names: [name] }), { loaded: [name], alreadyLoaded: [], unavailable: [] });
    assert.ok(declarations(first.requests.at(-1)!).some((tool) => tool.name === name));
    const added = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "system" &&
        entry.message.toolsAdded?.some((tool) => tool.name === name));
    assert.ok(added, "Pi stores the activation as a system-message delta");
    assert.ok(!manager.getEntries().some((entry) => entry.type === "custom" || entry.type === "custom_message"));
    const forkAt = manager.getLeafId();
    const sessionFile = manager.getSessionFile();
    assert.ok(forkAt && sessionFile);
    const fork = SessionManager.open(sessionFile, sessionDir).createBranchedSession(forkAt);
    assert.ok(fork);
    await first.session.navigateTree(beforeLoad, { summarize: false });
    await first.ask();
    assert.ok(!declarations(first.requests.at(-1)!).some((tool) => tool.name === name));
    await first.close();
    assert.ok(!supplied.methods().includes("tools/call"));

    for (const [reason, file, expires] of [
        ["resume", sessionFile, false], ["fork", fork, false], ["resume", sessionFile, true],
    ] as const) {
        const server = configure(`${reason}-${expires}`, true);
        const opened = SessionManager.open(file, sessionDir);
        // Keep each check on the same original branch without writing its probe prompts to disk.
        const header = opened.getHeader();
        assert.ok(header);
        const restored = SessionManager.inMemory(paths.cwd, undefined, [header, ...opened.getBranch(forkAt)]);
        const pi = await startPi(t, { paths, mcp: true, reason, sessionManager: restored });
        const present = () => pi.api.getAllTools().some((tool) => tool.name === name);
        assert.equal(present(), false);
        assert.equal(pi.api.getActiveTools().includes(name), false);
        try {
            if (expires) {
                await pi.ask();
                assert.ok(!declarations(pi.requests.at(-1)!).some((tool) => tool.name === name));
            }
            server.release();
            await eventually(present);
            assert.equal(pi.api.getActiveTools().includes(name), !expires, `${reason}; pending expired=${expires}`);
            await pi.ask();
            assert.equal(declarations(pi.requests.at(-1)!).some((tool) => tool.name === name), !expires);
            assert.ok(!restored.getEntries().some((entry) => entry.type === "custom" || entry.type === "custom_message"));
            assert.ok(!server.methods().includes("tools/call"));
        } finally {
            server.release();
            await pi.close();
        }
    }
});
