import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
    contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools,
    type ClassifierAnswer, type ClassifierContext, type ClassifierModel, type ClassifierResult,
    type JsonObject, type Tool, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
    createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
    DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager,
    type ExtensionAPI, type ExtensionFactory, type ExtensionUIContext, type SessionStartEvent, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const AGENT_MODEL = "test/agent-classifier";
export const PROJECT_MODEL = "test/project-classifier";
export const UPDATED_PROJECT_MODEL = "test/updated-project-classifier";
export const PAIR = ["find_tools", "load_tools"] as const;
export const SEARCH_GUIDE = "- tool_search: Search for tools that are not loaded yet and load the matches";
export const LOAD_GUIDE = "To get schemas for the tools you intend to use, pass only their exact names to load_tools.";
/** Pi's native codemode lookup, which the paired projection removes from the codemode description and section. */
export const API_LOOKUP = /\bapi\s*\(/;
export const SECRET = "private-provider-error-canary";

export function writeJson(path: string, value: unknown) {
    writeFileSync(path, JSON.stringify(value));
}

export function workspace(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "pi-tool-discovery-"));
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(agentDir);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const cleanups: (() => Promise<void>)[] = [];
    t.after(async () => {
        try {
            for (const cleanup of cleanups.reverse()) await cleanup();
        } finally {
            if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = old;
            rmSync(root, { recursive: true, force: true });
        }
    });
    return { agentDir, cwd, root, cleanups };
}

export function candidate(name: string, exposure: ToolDefinition["exposure"], description = `Read ${name}.`) {
    const invocations: unknown[] = [];
    const definition: ToolDefinition = {
        name, label: name, exposure, description,
        parameters: Type.Object({ [`${name}_schema_canary`]: Type.Optional(Type.String()) }),
        async execute(_id, input) {
            invocations.push(input);
            return { content: [{ type: "text", text: `ran ${name}` }], details: {} };
        },
    };
    return { definition, invocations, name };
}

type CandidateMetadata = { name: string; description: string };

export function catalog(context: ClassifierContext) {
    return Object.entries(context.state.tools as Record<string, CandidateMetadata>);
}

export function classifierResult(answers: Record<string, ClassifierAnswer>, fields: Partial<ClassifierResult> = {}): ClassifierResult {
    return { api: "typesafe-system-one", provider: "openrouter", model: AGENT_MODEL, answers, timestamp: 0, stopReason: "stop", ...fields };
}

export function score(context: ClassifierContext, value: number | ((name: string) => number)) {
    return classifierResult(Object.fromEntries(catalog(context).map(([id, { name }]) => [id, {
        type: "bool", probability: typeof value === "number" ? value : value(name),
    }])));
}

export async function eventually(condition: () => boolean) {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
        assert.ok(Date.now() < deadline, "timed out waiting for fixture state");
        await delay(10);
    }
}

