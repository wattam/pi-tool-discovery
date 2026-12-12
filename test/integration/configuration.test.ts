import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import {
    AGENT_MODEL, API_LOOKUP, assertPayload, candidate, codemodeSection, LOAD_GUIDE, PAIR, PROJECT_MODEL, SEARCH_GUIDE, startPi, UPDATED_PROJECT_MODEL, workspace, writeJson,
} from "../fixtures/pi-host.ts";

const SETTING = 'pi-tool-discovery disabled: set "decisionModel" in settings.json to an OpenRouter classifier model ID.';
const MODEL = 'pi-tool-discovery disabled: "decisionModel" does not identify an OpenRouter classifier.';
const AUTH = "pi-tool-discovery disabled: no OpenRouter credential. Run /login openrouter, then /reload.";
const INCOMPATIBLE = "pi-tool-discovery disabled: incompatible Pi discovery definitions.";

async function assertDisabled(pi: Awaited<ReturnType<typeof startPi>>, message: string) {
    assert.deepEqual(pi.notices, [{ message, level: "warning" }]);
    assert.ok(!pi.api.getAllTools().some(({ name }) => PAIR.some((entry) => entry === name)));
    assert.deepEqual(pi.classifierCalls, []);
    await assertNativeDiscovery(pi);
    assert.deepEqual(pi.notices, [{ message, level: "warning" }]);
}

async function assertNativeDiscovery(pi: Awaited<ReturnType<typeof startPi>>) {
    await pi.ask();
    const { messages } = pi.requests.at(-1)!;
    const tools = getCurrentTools(messages);
    assert.ok(tools.some((tool) => tool.name === "tool_search"));
    assert.match(tools.find((tool) => tool.name === "codemode")?.description ?? "", API_LOOKUP);
    assert.ok(messages.some((entry) => entry.role === "system" && getSystemMessageText(entry).includes(SEARCH_GUIDE)));
}

test("checks captured discovery definitions before registration and projection", async (t) => {
    // Replace only the extension's capture dependency, not the definitions that Pi actually runs.
    const pkg = "@earendil-works/pi-coding-agent";
    const original = import.meta.resolve(pkg);
    // Restore the factory for later tests that share this module graph.
    const flag = "pi:discovery-test:incompatible";
    const source = `export * from ${JSON.stringify(original)}; import { createCodemodeExtension as real } from ${JSON.stringify(original)};
        export const createCodemodeExtension = (...args) => {
            const failure = globalThis[Symbol.for(${JSON.stringify(flag)})];
            if (failure === "missing definition") return () => {};
            const factory = real(...args);
            if (!failure) return factory;
            const isolated = args[0]?.mode === "only";
            return (api) => factory({
                getSettings: () => api.getSettings(),
                getActiveTools: () => api.getActiveTools(),
                getPendingNamespaces: () => api.getPendingNamespaces(),
                getAllTools: () => failure === "incomplete isolated catalog" && isolated
                    ? api.getAllTools().filter(({ name }) => name !== "load_tools") : api.getAllTools(),
                registerTool(tool) {
                    if (failure === "incompatible description") api.registerTool({ ...tool, description: "Unexpected codemode format." });
                    else if (failure === "missing script notes" && args[0]?.mode === "on") api.registerTool({ ...tool, prepareLoadout: undefined });
                    else api.registerTool(tool);
                },
                on(event, handler) {
                    if (failure === "missing section renderer") return;
                    api.on(event, (...rest) => {
                        const current = globalThis[Symbol.for(${JSON.stringify(flag)})];
                        if (isolated && (current === "empty isolated catalog" || current === "catalog removed")) return;
                        return handler(...rest);
                    });
                },
            });
        };`;
    const presentation = new URL("../../presentation.ts", import.meta.url).href;
    const boundary = registerHooks({
        resolve(specifier, context, next) {
            return next(specifier === pkg && context.parentURL === presentation
                ? `data:text/javascript,${encodeURIComponent(source)}` : specifier, context);
        },
    });
    const values = globalThis as Record<symbol, unknown>;
    try {
        const paths = workspace(t);
        for (const failure of [
            "missing definition", "missing section renderer", "incompatible description", "missing script notes", "empty isolated catalog", "incomplete isolated catalog",
        ]) {
            await t.test(failure, async (subtest) => {
                values[Symbol.for(flag)] = failure;
                const pi = await startPi(subtest, { paths, mode: "only" });
                try {
                    await assertDisabled(pi, INCOMPATIBLE);
                } finally {
                    await pi.close();
                }
            });
        }
        await t.test("uses native discovery when the isolated catalog is lost after setup", async (subtest) => {
            values[Symbol.for(flag)] = "working isolated catalog";
            const pi = await startPi(subtest, { paths, mode: "only", inlineBudget: 0 });
            try {
                await pi.ask();
                const live = pi.api.getActiveTools();
                assert.ok(PAIR.every((name) => live.includes(name)));
                assert.ok(codemodeSection(pi.requests[0])?.includes(LOAD_GUIDE));
                assert.ok(getCurrentTools(pi.requests[0].messages).some(({ name }) => name === "tool_search"));
                values[Symbol.for(flag)] = "catalog removed";
                await assertNativeDiscovery(pi);
                assert.deepEqual(pi.notices, []);
            } finally {
                await pi.close();
            }
        });
    } finally {
        delete values[Symbol.for(flag)];
        boundary.deregister();
    }
});

