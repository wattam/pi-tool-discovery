import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compareNames, isIndirect, isRecord, shortDescription } from "./catalog.ts";

export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";
export type McpSummary = { name: string; exposure: McpExposure; overrides: McpExposure[]; description: string };

function normalizeExposure(value: unknown): McpExposure | undefined {
    const exposure = value === "codemode-deferred" ? "codemode" : value;
    if (isIndirect(exposure) || exposure === "direct" || exposure === "hidden") return exposure;
}

export function readMcpSummaries(agentDir: string): McpSummary[] {
    let config: unknown;
    try {
        config = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8").replace(/^\uFEFF/, ""));
    } catch {
        return [];
    }
    if (!isRecord(config) || !isRecord(config.mcpServers)) return [];

    const summaries: McpSummary[] = [];
    for (const [name, server] of Object.entries(config.mcpServers)) {
        if (!/^[A-Za-z0-9_-]+$/.test(name) || !isRecord(server)) continue;
        if (Object.hasOwn(server, "enabled") && server.enabled !== true) continue;
        const exposure = normalizeExposure(Object.hasOwn(server, "exposure") ? server.exposure : "codemode");
        if (!exposure) continue;

        const overrides = new Set<McpExposure>();
        if (isRecord(server.toolExposure)) {
            for (const value of Object.values(server.toolExposure)) {
                const override = normalizeExposure(value);
                if (override) overrides.add(override);
            }
        }
        if (!isIndirect(exposure) && ![...overrides].some(isIndirect)) continue;

        summaries.push({
            name,
            exposure,
            overrides: [...overrides].sort(compareNames),
            description: typeof server.description === "string" ? shortDescription(server.description, 250) : "",
        });
    }
    return summaries.sort((a, b) => compareNames(a.name, b.name));
}

export function formatMcpSummaries(summaries: readonly McpSummary[]): string {
    if (summaries.length === 0) return "";
    return ["MCP servers:", ...summaries.map(({ name, exposure, overrides, description }) =>
        `- ${name} (default: ${exposure}${overrides.length ? `; overrides: ${overrides.join(", ")}` : ""})${description ? `: ${description}` : ""}`
    )].join("\n");
}
