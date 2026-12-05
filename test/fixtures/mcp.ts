import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeJson, type workspace } from "./pi-host.ts";

export function fakeMcp(paths: ReturnType<typeof workspace>, server: string, options: {
    names?: string[]; held?: boolean; watch?: boolean; disconnect?: boolean;
} = {}) {
    const configFile = join(paths.root, `${server}-command-canary.json`);
    const gate = join(paths.root, `${server}.ready`);
    const log = join(paths.root, `${server}.rpc`);
    writeJson(configFile, options);
    const release = () => writeFileSync(gate, "");
    if (!options.held) release();
    return {
        config: { command: process.execPath, args: [fileURLToPath(new URL("./mcp-server.mjs", import.meta.url)), configFile, gate, log],
            env: { DISCOVERY_TEST_CANARY: "MCP_ENV_CANARY" } },
        release,
        withdraw: () => writeFileSync(`${gate}.withdraw`, ""),
        methods: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
    };
}