for (const [label, settings, authorized, expected] of [
    ["missing", {}, true, SETTING],
    ["blank", { decisionModel: " \t" }, true, SETTING],
    ["non-string", { decisionModel: 42 }, true, SETTING],
    ["unknown", { decisionModel: "test/missing" }, true, MODEL],
    ["chat-only", { decisionModel: "fixture-chat" }, true, MODEL],
    ["non-OpenRouter", { decisionModel: "other/classifier" }, true, MODEL],
    ["unauthorized", { decisionModel: AGENT_MODEL }, false, AUTH],
] as const) {
    test(`warns once and leaves built-in discovery intact when setup is ${label}`, async (t) => {
        await assertDisabled(await startPi(t, { settings, authorized }), expected);
    });
}

test("warns on stderr without a UI", async (t) => {
    const lines: string[] = [];
    const stderr = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
        const line = String(chunk);
        if (!line.includes(SETTING)) return stderr(chunk);
        lines.push(line);
        return true;
    });
    const pi = await startPi(t, { hasUI: false, settings: {} });
    await pi.ask();
    assert.deepEqual(lines, [`${SETTING}\n`]);
    assert.ok(!pi.api.getAllTools().some(({ name }) => PAIR.some((entry) => entry === name)));
});

test("starts through the agent extensions directory without an explicit factory", async (t) => {
    const paths = workspace(t);
    const extensions = join(paths.agentDir, "extensions");
    mkdirSync(extensions);
    symlinkSync(fileURLToPath(new URL("../../", import.meta.url)), join(extensions, "pi-tool-discovery"), "dir");
    const pi = await startPi(t, { paths, autoDiscover: true, customTools: [candidate("records", "deferred").definition] });
    assert.deepEqual(pi.notices, []);
    assertPayload(await pi.ask("find_tools", { query: "records" }), { records: "Read records." });
    assertPayload(await pi.ask("load_tools", { names: ["records"] }), { loaded: ["records"], alreadyLoaded: [], unavailable: [] });
});

test("uses Pi's trusted project override until extension reload and ignores untrusted overrides on restart", async (t) => {
    const paths = workspace(t);
    const projectFile = join(paths.cwd, ".pi", "settings.json");
    writeJson(projectFile, { decisionModel: ` \t${PROJECT_MODEL} ` });
    const fixture = candidate("records", "deferred");
    const customTools = [fixture.definition];
    const trusted = await startPi(t, { paths, projectTrusted: true, customTools });
    assert.deepEqual(trusted.notices, []);
    assertPayload(await trusted.ask("find_tools", { query: "records" }), { records: "Read records." });
    writeJson(projectFile, { decisionModel: UPDATED_PROJECT_MODEL });
    await trusted.session.settingsManager.reload();
    assertPayload(await trusted.ask("find_tools", { query: "records" }), { records: "Read records." });
    assert.deepEqual(trusted.classifierCalls.map(({ modelId }) => modelId), [PROJECT_MODEL, PROJECT_MODEL]);
    await trusted.session.reload();
    assertPayload(await trusted.ask("find_tools", { query: "records" }), { records: "Read records." });
    assert.deepEqual(trusted.classifierCalls.map(({ modelId }) => modelId), [PROJECT_MODEL, PROJECT_MODEL, UPDATED_PROJECT_MODEL]);
    await trusted.close();
    const untrusted = await startPi(t, { paths, projectTrusted: false, customTools });
    assert.deepEqual(untrusted.notices, []);
    assertPayload(await untrusted.ask("find_tools", { query: "records" }), { records: "Read records." });
    assert.deepEqual(untrusted.classifierCalls.map(({ modelId }) => modelId), [AGENT_MODEL]);
});