export async function startPi(t: TestContext, options: {
    paths?: ReturnType<typeof workspace>;
    settings?: Record<string, unknown>;
    projectTrusted?: boolean;
    authorized?: boolean;
    hasUI?: boolean;
    mcp?: boolean;
    builtInSearch?: boolean;
    autoDiscover?: boolean;
    codemodeActive?: boolean;
    mode?: "on" | "only";
    inlineBudget?: number;
    beforeDiscovery?: ExtensionFactory;
    afterDiscovery?: ExtensionFactory;
    customTools?: ToolDefinition[];
    tools?: string[];
    excludeTools?: string[];
    sessionManager?: SessionManager;
    reason?: SessionStartEvent["reason"];
} = {}) {
    const { agentDir, cwd, cleanups } = options.paths ?? workspace(t);
    const { codemodeActive = true, builtInSearch = true } = options;
    writeJson(join(agentDir, "settings.json"), {
        defaultTools: [...(codemodeActive ? ["codemode"] : []), ...(builtInSearch ? ["tool_search"] : [])],
        codemode: { mode: options.mode ?? "on", inlineBudget: options.inlineBudget ?? 32_000 },
        cacheWarming: "off",
        ...(options.settings ?? { decisionModel: AGENT_MODEL }),
    });
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const extensions: ConstructorParameters<typeof DefaultResourceLoader>[0]["extensionFactories"] = [
        { name: "codemode", builtin: true, factory: createCodemodeExtension() },
    ];
    if (builtInSearch) extensions.push({ name: "tool_search", builtin: true, factory: createToolSearchExtension() });
    if (options.mcp) extensions.push({ name: "mcp", builtin: true, factory: createMcpExtension() });
    let api!: ExtensionAPI;
    extensions.push((pi) => { api = pi; });
    if (options.beforeDiscovery) extensions.push(options.beforeDiscovery);
    if (!options.autoDiscover) extensions.push((await import("../../index.ts")).default);
    if (options.afterDiscovery) extensions.push(options.afterDiscovery);
    const resourceLoader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager, extensionFactories: extensions, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
        appendSystemPrompt: ["fixture leading instruction"],
    });
    await resourceLoader.reload({ resolveProjectTrust: async () => options.projectTrusted ?? false });
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    const faux = fauxProvider({ provider: "test-chat", models: [{ id: "fixture-chat" }] });
    runtime.registerNativeProvider(faux.provider);
    const classifiers: ClassifierModel<"typesafe-system-one">[] = [AGENT_MODEL, PROJECT_MODEL, UPDATED_PROJECT_MODEL, "other/classifier"].map((id) => ({
        id, type: "classifier", provider: id === "other/classifier" ? "not-openrouter" : "openrouter", name: id,
        api: "typesafe-system-one", baseUrl: "https://classifier.invalid", input: ["text"], contextWindow: 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }));
    for (const provider of ["openrouter", "not-openrouter"]) {
        const fake = fauxProvider({ provider, models: [{ id: "fixture-chat" }] });
        runtime.registerNativeProvider({ ...fake.provider, getAllModels: () => [...fake.models, ...classifiers.filter((model) => model.provider === provider)] });
    }
    const authStatus = runtime.getProviderAuthStatus.bind(runtime);
    t.mock.method(runtime, "getProviderAuthStatus", (provider: string) => provider === "openrouter"
        ? (options.authorized === false ? { configured: false } : { configured: true, source: "stored" })
        : authStatus(provider));
    const classifierCalls: { modelId: string; context: ClassifierContext; signal?: AbortSignal }[] = [];
    const classifier: { respond(context: ClassifierContext, signal?: AbortSignal): ClassifierResult | Promise<ClassifierResult> } = { respond: (context) => score(context, 0.9) };
    t.mock.method(runtime, "classify", (model: ClassifierModel<string>, context: ClassifierContext, opts?: { signal?: AbortSignal }) => {
        classifierCalls.push({ modelId: model.id, context: structuredClone(context), signal: opts?.signal });
        return classifier.respond(context, opts?.signal);
    });
    const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
    const { session, extensionsResult } = await createAgentSession({
        cwd, agentDir, settingsManager, resourceLoader, sessionManager, modelRuntime: runtime, model: faux.getModel(),
        customTools: options.customTools, excludeTools: options.excludeTools, tools: options.tools,
        sessionStartEvent: { type: "session_start", reason: options.reason ?? "startup" },
    });
    let disposed = false;
    async function close() {
        if (disposed) return;
        disposed = true;
        try {
            await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        } finally {
            session.dispose();
        }
    }
    cleanups.push(close);
    assert.deepEqual(extensionsResult.errors, []);
    const notices: { message: string; level?: string }[] = [];
    const errors: unknown[] = [];
    const setters = t.mock.method(session, "setActiveToolsByName");
    await session.bindExtensions({
        mode: options.hasUI === false ? "print" : "tui",
        uiContext: options.hasUI === false ? undefined : ({ notify(message, level) { notices.push({ message, level }); } } as ExtensionUIContext),
        onError(error) { errors.push(error); },
    });
    setters.mock.resetCalls();
    const requests: TranscriptContext[] = [];
    const executions: { name: string; isError: boolean; text: string; structured?: unknown }[] = [];
    session.subscribe((event) => {
        if (event.type !== "tool_execution_end") return;
        executions.push({ name: event.toolName, isError: event.isError, text: contentText(event.result.content), structured: event.result.structuredContent });
    });
    let callId = 0;
    async function ask(name?: string, args: Record<string, unknown> = {}) {
        const first = requests.length;
        const before = executions.length;
        const finished = () => fauxAssistantMessage("Fixture finished.");
        faux.setResponses([
            (context) => {
                requests.push(structuredClone(context));
                return name
                    ? fauxAssistantMessage(fauxToolCall(name, args as JsonObject, { id: `fixture_${++callId}` }), { stopReason: "toolUse" })
                    : finished();
            },
            (context) => {
                requests.push(structuredClone(context));
                return finished();
            },
        ]);
        await session.prompt("Fixture user request; do not send to the classifier.");
        assert.deepEqual(errors, []);
        assert.ok(requests.length > first, "fake provider received a request");
        if (name) assert.ok(executions.length > before, `Pi executed ${name}`);
        return executions.at(-1);
    }
    return { api, ask, session, manager: sessionManager, notices, classifierCalls, classifier, setters, requests, close, modelRegistry: new ModelRegistry(runtime) };
}

export function declarations(context: TranscriptContext): Tool[] {
    return getCurrentTools(context.messages);
}

/** The `codemode` prompt section in effect after replaying every system message, or undefined. */
export function codemodeSection(context: TranscriptContext): string | undefined {
    let section: string | undefined;
    for (const message of context.messages) {
        if (message.role !== "system" || !message.sections || !Object.hasOwn(message.sections, "codemode")) continue;
        section = message.sections.codemode ?? undefined;
    }
    return section;
}

export function description(context: TranscriptContext, name: string): string {
    const tool = declarations(context).find((entry) => entry.name === name);
    assert.ok(tool, `expected a declaration for ${name}`);
    return tool.description;
}

export function assertPayload(result: Awaited<ReturnType<Awaited<ReturnType<typeof startPi>>["ask"]>>, expected: unknown) {
    assert.ok(result);
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(JSON.parse(result.text), expected);
    assert.deepEqual(result.structured, expected);
}

export function assertScriptValue(result: Awaited<ReturnType<Awaited<ReturnType<typeof startPi>>["ask"]>>, expected: unknown) {
    assert.ok(result);
    assert.equal(result.isError, false, result.text);
    const match = result.text.match(/(?:^|\n)RETURN=(.+)/);
    assert.ok(match, result.text);
    assert.deepEqual(JSON.parse(match[1]), expected);
}

export const script = (expression: string) => ({ code: `console.log("RETURN=" + JSON.stringify(${expression}));` });
