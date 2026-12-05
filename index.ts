import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createDiscoveryPresentation, INCOMPATIBLE_DISCOVERY, type PrepareLoadout } from "./presentation.ts";
import { createFindTool, createLoadTool } from "./tools.ts";

function warn(ctx: ExtensionContext, message: string): void {
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else process.stderr.write(`${message}\n`);
}

export default function piToolDiscovery(pi: ExtensionAPI): void {
    let presentation: Awaited<ReturnType<typeof createDiscoveryPresentation>> | undefined;

    pi.on("session_start", async (_event, ctx) => {
        const { decisionModel } = pi.getSettings() as Record<string, unknown>;
        if (typeof decisionModel !== "string" || !decisionModel.trim()) {
            warn(ctx, 'pi-tool-discovery disabled: set "decisionModel" in settings.json to an OpenRouter classifier model ID.');
            return;
        }
        const model = ctx.modelRegistry.findOfType("classifier", "openrouter", decisionModel.trim());
        if (!model) {
            warn(ctx, 'pi-tool-discovery disabled: "decisionModel" does not identify an OpenRouter classifier.');
            return;
        }
        if (!ctx.modelRegistry.getProviderAuthStatus("openrouter").configured) {
            warn(ctx, "pi-tool-discovery disabled: no OpenRouter credential. Run /login openrouter, then /reload.");
            return;
        }
        const prepareLoadout: PrepareLoadout = (loadout) => presentation?.prepareLoadout(loadout);
        const findTool = createFindTool(pi, model, prepareLoadout);
        const loadTool = createLoadTool(pi, prepareLoadout);
        try {
            presentation = await createDiscoveryPresentation(pi, getAgentDir(), [findTool, loadTool]);
        } catch {
            warn(ctx, INCOMPATIBLE_DISCOVERY);
            return;
        }
        pi.registerTool(findTool);
        pi.registerTool(loadTool);
        presentation.recordPair([findTool, loadTool]);
    });

    pi.on("context_with_system", (event) => presentation?.project(event));
    pi.on("session_shutdown", () => { presentation = undefined; });
}
