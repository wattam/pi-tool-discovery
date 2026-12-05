import { isDeepStrictEqual } from "node:util";
import type { Tool } from "@earendil-works/pi-ai";
import {
    createCodemodeExtension,
    type ContextEventResult, type ContextWithSystemEvent, type ExtensionAPI, type ExtensionFactory, type ToolDefinition, type ToolInfo, type ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import { FIND_TOOLS, isIndirect, isRecord, LOAD_TOOLS } from "./catalog.ts";
import { formatMcpSummaries, readMcpSummaries } from "./mcp-summary.ts";

export type PrepareLoadout = NonNullable<ToolDefinition["prepareLoadout"]>;
type PairDefinition = Pick<ToolDefinition, "name" | "parameters" | "description" | "exposure" | "reachesTools">;
type RecordedTool = PairDefinition & { sourcePath: string };
type RenderProbeTool = Pick<ToolDefinition, "name" | "label" | "parameters" | "description" | "outputSchema">;

const CODEMODE = "codemode";
const LOAD_GUIDANCE = "To get schemas for the tools you intend to use, pass only their exact names to load_tools.";
const NESTED_HEADING = "\n\nNested tools:";
const DISCOVERY_IDENTIFIERS = [/\bALL_TOOLS\b/, /\bsearchTools\b/, /\bdescribeTool\b/, /\bdescribeNamespace\b/];
export const INCOMPATIBLE_DISCOVERY = "pi-tool-discovery disabled: incompatible Pi discovery definitions.";

function discoveryBullet(description: string): string | undefined {
    const globals = description.split("\n\n").find((section) => section.startsWith("Globals:\n"));
    const bullets = globals?.split("\n").filter((line) => line.startsWith("- ") && DISCOVERY_IDENTIFIERS.every((id) => id.test(line)));
    return bullets?.length === 1 ? bullets[0] : undefined;
}

async function captureDefinition(pi: ExtensionAPI, factory: ExtensionFactory, name: string): Promise<ToolDefinition> {
    const definitions: ToolDefinition[] = [];
    const captureApi = new Proxy({} as ExtensionAPI, {
        get(_target, key) {
            if (key === "registerTool") return (definition: ToolDefinition) => { definitions.push(definition); };
            if (key === "getSettings") return () => pi.getSettings();
            throw new Error(INCOMPATIBLE_DISCOVERY);
        },
        set() {
            throw new Error(INCOMPATIBLE_DISCOVERY);
        },
    });
    await factory(captureApi);
    const definition = definitions.find((tool) => tool.name === name);
    if (definition?.exposure !== "model-only" || !isRecord(definition.parameters) || definition.parameters.type !== "object" ||
        typeof definition.description !== "string" || !definition.description) throw new Error(INCOMPATIBLE_DISCOVERY);
    return definition;
}

async function captureDiscoveryDefinitions(pi: ExtensionAPI, definitions: readonly RenderProbeTool[]) {
    try {
        const codemode = await captureDefinition(pi, createCodemodeExtension(), CODEMODE);
        const direct = await captureDefinition(pi, createCodemodeExtension({ mode: "on" }), CODEMODE);
        const isolated = await captureDefinition(pi, createCodemodeExtension({ mode: "only", inlineBudget: Number.MAX_SAFE_INTEGER }), CODEMODE);
        const bullet = discoveryBullet(baseCodemode(codemode.description));
        const render = codemode.prepareLoadout;
        const renderDirect = direct.prepareLoadout;
        const renderIsolated = isolated.prepareLoadout;
        if (!bullet || typeof render !== "function" || typeof renderDirect !== "function" || typeof renderIsolated !== "function") {
            throw new Error(INCOMPATIBLE_DISCOVERY);
        }
        const tools = definitions.map(({ name, label, parameters, description, outputSchema }) => ({
            name, label, parameters, description, outputSchema,
            async execute(): Promise<never> { throw new Error(INCOMPATIBLE_DISCOVERY); },
        }));
        const probe: ToolLoadout = {
            declared: tools, callable: tools, registered: tools,
            getExposure: () => "direct",
            getNamespace: () => undefined,
            getPromptGuidelines: () => [],
        };
        if (!renderPairedCatalog(renderIsolated, probe, `\n\n${LOAD_GUIDANCE}`)) throw new Error(INCOMPATIBLE_DISCOVERY);
        const shadowed = [...tools, ...tools.map((tool) => ({ ...tool, name: tool.name.replace("_", "-") }))];
        const collisions = findScriptCollisions(renderDirect, { ...probe, callable: shadowed }, [FIND_TOOLS, LOAD_TOOLS]);
        if (collisions?.keys.size !== tools.length) throw new Error(INCOMPATIBLE_DISCOVERY);
        return { codemode, bullet, render, renderDirect, renderIsolated };
    } catch {
        throw new Error(INCOMPATIBLE_DISCOVERY);
    }
}

type Addition = { tool: Tool; messageIndex: number; additionIndex: number };
type DeclarationReference = Pick<ToolDefinition, "name" | "parameters" | "description" | "constrainedSampling">;

function replayDeclarations(messages: ContextWithSystemEvent["messages"]): Map<string, Addition> {
    const declarations = new Map<string, Addition>();
    messages.forEach((message, messageIndex) => {
        if (message.role !== "system") return;
        for (const { name } of message.toolsRemoved ?? []) declarations.delete(name);
        message.toolsAdded?.forEach((tool, additionIndex) => declarations.set(tool.name, { tool, messageIndex, additionIndex }));
    });
    return declarations;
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

function extractCatalog(description: string | undefined): string {
    if (typeof description !== "string") return "";
    const start = description.indexOf(NESTED_HEADING);
    return start < 0 ? "" : description.slice(start + NESTED_HEADING.length).trim();
}

function isPairName(name: string): boolean {
    return name === FIND_TOOLS || name === LOAD_TOOLS;
}

function renderPairedCatalog(render: PrepareLoadout, loadout: ToolLoadout, suffix: string): string | undefined {
    const callable = loadout.callable.filter(({ name }) => isPairName(name)).map((tool) =>
        tool.name === FIND_TOOLS ? { ...tool, description: tool.description + suffix } : tool);
    const catalog = extractCatalog(render({ ...loadout, callable })?.descriptions?.[CODEMODE]);
    const sections = catalog.split(/^### /m);
    for (const name of [FIND_TOOLS, LOAD_TOOLS]) {
        const tool = callable.find((entry) => entry.name === name);
        if (!tool || !sections.some((section) => section.startsWith(`\`${name}\`\n${tool.description.trim()}\n\n`) &&
            section.includes(`\ndeclare const tools: { ${name}(args: `))) return;
    }
    return catalog;
}

function findScriptCollisions(render: PrepareLoadout, loadout: ToolLoadout, names: readonly string[]) {
    // Probe only names with the same literal prefix and suffix. Let Pi render their script keys.
    const parts = names.map((name) => name.split("_"));
    const candidates = loadout.callable.filter(({ name }) => parts.some(([prefix, suffix]) => name.startsWith(prefix) && name.endsWith(suffix)));
    if (candidates.every(({ name }) => names.includes(name))) return;
    const descriptions = render({ ...loadout, declared: candidates, callable: candidates, getExposure: () => "direct" })?.descriptions;
    const keys = new Set<string>();
    const ambiguous = new Map<string, ToolLoadout["callable"][number]>();
    for (const tool of candidates) {
        for (const key of names) {
            if (key !== tool.name && descriptions?.[tool.name]?.startsWith(`${tool.description.trim()}\n\nCodemode: \`tools.${key}(args)\``)) {
                keys.add(key);
                ambiguous.set(tool.name, tool);
            }
        }
    }
    if (keys.size === 0) return;
    for (const tool of candidates) if (keys.has(tool.name)) ambiguous.set(tool.name, tool);
    return { keys, ambiguous, descriptions };
}

function baseCodemode(description: string): string {
    return description.split(NESTED_HEADING, 1)[0];
}

function withCatalog(base: string, catalog: string): string {
    return catalog ? `${base}${NESTED_HEADING}\n\n${catalog}` : base;
}

function isPosition(addition: Addition, effective: Addition | undefined): boolean {
    return addition.messageIndex === effective?.messageIndex && addition.additionIndex === effective.additionIndex;
}

function projectMessages(
    messages: ContextWithSystemEvent["messages"], projectAddition: (addition: Addition) => Tool, omitMcpSection = false,
): ContextWithSystemEvent["messages"] {
    // 2026-12-05 (Pi 1.8.0): Pi can hide the paired carrier after this hook. Preserve native tool_search and its guidance.
    return messages.map((message, messageIndex) => {
        if (message.role !== "system") return message;
        const { toolsAdded, sections, ...rest } = message;
        const kept = omitMcpSection && sections && Object.hasOwn(sections, "mcp_servers")
            ? Object.fromEntries(Object.entries(sections).filter(([key]) => key !== "mcp_servers")) : sections;
        return {
            ...rest,
            ...(toolsAdded && { toolsAdded: toolsAdded.map((tool, additionIndex) => projectAddition({ tool, messageIndex, additionIndex })) }),
            ...(kept && { sections: kept }),
        };
    });
}

class DiscoveryPresentation {
    private loadout: ToolLoadout | undefined;
    private readonly pair = new Map<string, RecordedTool>();
    private readonly managedServers: Set<string>;
    private readonly pi: ExtensionAPI;
    private readonly agentDir: string;
    private readonly builtins: Awaited<ReturnType<typeof captureDiscoveryDefinitions>>;

    constructor(pi: ExtensionAPI, agentDir: string, builtins: Awaited<ReturnType<typeof captureDiscoveryDefinitions>>) {
        this.pi = pi;
        this.agentDir = agentDir;
        this.builtins = builtins;
        this.managedServers = new Set(readMcpSummaries(agentDir).map(({ name }) => name));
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
        const codemodeReference = { ...builtins.codemode, description: baseCodemode(builtins.codemode.description) };
        const isBuiltinCodemode = (tool: Tool) => matchesDeclaration(tool, codemodeReference, baseCodemode(tool.description));
        const current = replayDeclarations(event.messages);
        const codemode = current.get(CODEMODE);
        const effectiveCodemode = codemode && isBuiltinCodemode(codemode.tool) ? codemode : undefined;
        if (codemodeActive) {
            const names = [ownsFind ? FIND_TOOLS : "", ownsLoad ? LOAD_TOOLS : ""].filter(Boolean);
            const collisions = findScriptCollisions(builtins.renderDirect, loadout, names);
            if (collisions) return this.projectCollisions(event, loadout, collisions, isBuiltinCodemode, effectiveCodemode);
        }
        if (!ownsFind || !ownsLoad) return;
        const directFind = current.get(FIND_TOOLS);
        if (isolated) {
            if (!effectiveCodemode) return;
        } else {
            const descriptions = builtins.renderDirect({
                ...loadout,
                declared: loadout.declared.filter(({ name }) => this.pair.has(name)),
                callable: loadout.callable.filter(({ name }) => this.pair.has(name)),
            })?.descriptions;
            if (!matchesDirect(directFind, find, descriptions?.[FIND_TOOLS]) || !matchesDirect(current.get(LOAD_TOOLS), load, descriptions?.[LOAD_TOOLS])) return;
        }

        const summaries = readMcpSummaries(this.agentDir);
        for (const { name } of summaries) this.managedServers.add(name);
        const summary = formatMcpSummaries(summaries);
        const suffix = summary ? `\n\n${LOAD_GUIDANCE}\n\n${summary}` : `\n\n${LOAD_GUIDANCE}`;
        const paired = isolated ? renderPairedCatalog(builtins.renderIsolated, loadout, suffix) : "";
        if (isolated && !paired) return;
        const ordinary = effectiveCodemode ? this.renderOrdinaryCatalog(loadout, registry) : "";
        const catalog = [paired, ordinary].filter(Boolean).join("\n\n");

        const messages = projectMessages(event.messages, (addition) => {
            const { tool } = addition;
            if (!isolated && isPosition(addition, directFind)) {
                return { ...tool, description: `${find.description}${suffix}${tool.description.slice(find.description.length)}` };
            }
            if (tool.name !== CODEMODE || !isBuiltinCodemode(tool)) return tool;
            const base = baseCodemode(tool.description).replace(`\n${builtins.bullet}`, "");
            return { ...tool, description: isPosition(addition, effectiveCodemode) ? withCatalog(base, catalog) : base };
        }, true);
        return { messages };
    }

    private projectCollisions(
        event: ContextWithSystemEvent, loadout: ToolLoadout, { keys, ambiguous, descriptions }: NonNullable<ReturnType<typeof findScriptCollisions>>,
        isBuiltinCodemode: (tool: Tool) => boolean, effectiveCodemode: Addition | undefined,
    ): ContextEventResult {
        // 2026-12-05 (Pi 1.8.0): the first callable tool wins a shared script key. Omit ambiguous listings, not executable tools.
        const warning = `Ambiguous codemode keys: ${[...keys].map((key) => `\`${key}\``).join(", ")}. Do not call these keys from scripts.`;
        const callable = loadout.callable.filter(({ name }) => !ambiguous.has(name));
        const catalog = effectiveCodemode ? extractCatalog(this.builtins.render({ ...loadout, callable })?.descriptions?.[CODEMODE]) : "";
        const messages = projectMessages(event.messages, (addition) => {
            const { tool } = addition;
            if (isBuiltinCodemode(tool)) {
                const base = baseCodemode(tool.description);
                return { ...tool, description: isPosition(addition, effectiveCodemode) ? withCatalog(`${base}\n\n${warning}`, catalog) : base };
            }
            const original = ambiguous.get(tool.name);
            if (original && tool.description === descriptions?.[tool.name] && matchesDeclaration(tool, original, original.description)) {
                return { ...tool, description: original.description };
            }
            return tool;
        });
        return { messages };
    }

    private renderOrdinaryCatalog(loadout: ToolLoadout, registry: Map<string, ToolInfo>): string {
        const renderingLoadout: ToolLoadout = {
            ...loadout,
            callable: loadout.callable.filter(({ name }) => !isPairName(name) && !isIndirect(loadout.getExposure(name))),
            getNamespace: (name) => {
                const namespace = loadout.getNamespace(name);
                if (!namespace || registry.get(name)?.sourceInfo.path !== "builtin:mcp") return namespace;
                // Pi's MCP registration records the exact configured server name as an alias.
                const managed = namespace.aliases?.some((alias) => this.managedServers.has(alias));
                if (!managed) return namespace;
                const { description: _description, ...rest } = namespace;
                return rest;
            },
        };
        return extractCatalog(this.builtins.render(renderingLoadout)?.descriptions?.[CODEMODE]);
    }
}

export async function createDiscoveryPresentation(pi: ExtensionAPI, agentDir: string, definitions: readonly RenderProbeTool[]): Promise<DiscoveryPresentation> {
    return new DiscoveryPresentation(pi, agentDir, await captureDiscoveryDefinitions(pi, definitions));
}
