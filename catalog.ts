import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const FIND_TOOLS = "find_tools";
export const LOAD_TOOLS = "load_tools";

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isIndirect(exposure: unknown): exposure is "codemode" | "deferred" {
    return exposure === "codemode" || exposure === "deferred";
}

export function compareNames(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

export function shortDescription(text: string, maxChars: number): string {
    const [firstLine] = text.trim().split(/\r\n|[\n\r\u2028\u2029]/, 1);
    return [...firstLine].slice(0, maxChars).join("").trimEnd();
}

export function getDiscoveryCandidates(pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">): Map<string, string> {
    const tools = pi.getAllTools();
    const active = new Set(pi.getActiveTools());
    const candidates = new Map<string, string>();
    for (const tool of tools) {
        if (isIndirect(tool.exposure) && !active.has(tool.name)) {
            candidates.set(tool.name, shortDescription(tool.description, 240));
        }
    }
    return candidates;
}
