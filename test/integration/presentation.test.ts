import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { getSystemMessageText, type SystemMessage, type Tool, type TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { FIND_DESCRIPTION, LOAD_DESCRIPTION, LOAD_PARAMETERS } from "../../tools.ts";
import {
    API_LOOKUP, assertPayload, assertScriptValue, candidate, codemodeSection, declarations, description, LOAD_GUIDE, PAIR, SEARCH_GUIDE, script, startPi, workspace, writeJson,
} from "../fixtures/pi-host.ts";

const helpers = API_LOOKUP;
const SECTION_REFERENCE = "the tools and namespaces in the `codemode` section";
/** Pi 1.9.0's tool_search description without its MCP paragraph. */
const SEARCH_WITHOUT_MCP = "# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.";
const section = (context: TranscriptContext) => codemodeSection(context) ?? "";
const providerSystem = (context: TranscriptContext) => context.messages.filter((message): message is SystemMessage => message.role === "system");
const warning = (text: string) => {
    assert.match(text, /query goes to OpenRouter/i);
    assert.match(text, /Do not include secrets or private conversation history/i);
};

function assertSearchFallback(context: TranscriptContext) {
    assert.ok(declarations(context).some(({ name }) => name === "tool_search"));
    assert.ok(providerSystem(context).some((message) => getSystemMessageText(message).includes(SEARCH_GUIDE)));
}

function assertAmbiguousKey(context: TranscriptContext, key: (typeof PAIR)[number]) {
    assertSearchFallback(context);
    const code = description(context, "codemode");
    assert.ok(code.includes(`Ambiguous codemode keys: \`${key}\`. Do not call these keys from scripts.`));
    assert.ok(!section(context).includes(`${key}(args`));
    assert.ok(!code.includes(LOAD_GUIDE) && !section(context).includes(LOAD_GUIDE));
    assert.match(code, helpers);
}

function assertPairSignatures(text: string) {
    const entries = text.split(/^### /m);
    const find = entries.find((entry) => entry.startsWith("`find_tools`\n"));
    const load = entries.find((entry) => entry.startsWith("`load_tools`\n"));
    assert.ok(find && load, "both tools have their own nested section");
    assert.match(find, /^declare const tools: \{ find_tools\(args: \{/m);
    assert.match(find, /\bquery: string;/);
    assert.match(find, /\blimit\?: number;/);
    assert.match(find, /\): Promise<\{ \[key: string\]: string; \}>/);
    assert.match(load, /^declare const tools: \{ load_tools\(args: \{ names: Array<string>; \}\): Promise<\{/m);
    for (const field of ["loaded", "alreadyLoaded", "unavailable"]) assert.ok(load.includes(field + ": Array<string>;"));
}

for (const mode of ["on", "only"] as const) {
    test(`projects the paired tools in ${mode} mode and preserves indirect calls`, { timeout: 30_000 }, async (t) => {
        const one = candidate("indirect_cod", "codemode", "Look up record.");
        const two = candidate("indirect_def", "deferred", "Read record.");
        const pi = await startPi(t, { mode, customTools: [one.definition, two.definition] });
        const found = { indirect_cod: "Look up record.", indirect_def: "Read record." };
        await pi.ask();
        const initial = declarations(pi.requests[0]);
        const code = description(pi.requests[0], "codemode");
        assert.doesNotMatch(code, helpers);
        assert.doesNotMatch(section(pi.requests[0]), helpers);
        assert.match(code, /Run JavaScript in a sandbox/);
        assert.match(code, /store\(key, value\)/);
        assert.match(code, /classifiers and image generation/);
        assert.equal(code.includes(SECTION_REFERENCE), mode === "only");
        assert.equal(description(pi.requests[0], "tool_search"), SEARCH_WITHOUT_MCP);
        assert.doesNotMatch(JSON.stringify(initial), /indirect_(cod|def)|schema_canary/);
        assertSearchFallback(pi.requests[0]);
        assert.deepEqual(PAIR.map((name) => initial.some((tool) => tool.name === name)), [mode === "on", mode === "on"]);
        if (mode === "on") {
            const find = description(pi.requests[0], "find_tools");
            warning(find);
            assert.ok(find.indexOf(LOAD_GUIDE) > 0 && find.indexOf(LOAD_GUIDE) < find.indexOf("Codemode:"));
            assert.match(find, /tools\.find_tools\(args\)/);
            assert.match(description(pi.requests[0], "load_tools"), /tools\.load_tools\(args\)/);
            assertPayload(await pi.ask("find_tools", { query: "Read record" }), found);
            const empty = { loaded: [], alreadyLoaded: [], unavailable: [] };
            assertPayload(await pi.ask("load_tools", { names: [] }), empty);
            assertScriptValue(await pi.ask("codemode", script("await tools.load_tools({names:[]})")), empty);
            assert.equal(codemodeSection(pi.requests[0]), undefined);
        } else {
            const listed = section(pi.requests[0]);
            warning(listed);
            assert.ok(listed.includes(LOAD_GUIDE));
            assert.doesNotMatch(listed, /indirect_(cod|def)/);
            assertPairSignatures(listed);
        }
        assertScriptValue(await pi.ask("codemode", script("await tools.find_tools({query:'Read record'})")), found);
        assert.deepEqual([one.invocations, two.invocations], [[], []]);
        const accessible = `[
            ALL_TOOLS.some(x => x.name === "indirect_cod"),
            (await searchTools("indirect_def")).some(x => x.name === "indirect_def"),
            JSON.stringify(await describeTool("indirect_cod")).includes("indirect_cod_schema_canary"),
            await tools.indirect_cod({}), await tools.indirect_def({})
        ]`;
        assertScriptValue(await pi.ask("codemode", script(accessible)), [true, true, true, "ran indirect_cod", "ran indirect_def"]);
        assertScriptValue(await pi.ask("codemode", script(`await tools.load_tools({names:${JSON.stringify(Object.keys(found))}})`)), {
            loaded: [one.name, two.name], alreadyLoaded: [], unavailable: [],
        });
        const next = declarations(pi.requests.at(-1)!);
        for (const { name, definition, invocations } of [one, two]) {
            assert.deepEqual(next.find((tool) => tool.name === name)?.parameters, JSON.parse(JSON.stringify(definition.parameters)));
            assert.ok(!section(pi.requests.at(-1)!).includes(name));
            assert.deepEqual(invocations, [{}]);
        }
        assert.ok(pi.api.getAllTools().some((tool) => tool.name === "tool_search"));
        assert.ok(pi.api.getActiveTools().includes("tool_search"));
    });
}

for (const mode of ["on", "only"] as const) {
    for (const key of PAIR) {
        test(`does not advertise ${key} as a script call when an earlier alias takes the key in ${mode}`, async (t) => {
            const collision = candidate(key.replace("_", "-"), "direct");
            const record = candidate("fixture_record", "deferred", "Read a fixture record.");
            const ordinary = candidate("ordinary_direct", "direct");
            // Pi notes the script call only for tools that resolve to a value.
            const valued = { ...ordinary.definition, outputSchema: Type.Object({ ok: Type.Boolean() }) };
            const pi = await startPi(t, { mode, customTools: [record.definition, valued], beforeDiscovery(api) {
                api.registerTool(collision.definition);
            } });
            const callable = pi.session.getCallableToolNames();
            assert.ok(callable.includes(key) && callable.indexOf(collision.name) < callable.indexOf(key));
            await pi.ask();
            const request = pi.requests[0];
            assertAmbiguousKey(request, key);
            if (mode === "on") {
                assert.equal(description(request, key), key === "find_tools" ? FIND_DESCRIPTION : LOAD_DESCRIPTION);
                assert.equal(description(request, collision.name), collision.definition.description);
                assert.match(description(request, ordinary.name), /tools\.ordinary_direct\(args\)/);
                if (key === "find_tools") assertPayload(await pi.ask(key, { query: "Read a fixture record" }), { fixture_record: record.definition.description });
                else assertPayload(await pi.ask(key, { names: [record.name] }), { loaded: [record.name], alreadyLoaded: [], unavailable: [] });
            } else {
                assert.ok(!declarations(request).some(({ name }) => PAIR.some((entry) => entry === name)));
                assert.match(section(request), /ordinary_direct\(args/);
            }
            assert.deepEqual(collision.invocations, []);
            assertScriptValue(await pi.ask("codemode", script(`await tools[${JSON.stringify(collision.name)}]({})`)), `ran ${collision.name}`);
            assert.deepEqual(collision.invocations, [{}]);
        });
    }

    test(`updates the standalone load_tools guard as a late alias becomes callable in ${mode}`, async (t) => {
        const collision = candidate("load-tools", "direct");
        let registerLate!: () => void;
        const pi = await startPi(t, { mode, excludeTools: ["find_tools"], afterDiscovery(api) {
            registerLate = () => api.registerTool(collision.definition);
        } });
        const load = script("await tools.load_tools({names:[]})");
        const empty = { loaded: [], alreadyLoaded: [], unavailable: [] };
        assertScriptValue(await pi.ask("codemode", load), empty);

        registerLate();
        const names = pi.session.getCallableToolNames();
        assert.ok(names.includes(collision.name) && names.indexOf("load_tools") < names.indexOf(collision.name));
        await pi.ask();
        const collided = pi.requests.at(-1)!;
        assertAmbiguousKey(collided, "load_tools");
        if (mode === "on") assert.equal(description(collided, "load_tools"), LOAD_DESCRIPTION);

        pi.api.setActiveTools(pi.api.getActiveTools().filter((name) => name !== collision.name));
        assert.ok(pi.api.getAllTools().some(({ name }) => name === collision.name));
        assertScriptValue(await pi.ask("codemode", load), empty);
        const restored = pi.requests.at(-1)!;
        assert.ok(!description(restored, "codemode").includes("Ambiguous codemode keys"));
        assert.match(mode === "only" ? section(restored) : description(restored, "load_tools"), /load_tools\(args/);
        assert.deepEqual(collision.invocations, []);
    });
}

test("detects a deferred alias even when it is inactive and the inline budget is zero", async (t) => {
    const collision = candidate("find-tools", "deferred");
    const pi = await startPi(t, { mode: "only", inlineBudget: 0, customTools: [collision.definition] });
    assert.ok(!pi.api.getActiveTools().includes(collision.name));
    assert.ok(pi.session.getCallableToolNames().includes(collision.name));
    await pi.ask();
    assertAmbiguousKey(pi.requests[0], "find_tools");
});

test("matches Pi's script note after reordering the load_tools output fields", async (t) => {
    const pi = await startPi(t, { mode: "on" });
    const schema = pi.session.getToolDefinition("load_tools")?.outputSchema;
    assert.ok(schema && "properties" in schema);
    const { properties } = schema;
    assert.ok(properties && typeof properties === "object");
    t.after(() => { schema.properties = properties; });
    schema.properties = Object.fromEntries(Object.entries(properties).reverse());

    await pi.ask();
    const request = pi.requests[0];
    assert.match(description(request, "load_tools"), /resolves to `\{ unavailable, alreadyLoaded, loaded \}`\./);
    assert.ok(description(request, "find_tools").includes(LOAD_GUIDE));
    assertSearchFallback(request);
});

test("lists the isolated signatures of the pair and other hidden direct tools with zero inline budget", async (t) => {
    const ordinary = candidate("ordinary_direct", "direct");
    const indirect = candidate("indirect_cod", "codemode");
    const pi = await startPi(t, { mode: "only", inlineBudget: 0, customTools: [ordinary.definition, indirect.definition] });
    const result = await pi.ask("codemode", script("[await tools.find_tools({query:'q'}), await tools.load_tools({names:[]})]"));
    assertScriptValue(result, [{ indirect_cod: indirect.definition.description }, { loaded: [], alreadyLoaded: [], unavailable: [] }]);
    const listed = section(pi.requests[0]);
    assertPairSignatures(listed);
    assert.match(listed, /ordinary_direct\(args/);
    assert.ok(!listed.includes(indirect.name));
    assert.ok(!declarations(pi.requests[0]).some(({ name }) => PAIR.some((entry) => entry === name)));
});

test("keeps both tools directly callable with codemode and native search inactive", async (t) => {
    const pi = await startPi(t, { mode: "only", codemodeActive: false, inlineBudget: 0, excludeTools: ["tool_search"] });
    assertPayload(await pi.ask("find_tools", { query: "anything" }), {});
    assertPayload(await pi.ask("load_tools", { names: ["missing"] }), { loaded: [], alreadyLoaded: [], unavailable: ["missing"] });
    assert.deepEqual(declarations(pi.requests.at(-1)!).map(({ name }) => name).sort(), [...PAIR]);
    assert.ok(description(pi.requests[0], "find_tools").includes(LOAD_GUIDE));
    warning(description(pi.requests[0], "find_tools"));
    assert.equal(pi.api.getActiveTools().includes("codemode"), false);
});

for (const mode of ["on", "only"] as const) {
    for (const excluded of PAIR) {
        test(`keeps native discovery with only ${excluded === "find_tools" ? "load_tools" : "find_tools"} active in ${mode}`, async (t) => {
            const paths = workspace(t);
            writeJson(join(paths.agentDir, "mcp.json"), { mcpServers: { docs: { description: "optional summary canary" } } });
            const pi = await startPi(t, { paths, mode, excludeTools: [excluded] });
            const find = excluded === "load_tools";
            const name = find ? "find_tools" : "load_tools";
            const args = find ? { query: "nothing" } : { names: [] };
            const expected = find ? {} : { loaded: [], alreadyLoaded: [], unavailable: [] };
            if (mode === "only") assertScriptValue(await pi.ask("codemode", script(`await tools.${name}(${JSON.stringify(args)})`)), expected);
            else assertPayload(await pi.ask(name, args), expected);
            const request = pi.requests[0];
            assert.ok(declarations(request).some((tool) => tool.name === "tool_search"));
            assert.match(description(request, "codemode"), helpers);
            assert.ok(providerSystem(request).map(getSystemMessageText).join("\n").includes(SEARCH_GUIDE));
            const prose = mode === "only" ? section(request) : description(request, name);
            assert.ok(prose.includes(find ? "natural-language query" : "alreadyLoaded"));
            for (const unwanted of [LOAD_GUIDE, "optional summary canary", excluded]) assert.ok(!prose.includes(unwanted), unwanted);
        });
    }
}

test("reverts to native context after deactivation without persisting request edits", async (t) => {
    const pi = await startPi(t);
    await pi.ask();
    const priorEntries = structuredClone(pi.manager.getEntries());
    assert.doesNotMatch(description(pi.requests[0], "codemode"), helpers);
    assert.ok(description(pi.requests[0], "find_tools").includes(LOAD_GUIDE));
    assertSearchFallback(pi.requests[0]);
    assert.ok(JSON.stringify(priorEntries).includes(SEARCH_GUIDE));
    assert.ok(!JSON.stringify(priorEntries).includes(LOAD_GUIDE));
    pi.api.setActiveTools(pi.api.getActiveTools().filter((name) => name !== "load_tools"));
    await pi.ask();
    const next = pi.requests.at(-1)!;
    assert.match(description(next, "codemode"), helpers);
    assert.ok(description(next, "codemode").includes(SECTION_REFERENCE));
    assert.match(description(next, "tool_search"), /\bMCP\b/);
    assert.ok(declarations(next).some(({ name }) => name === "tool_search"));
    assert.ok(providerSystem(next).some((message) => getSystemMessageText(message).includes(SEARCH_GUIDE)));
    assert.deepEqual(pi.manager.getEntries().slice(0, priorEntries.length), priorEntries);
});

for (const mode of ["on", "only"] as const) {
    test(`keeps native discovery when an earlier handler removes the paired carrier in ${mode}`, async (t) => {
        const carrier = mode === "on" ? "find_tools" : "codemode";
        const pi = await startPi(t, { mode, beforeDiscovery(api) {
            api.on("context_with_system", (event) => ({ messages: event.messages.map((message) => message.role === "system"
                ? { ...message, toolsAdded: message.toolsAdded?.filter(({ name }) => name !== carrier) }
                : message) }));
        } });
        await pi.ask();
        const request = pi.requests[0];
        assert.ok(declarations(request).some(({ name }) => name === "tool_search"));
        assert.ok(!declarations(request).some(({ name }) => name === carrier));
        if (mode === "on") assert.match(description(request, "codemode"), helpers);
        assert.ok(providerSystem(request).some((message) => getSystemMessageText(message).includes(SEARCH_GUIDE)));
    });
}

for (const mode of ["on", "only"] as const) {
    test(`keeps native tool_search usable when a third-party loadout hides the paired carrier in ${mode}`, async (t) => {
        const carrier = mode === "on" ? "find_tools" : "codemode";
        const hider = candidate("fixture_hider", "direct");
        const record = candidate("fixture_record", "deferred", "Read a fixture record.");
        const pi = await startPi(t, { mode, customTools: [record.definition, {
            ...hider.definition, prepareLoadout: () => ({ hiddenDeclarations: [carrier] }),
        }] });
        const result = await pi.ask("tool_search", { query: "fixture record", limit: 1 });
        const request = pi.requests[0];
        assert.ok(pi.api.getActiveTools().includes("codemode"));
        assert.ok(!declarations(request).some(({ name }) => name === carrier || name === record.name));
        assertSearchFallback(request);
        assert.ok(result && !result.isError, result?.text);
        assert.ok(declarations(pi.requests.at(-1)!).some(({ name }) => name === record.name));
        assert.deepEqual(record.invocations, []);
    });
}

test("keeps native discovery with a same-name load_tools substitute", async (t) => {
    const replacement = candidate("load_tools", "direct", LOAD_DESCRIPTION).definition;
    const pi = await startPi(t, { customTools: [{
        ...replacement,
        parameters: LOAD_PARAMETERS,
        outputSchema: Type.Object({
            loaded: Type.Array(Type.String()), alreadyLoaded: Type.Array(Type.String()), unavailable: Type.Array(Type.String()),
        }, { additionalProperties: false }),
    }] });
    await pi.ask();
    const request = pi.requests[0];
    assert.ok(pi.api.getActiveTools().includes("load_tools"));
    assert.ok(declarations(request).some(({ name }) => name === "tool_search"));
    assert.ok(!description(request, "find_tools").includes(LOAD_GUIDE));
    assert.match(description(request, "codemode"), helpers);
});

for (const mode of ["on", "only"] as const) {
    test(`keeps native discovery when a custom codemode hides the direct pair in ${mode}`, async (t) => {
        const replacement = candidate("codemode", "model-only", "Third-party codemode.");
        const pi = await startPi(t, { mode, customTools: [{
            ...replacement.definition, prepareLoadout: () => ({ hiddenDeclarations: PAIR }),
        }] });
        await pi.ask();
        const request = pi.requests[0];
        const names = declarations(request).map(({ name }) => name);
        assert.equal(description(request, "codemode"), "Third-party codemode.");
        assert.ok(PAIR.every((name) => !names.includes(name)));
        assert.ok(names.includes("tool_search"));
        assert.ok(providerSystem(request).some((message) => getSystemMessageText(message).includes(SEARCH_GUIDE)));
    });
}

test("keeps the initial prompt and original search additions together", async (t) => {
    const toolsSection = `<tools>\n- lookup: Unrelated tool line.\n${SEARCH_GUIDE}\n</tools>`;
    const pi = await startPi(t, { beforeDiscovery(api) {
        api.on("context_with_system", ({ messages }) => {
            const [head, ...tail] = messages;
            assert.ok(head?.role === "system" && head.toolsAdded);
            const search = head.toolsAdded.find(({ name }) => name === "tool_search");
            assert.ok(search);
            const customSearch = { ...search, description: "Custom search description." };
            return { messages: [{
                ...head,
                content: "Leading system prose.",
                toolsAdded: [...head.toolsAdded.filter(({ name }) => name !== search.name), customSearch, search],
                sections: { ...head.sections, fixture: "Unrelated initial section.", tools: toolsSection },
            }, ...tail] };
        });
    } });

    await pi.ask();
    const request = pi.requests[0];
    const messages = providerSystem(request);
    assert.equal(messages.length, 1);
    const [leading] = messages;
    assert.equal(leading.content, "Leading system prose.");
    assert.equal(leading.sections?.fixture, "Unrelated initial section.");
    assert.equal(leading.sections?.tools, toolsSection);
    const search = leading.toolsAdded?.filter(({ name }) => name === "tool_search") ?? [];
    assert.equal(search.length, 2);
    assert.equal(search[0].description, "Custom search description.");
    assert.equal(description(request, "tool_search"), search[1].description);
    assert.ok(description(request, "find_tools").includes(LOAD_GUIDE));
});

for (const customLast of [true, false]) {
    test(`projects replay deltas with ${customLast ? "a custom" : "the built-in"} same-name declaration last`, async (t) => {
        const updatedTools = `<tools>\n${SEARCH_GUIDE}\n- lookup: Unrelated tool line.\n</tools>`;
        let supplied: SystemMessage[] = [];
        let original: SystemMessage[] = [];
        const pi = await startPi(t, { beforeDiscovery(api) {
            api.on("context_with_system", (event) => {
                const head = event.messages.find((message): message is SystemMessage => message.role === "system");
                assert.ok(head);
                const builtin = (name: string) => {
                    const tool = head.toolsAdded?.find((entry) => entry.name === name);
                    assert.ok(tool);
                    return structuredClone(tool);
                };
                const search = builtin("tool_search");
                const code = builtin("codemode");
                const find = builtin("find_tools");
                const load = builtin("load_tools");
                const customSearch = { ...search, parameters: { type: "object", properties: { custom_query: { type: "string" } } } } as Tool;
                const customCode = { ...code, description: `${code.description}\nCustom catalog`, constrainedSampling: undefined };
                const patch = (timestamp: number, fields: Partial<SystemMessage> = {}): SystemMessage => ({ role: "system", content: "", timestamp, ...fields });
                const reverseKeys = (tool: Tool) => Object.fromEntries(Object.entries(tool.parameters).reverse()) as Tool["parameters"];
                const built = patch(104, {
                    toolsAdded: [{ ...search, parameters: reverseKeys(search) }, { ...code, parameters: reverseKeys(code) }],
                    sections: { codemode: "CURRENT STALE SECTION" },
                });
                const replacement = patch(105, { toolsAdded: [customSearch, customCode] });
                supplied = [
                    { ...head, toolsAdded: [search, code, find, load], sections: {
                        ...head.sections, mcp_servers: "NATIVE MCP SECTION", codemode: "HISTORICAL STALE SECTION", fixture: "Unrelated section",
                        tools: `<tools>\n${SEARCH_GUIDE}\n</tools>`,
                    } },
                    patch(101, { toolsRemoved: [{ name: "tool_search" }], content: `Custom prose stays: ${SEARCH_GUIDE}`, sections: { mcp_servers: null } }),
                    patch(102, { sections: { tools: updatedTools } }),
                    patch(103, { toolsRemoved: [{ name: "find_tools" }, { name: "load_tools" }], toolsAdded: [find, load] }),
                    ...(customLast ? [built, replacement] : [replacement, built]),
                ];
                original = structuredClone(supplied);
                return { messages: [...supplied, ...event.messages.filter((message) => message.role !== "system")] };
            });
        } });
        await pi.ask();
        const messages = providerSystem(pi.requests[0]);
        const serialized = JSON.stringify(messages);
        assert.deepEqual(supplied, original, "projection must not mutate the earlier handler's objects");
        assert.equal(messages[0].content, original[0].content);
        assert.equal(messages[0].sections?.fixture, "Unrelated section");
        assert.ok(messages.every((message) => !Object.hasOwn(message.sections ?? {}, "mcp_servers")));
        for (const stale of ["HISTORICAL STALE SECTION", "CURRENT STALE SECTION"]) assert.ok(!serialized.includes(stale));
        assert.equal(codemodeSection(pi.requests[0]), undefined);
        const builtin = messages.flatMap(({ toolsAdded }) => toolsAdded ?? []).filter(({ name, constrainedSampling }) => name === "codemode" && constrainedSampling);
        assert.equal(builtin.length, 2);
        for (const tool of builtin) assert.doesNotMatch(tool.description, helpers);
        // Built-in tool_search declarations lose their MCP paragraph. The custom one keeps its description.
        const isCustom = (tool: Tool) => JSON.stringify(tool.parameters).includes("custom_query");
        const projectedSearch = (tool: Tool) => isCustom(tool) ? tool : { ...tool, description: SEARCH_WITHOUT_MCP };
        const searchDeltas = (system: SystemMessage[], project = (tool: Tool) => tool) => system.map(({ toolsAdded, toolsRemoved, sections }) => ({
            added: toolsAdded?.filter(({ name }) => name === "tool_search").map(project) ?? [],
            removed: toolsRemoved,
            toolsSection: sections?.tools,
        }));
        assert.deepEqual(searchDeltas(messages), searchDeltas(original, projectedSearch));
        assert.equal(messages.find(({ timestamp }) => timestamp === 101)?.content, `Custom prose stays: ${SEARCH_GUIDE}`);
        const custom = messages.find(({ timestamp }) => timestamp === 105)!;
        const customCode = custom.toolsAdded?.find(({ name }) => name === "codemode");
        assert.match(customCode?.description ?? "", helpers);
        assert.match(customCode?.description ?? "", /Custom catalog/);
        const search = declarations(pi.requests[0]).find(({ name }) => name === "tool_search");
        const lastSearch = original.at(-1)?.toolsAdded?.find(({ name }) => name === "tool_search");
        assert.ok(lastSearch);
        assert.deepEqual(search, projectedSearch(lastSearch));
        assert.equal(serialized.split(LOAD_GUIDE).length - 1, 1);
        assert.ok(pi.requests[0].messages.some((message) => message.role === "user"));
        assert.ok(!JSON.stringify(pi.manager.getEntries()).includes(LOAD_GUIDE));
    });
}

test("moves the paired section to the codemode section carrier in only mode and drops the other deltas", async (t) => {
    let original: SystemMessage[] = [];
    const pi = await startPi(t, { mode: "only", beforeDiscovery(api) {
        api.on("context_with_system", (event) => {
            const head = event.messages.find((message): message is SystemMessage => message.role === "system");
            assert.ok(head);
            const patch = (timestamp: number, codemode: string | null): SystemMessage => ({ role: "system", content: "", timestamp, sections: { codemode } });
            const supplied = [
                { ...head, sections: { ...head.sections, codemode: "HISTORICAL STALE SECTION" } },
                patch(101, "UPDATED STALE SECTION"),
                patch(102, null),
                patch(103, "CARRIER STALE SECTION"),
                patch(104, "LATER STALE SECTION"),
            ];
            original = structuredClone(supplied);
            return { messages: [...supplied, ...event.messages.filter((message) => message.role !== "system")] };
        });
    } });
    await pi.ask();
    const messages = providerSystem(pi.requests[0]);
    const deltas = messages.map(({ timestamp, sections }) => [timestamp, sections && Object.hasOwn(sections, "codemode") ? sections.codemode : "absent"]);
    const listed = section(pi.requests[0]);
    assert.deepEqual(deltas, [[original[0].timestamp, "absent"], [101, "absent"], [102, null], [103, listed], [104, "absent"]]);
    assert.ok(!JSON.stringify(messages).includes("STALE SECTION"));
    assert.ok(listed.includes(LOAD_GUIDE));
    assertPairSignatures(listed);
});
