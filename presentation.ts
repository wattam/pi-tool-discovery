import { isDeepStrictEqual } from "node:util";
import type { SystemMessage, Tool } from "@earendil-works/pi-ai";
import {
    createCodemodeExtension, createToolSearchExtension,
    type ContextEventResult, type ContextWithSystemEvent, type ExtensionAPI, type ExtensionFactory, type PendingNamespace, type ToolDefinition, type ToolInfo,
    type ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import { FIND_TOOLS, isIndirect, isRecord, LOAD_TOOLS } from "./catalog.ts";
import { formatMcpSummaries, readMcpSummaries } from "./mcp-summary.ts";

export type PrepareLoadout = NonNullable<ToolDefinition["prepareLoadout"]>;
type PairDefinition = Pick<ToolDefinition, "name" | "parameters" | "description" | "exposure" | "reachesTools">;
type RecordedTool = PairDefinition & { sourcePath: string };
type RenderProbeTool = Pick<ToolDefinition, "name" | "label" | "parameters" | "description" | "outputSchema">;
type SectionTool = Pick<ToolInfo, "name" | "description" | "parameters" | "outputSchema" | "promptGuidelines" | "exposure" | "namespace">;
type RenderSection = (tools: readonly SectionTool[], active: ReadonlySet<string>, pending?: readonly PendingNamespace[]) => string | undefined;
type CapturedCodemode = { definition: ToolDefinition; renderSection: RenderSection };

const CODEMODE = "codemode";
const MCP_SECTION = "mcp_servers";
const MCP_MENTION = /\bMCP\b/;
const SECTION_REFERENCE = ", and the tools and namespaces in the `codemode` section";
const LOAD_GUIDANCE = "To get schemas for the tools you intend to use, pass only their exact names to load_tools.";
const NAMESPACE_HEADING = "Namespaces of tools scripts can call; a namespace is not a tool:";
const NAMESPACE_PREFIX = "Namespaces of tools scripts can call";
const API_CALL = /\bapi\s*\(/;
const SECTION_HEADING = /^### `([^`]+)`(?: \(`([^`]+)`\))?$/gm;
export const INCOMPATIBLE_DISCOVERY = "pi-tool-discovery disabled: incompatible Pi discovery definitions.";

function incompatible(): never {
    throw new Error(INCOMPATIBLE_DISCOVERY);
}

function onlyLine(text: string, matches: (line: string) => boolean): string | undefined {
    const lines = text.split("\n").filter(matches);
    return lines.length === 1 ? lines[0] : undefined;
}

async function captureCodemode(pi: ExtensionAPI, factory: ExtensionFactory): Promise<CapturedCodemode> {
    // 2026-12-09 (Pi 1.9.0): codemode writes its `codemode` prompt section from before_agent_start. Capture that handler
    // and run it against a chosen tool view to let Pi render the section.
    const definitions: ToolDefinition[] = [];
    const handlers: unknown[] = [];
    let view: { tools: readonly SectionTool[]; active: readonly string[]; pending: readonly PendingNamespace[] } | undefined;
    const captureApi = new Proxy({} as ExtensionAPI, {
        get(_target, key) {
            if (key === "registerTool") return (definition: ToolDefinition) => { definitions.push(definition); };
            if (key === "getSettings") return () => pi.getSettings();
            if (key === "on") return (event: string, handler: unknown) => { if (event === "before_agent_start") handlers.push(handler); };
            if (key === "getAllTools") return () => view?.tools ?? incompatible();
            if (key === "getActiveTools") return () => view?.active ?? incompatible();
            // 2026-12-11 (Pi 1.10.0): the section lists pending namespaces as connecting.
            if (key === "getPendingNamespaces") return () => view?.pending ?? incompatible();
            return incompatible();
        },
        set: incompatible,
    });
    await factory(captureApi);
    const definition = definitions.find((tool) => tool.name === CODEMODE);
    const [handler] = handlers;
    if (definition?.exposure !== "model-only" || !isRecord(definition.parameters) || definition.parameters.type !== "object" ||
        typeof definition.description !== "string" || !definition.description || handlers.length !== 1 || typeof handler !== "function") incompatible();
    const renderSection: RenderSection = (tools, active, pending = []) => {
        const sections: Record<string, unknown> = {};
        view = { tools, active: [...active, CODEMODE], pending };
        try {
            if (handler({ type: "before_agent_start", systemPromptOptions: { sections } }) !== undefined) incompatible();
        } finally {
            view = undefined;
        }
        const section = sections[CODEMODE];
        if (section !== undefined && typeof section !== "string") incompatible();
        return section;
    };
    return { definition, renderSection };
}

async function captureToolSearch(): Promise<ToolDefinition> {
    const definitions: ToolDefinition[] = [];
    const captureApi = new Proxy({} as ExtensionAPI, {
        get(_target, key) {
            return key === "registerTool" ? (definition: ToolDefinition) => { definitions.push(definition); } : incompatible();
        },
        set: incompatible,
    });
    await createToolSearchExtension()(captureApi);
    const [definition] = definitions;
    if (definitions.length !== 1 || definition.name !== "tool_search" || typeof definition.description !== "string") incompatible();
    return definition;
}

function asSectionTool(tool: RenderProbeTool | ToolLoadout["callable"][number]): SectionTool {
    const { name, description, parameters, outputSchema } = tool;
    return { name, description, parameters, outputSchema, exposure: "direct" };
}

/** Pi's script key for each tool, read from the `### \`key\` (\`name\`)` headings of a rendered section. */
function scriptKeys(renderSection: RenderSection, tools: readonly SectionTool[]): Map<string, string> {
    const section = renderSection(tools, new Set(tools.map(({ name }) => name))) ?? "";
    return new Map([...section.matchAll(SECTION_HEADING)].map(([, key, name]) => [name ?? key, key]));
}

function hasPairDeclarations(section: string, tools: readonly Pick<SectionTool, "name" | "description">[]): boolean {
    const entries = section.split(/^### /m);
    return [FIND_TOOLS, LOAD_TOOLS].every((name) => {
        const tool = tools.find((entry) => entry.name === name);
        return tool !== undefined && entries.some((entry) => entry.startsWith(`\`${name}\`\n${tool.description.trim()}\n\n`) &&
            entry.includes(`\ndeclare const tools: { ${name}(args: `));
    });
}

async function captureDiscoveryDefinitions(pi: ExtensionAPI, definitions: readonly RenderProbeTool[]) {
    try {
        const native = await captureCodemode(pi, createCodemodeExtension());
        const direct = await captureCodemode(pi, createCodemodeExtension({ mode: "on" }));
        const isolated = await captureCodemode(pi, createCodemodeExtension({ mode: "only", inlineBudget: 0 }));
        const apiLine = onlyLine(native.definition.description, (line) => API_CALL.test(line));
        const renderDirect = direct.definition.prepareLoadout;
        if (!apiLine || typeof renderDirect !== "function" || native.definition.description.split(SECTION_REFERENCE).length !== 2) incompatible();
        const toolSearch = await captureToolSearch();
        // 2026-12-09 (Pi 1.9.0): tool_search's description tells the model to find MCP tools with it, not with find_tools.
        const toolSearchDescription = toolSearch.description.split("\n\n").filter((paragraph) => !MCP_MENTION.test(paragraph)).join("\n\n");
        if (!toolSearchDescription) incompatible();
        const tools = definitions.map(asSectionTool);
        const withSuffix = tools.map((tool) => tool.name === FIND_TOOLS ? { ...tool, description: `${tool.description}\n\n${LOAD_GUIDANCE}` } : tool);
        const namespaced = { ...tools[0], name: "mcp__probe__tool", namespace: { name: "mcp__probe", description: "Probe server." } };
        const section = isolated.renderSection([...withSuffix, namespaced], new Set([...tools.map(({ name }) => name), namespaced.name])) ?? "";
        const namespaceHeading = onlyLine(section, (line) => line.startsWith(NAMESPACE_PREFIX));
        if (!hasPairDeclarations(section, withSuffix) || !namespaceHeading || !API_CALL.test(namespaceHeading)) incompatible();
        const shadowed = [...tools, ...tools.map((tool) => ({ ...tool, name: tool.name.replace("_", "-") }))];
        const keys = scriptKeys(isolated.renderSection, shadowed);
        if (shadowed.some(({ name }) => keys.get(name) !== name.replace("-", "_"))) incompatible();
        return {
            codemode: native.definition, apiLine, namespaceHeading, toolSearch, toolSearchDescription,
            renderNative: native.renderSection, renderIsolated: isolated.renderSection, renderDirect,
        };
    } catch {
        incompatible();
    }
}

type Builtins = Awaited<ReturnType<typeof captureDiscoveryDefinitions>>;
type Addition = { tool: Tool; messageIndex: number; additionIndex: number };
type DeclarationReference = Pick<ToolDefinition, "name" | "parameters" | "description" | "constrainedSampling">;
type Collisions = { keys: Set<string>; ambiguous: Map<string, ToolLoadout["callable"][number]>; descriptions: Readonly<Record<string, string>> | undefined };

function replayDeclarations(messages: ContextWithSystemEvent["messages"]): Map<string, Addition> {
    const declarations = new Map<string, Addition>();
    messages.forEach((message, messageIndex) => {
        if (message.role !== "system") return;
        for (const { name } of message.toolsRemoved ?? []) declarations.delete(name);
        message.toolsAdded?.forEach((tool, additionIndex) => declarations.set(tool.name, { tool, messageIndex, additionIndex }));
    });
    return declarations;
}

/** Index of the system message whose `codemode` section is in effect: the first one set after the last removal. */
function sectionCarrier(messages: ContextWithSystemEvent["messages"]): number | undefined {
    let carrier: number | undefined;
    messages.forEach((message, index) => {
        if (message.role !== "system" || !message.sections || !Object.hasOwn(message.sections, CODEMODE)) return;
        if (message.sections[CODEMODE] === null) carrier = undefined;
        else carrier ??= index;
    });
    return carrier;
}

function jsonValue(value: unknown): unknown {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : JSON.parse(serialized);
}

function matchesDeclaration(tool: Tool, reference: DeclarationReference, description = tool.description): boolean {
    return tool.name === reference.name && description === reference.description &&
        isDeepStrictEqual(jsonValue(tool.parameters), jsonValue(reference.parameters)) &&
        isDeepStrictEqual(jsonValue(tool.constrainedSampling), jsonValue(reference.constrainedSampling));
}

function matchesDirect(addition: Addition | undefined, reference: RecordedTool, scriptDescription: string | undefined): boolean {
    if (!addition) return false;
    const { tool } = addition;
    return matchesDeclaration(tool, reference, tool.description === scriptDescription ? reference.description : tool.description);
}

function matchesRegistration(live: ToolInfo | undefined, recorded: RecordedTool): boolean {
    return live !== undefined && live.sourceInfo.path === recorded.sourcePath && live.reachesTools === recorded.reachesTools &&
        live.parameters === recorded.parameters && live.description === recorded.description && live.exposure === "direct" && recorded.exposure === "direct";
}

function findScriptCollisions(builtins: Builtins, loadout: ToolLoadout, names: readonly string[]): Collisions | undefined {
    // Probe only names with the same literal prefix and suffix. Let Pi render their script keys.
    const parts = names.map((name) => name.split("_"));
    const candidates = loadout.callable.filter(({ name }) => parts.some(([prefix, suffix]) => name.startsWith(prefix) && name.endsWith(suffix)));
    if (candidates.every(({ name }) => names.includes(name))) return;
    const keysByName = scriptKeys(builtins.renderIsolated, candidates.map(asSectionTool));
    const keys = new Set<string>();
    const ambiguous = new Map<string, ToolLoadout["callable"][number]>();
    for (const tool of candidates) {
        const key = keysByName.get(tool.name);
        if (key !== undefined && key !== tool.name && names.includes(key)) {
            keys.add(key);
            ambiguous.set(tool.name, tool);
        }
    }
    if (keys.size === 0) return;
    for (const tool of candidates) if (keys.has(tool.name)) ambiguous.set(tool.name, tool);
    const descriptions = builtins.renderDirect({ ...loadout, declared: candidates, callable: candidates, getExposure: () => "direct" })?.descriptions;
    return { keys, ambiguous, descriptions };
}

function projectMessages(
    messages: ContextWithSystemEvent["messages"], projectAddition: (addition: Addition) => Tool, codemodeSection: string | undefined, omitMcpSection: boolean,
): ContextWithSystemEvent["messages"] {
    // 2026-12-09 (Pi 1.9.0): Pi can hide the paired carrier after this hook. Keep native tool_search declared, with its guidance.
    const carrier = sectionCarrier(messages);
    return messages.map((message, messageIndex) => {
        if (message.role !== "system") return message;
        const { toolsAdded, sections, ...rest } = message;
        let projected: SystemMessage["sections"] = sections;
        if (sections) {
            projected = Object.fromEntries(Object.entries(sections).flatMap(([key, value]): [string, string | null][] => {
                if (omitMcpSection && key === MCP_SECTION) return [];
                if (key !== CODEMODE || value === null) return [[key, value]];
                return messageIndex === carrier && codemodeSection !== undefined ? [[key, codemodeSection]] : [];
            }));
        }
        return {
            ...rest,
            ...(toolsAdded && { toolsAdded: toolsAdded.map((tool, additionIndex) => projectAddition({ tool, messageIndex, additionIndex })) }),
            ...(projected && { sections: projected }),
        };
    });
}

function isPosition(addition: Addition, effective: Addition | undefined): boolean {
    return addition.messageIndex === effective?.messageIndex && addition.additionIndex === effective.additionIndex;
}

class DiscoveryPresentation {
    private loadout: ToolLoadout | undefined;
    private readonly pair = new Map<string, RecordedTool>();
    private readonly pi: ExtensionAPI;
    private readonly agentDir: string;
    private readonly builtins: Builtins;

    constructor(pi: ExtensionAPI, agentDir: string, builtins: Builtins) {
        this.pi = pi;
        this.agentDir = agentDir;
        this.builtins = builtins;
    }

    readonly prepareLoadout: PrepareLoadout = (loadout) => {
        this.loadout = loadout;
        return undefined;
    };

    recordPair(definitions: readonly PairDefinition[]): void {
        this.pair.clear();
        const registry = new Map(this.pi.getAllTools().map((tool) => [tool.name, tool]));
        for (const { name, parameters, description, exposure, reachesTools } of definitions) {
            if (name !== FIND_TOOLS && name !== LOAD_TOOLS) continue;
            const live = registry.get(name);
            if (live && typeof reachesTools === "function" && live.reachesTools === reachesTools) {
                this.pair.set(name, { name, parameters, description, exposure, reachesTools, sourcePath: live.sourceInfo.path });
            }
        }
    }

    project(event: ContextWithSystemEvent): ContextEventResult | undefined {
        const { loadout } = this;
        const find = this.pair.get(FIND_TOOLS);
        const load = this.pair.get(LOAD_TOOLS);
        if (!loadout) return;
        const active = new Set(this.pi.getActiveTools());
        const registry = new Map(this.pi.getAllTools().map((tool) => [tool.name, tool]));
        const ownsFind = find && active.has(FIND_TOOLS) && matchesRegistration(registry.get(FIND_TOOLS), find);
        const ownsLoad = load && active.has(LOAD_TOOLS) && matchesRegistration(registry.get(LOAD_TOOLS), load);
        if (!ownsFind && !ownsLoad) return;
        const codemodeActive = active.has(CODEMODE);
        if (codemodeActive && registry.get(CODEMODE)?.sourceInfo.path !== "builtin:codemode") return;
        const isolated = codemodeActive && this.pi.getSettings().codemode?.mode === "only";

        const { builtins } = this;
        const isBuiltinCodemode = (tool: Tool) => matchesDeclaration(tool, builtins.codemode);
        const current = replayDeclarations(event.messages);
        const codemode = current.get(CODEMODE);
        const effectiveCodemode = codemode && isBuiltinCodemode(codemode.tool) ? codemode : undefined;
        if (codemodeActive) {
            const names = [ownsFind ? FIND_TOOLS : "", ownsLoad ? LOAD_TOOLS : ""].filter(Boolean);
            const collisions = findScriptCollisions(builtins, loadout, names);
            if (collisions) return this.projectCollisions(event, registry, active, collisions, isBuiltinCodemode, effectiveCodemode);
        }
        if (!ownsFind || !ownsLoad) return;
        const directFind = current.get(FIND_TOOLS);
        if (isolated) {
            if (!effectiveCodemode || sectionCarrier(event.messages) === undefined) return;
        } else {
            const descriptions = builtins.renderDirect({
                ...loadout,
                declared: loadout.declared.filter(({ name }) => this.pair.has(name)),
                callable: loadout.callable.filter(({ name }) => this.pair.has(name)),
            })?.descriptions;
            if (!matchesDirect(directFind, find, descriptions?.[FIND_TOOLS]) || !matchesDirect(current.get(LOAD_TOOLS), load, descriptions?.[LOAD_TOOLS])) return;
        }

        const summary = formatMcpSummaries(readMcpSummaries(this.agentDir));
        const suffix = summary ? `\n\n${LOAD_GUIDANCE}\n\n${summary}` : `\n\n${LOAD_GUIDANCE}`;
        const section = isolated ? this.renderPairedSection(registry, active, suffix) : undefined;
        if (isolated && !section) return;

        const withoutApi = builtins.codemode.description.split("\n").filter((line) => line !== builtins.apiLine).join("\n");
        // Without the paired section, scripts call only the offered tools and the names find_tools returns.
        const description = isolated ? withoutApi : withoutApi.replace(SECTION_REFERENCE, "");
        const messages = projectMessages(event.messages, (addition) => {
            const { tool } = addition;
            if (!isolated && isPosition(addition, directFind)) {
                return { ...tool, description: `${find.description}${suffix}${tool.description.slice(find.description.length)}` };
            }
            if (matchesDeclaration(tool, builtins.toolSearch)) return { ...tool, description: builtins.toolSearchDescription };
            return tool.name === CODEMODE && isBuiltinCodemode(tool) ? { ...tool, description } : tool;
        }, section, true);
        return { messages };
    }

    /**
     * The `codemode` section without indirect tools, which find_tools and load_tools reach instead. Only the active
     * `direct` tools remain, each with its declaration. MCP tools lose their namespaces, so the MCP list after find_tools
     * is the only mention of MCP servers. Pending namespaces are omitted; find_tools waits for them. The namespace heading
     * no longer points to `api()`.
     */
    private renderPairedSection(registry: Map<string, ToolInfo>, active: ReadonlySet<string>, suffix: string): string | undefined {
        const tools = [...registry.values()].filter(({ exposure }) => !isIndirect(exposure)).map((tool): SectionTool => {
            if (tool.name === FIND_TOOLS) return { ...tool, description: tool.description + suffix };
            if (tool.sourceInfo.path !== "builtin:mcp") return tool;
            const { namespace: _namespace, ...rest } = tool;
            return rest;
        });
        const section = this.builtins.renderIsolated(tools, active);
        if (!section || !hasPairDeclarations(section, tools)) return;
        return section.split("\n").map((line) => line === this.builtins.namespaceHeading ? NAMESPACE_HEADING : line).join("\n");
    }

    private projectCollisions(
        event: ContextWithSystemEvent, registry: Map<string, ToolInfo>, active: ReadonlySet<string>, { keys, ambiguous, descriptions }: Collisions,
        isBuiltinCodemode: (tool: Tool) => boolean, effectiveCodemode: Addition | undefined,
    ): ContextEventResult {
        // 2026-12-09 (Pi 1.9.0): the first callable tool wins a shared script key. Omit ambiguous listings, not executable tools.
        const warning = `Ambiguous codemode keys: ${[...keys].map((key) => `\`${key}\``).join(", ")}. Do not call these keys from scripts.`;
        const section = this.builtins.renderNative([...registry.values()].filter(({ name }) => !ambiguous.has(name)), active, this.pi.getPendingNamespaces());
        const messages = projectMessages(event.messages, (addition) => {
            const { tool } = addition;
            if (isBuiltinCodemode(tool)) {
                return isPosition(addition, effectiveCodemode) ? { ...tool, description: `${tool.description}\n\n${warning}` } : tool;
            }
            const original = ambiguous.get(tool.name);
            if (original && tool.description === descriptions?.[tool.name] && matchesDeclaration(tool, original, original.description)) {
                return { ...tool, description: original.description };
            }
            return tool;
        }, section, false);
        return { messages };
    }
}

export async function createDiscoveryPresentation(pi: ExtensionAPI, agentDir: string, definitions: readonly RenderProbeTool[]): Promise<DiscoveryPresentation> {
    return new DiscoveryPresentation(pi, agentDir, await captureDiscoveryDefinitions(pi, definitions));
}
