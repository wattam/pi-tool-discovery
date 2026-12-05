import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [configPath, gate, log] = process.argv.slice(2);
const options = JSON.parse(readFileSync(configPath, "utf8"));
const tools = (options.names ?? ["read"]).map((name) => ({
    name,
    description: `Read fixture ${name}.`,
    inputSchema: { type: "object", properties: { mcp_schema_canary: { type: "string" } } },
}));
const input = createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
for await (const line of input) {
    const { id, method } = JSON.parse(line);
    appendFileSync(log, `${method}\n`);
    if (method === "initialize") {
        while (!existsSync(gate)) await delay(10);
        send({ id, result: {
            protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "test-server", version: "1" }, instructions: "MCP_CONNECTION_INSTRUCTIONS_CANARY",
        } });
    } else if (method === "tools/list") {
        send({ id, result: { tools: existsSync(`${gate}.withdraw`) ? [] : tools } });
        if (options.disconnect) setTimeout(() => {
            appendFileSync(log, `fixture:closing:${process.pid}\n`);
            process.exit(0);
        }, 150);
        if (options.watch) {
            const poll = setInterval(() => {
                if (!existsSync(`${gate}.withdraw`)) return;
                clearInterval(poll);
                send({ method: "notifications/tools/list_changed" });
            }, 10);
        }
    } else if (method === "tools/call") {
        send({ id, result: { content: [{ type: "text", text: "fixture MCP result" }] } });
    } else if (id !== undefined) {
        send({ id, error: { code: -32601, message: "Unsupported fixture method" } });
    }
}
