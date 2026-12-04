/**
 * Plugin Bridge Connector
 *
 * Implements the same interface as FigmaDesktopConnector but talks to the
 * Figma plugin over WebSocket (PluginBridgeServer). No CDP / debug port needed.
 * Supports optional fileKey routing for multi-client scenarios.
 */
import { logger } from "./logger.js";
/** Bridge errors raised before the request was sent to any plugin (safe to retry). */
export function isNotSentError(msg) {
    return (msg.includes("No plugin connected for fileKey") ||
        msg.includes("plugin not connected") ||
        msg.startsWith("Failed to send request"));
}
/** Bridge errors raised after the request was sent (outcome unknown — never auto-retry). */
export function isSentButLostError(msg) {
    return msg.includes("Plugin bridge request") && msg.includes("failed:");
}
export class PluginBridgeConnector {
    constructor(bridge, fileKey) {
        this.bridge = bridge;
        this.fileKey = fileKey;
    }
    setFileKey(fileKey) {
        this.fileKey = fileKey;
    }
    async initialize() {
        logger.info("Plugin bridge connector initialized (no CDP)");
    }
    async getVariablesFromPluginUI(fileKey) {
        return this.bridge.request("getVariablesFromPluginUI", { fileKey }, this.fileKey ?? fileKey);
    }
    async getComponentFromPluginUI(nodeId) {
        return this.bridge.request("getComponentFromPluginUI", { nodeId }, this.fileKey);
    }
    async getVariables(fileKey) {
        return this.bridge.request("getVariables", { fileKey }, this.fileKey ?? fileKey);
    }
    async getComponentByNodeId(nodeId) {
        return this.bridge.request("getComponentByNodeId", { nodeId }, this.fileKey);
    }
    async executeCodeViaUI(code, timeout = 15000) {
        const MAX_RETRIES = 1;
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            try {
                return await this.bridge.request("executeCodeViaUI", { code, timeout }, this.fileKey);
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                // v1.10.0: retry ONLY when the code never reached the plugin. Once sent, a
                // dropped connection says nothing about whether it ran — re-sending could apply
                // the mutation twice (or, after a reconnect, in another file).
                if (isNotSentError(msg) && attempt < MAX_RETRIES) {
                    logger.warn({ attempt, error: msg }, "figma_execute: request not delivered, retrying after 1s");
                    await new Promise((r) => setTimeout(r, 1000));
                    continue;
                }
                if (isSentButLostError(msg)) {
                    throw new Error(`${msg} — EXECUTION_STATE_UNKNOWN: kod plugin'e ulaştı ama yanıt gelmeden bağlantı koptu; ` +
                        "değişiklik uygulanmış olabilir. Tekrar çalıştırmadan önce sonucu okuyarak doğrula.");
                }
                throw err;
            }
        }
        throw new Error("figma_execute: all retries exhausted");
    }
    async updateVariable(variableId, modeId, value) {
        return this.bridge.request("updateVariable", { variableId, modeId, value }, this.fileKey);
    }
    async createVariable(name, collectionId, resolvedType, options) {
        // Validate mutually exclusive scope combinations early (defense in depth)
        if (options?.scopes) {
            const fillScopes = [
                "FRAME_FILL",
                "SHAPE_FILL",
                "STROKE_COLOR",
                "TEXT_FILL",
                "FILL_COLOR",
            ];
            if (options.scopes.includes("ALL_FILLS") &&
                options.scopes.some((s) => fillScopes.includes(s))) {
                throw new Error("Scope conflict: ALL_FILLS cannot be combined with specific fill scopes. Use ALL_FILLS alone or use specific scopes (FRAME_FILL, SHAPE_FILL, TEXT_FILL, etc.).");
            }
        }
        return this.bridge.request("createVariable", { name, collectionId, resolvedType, options }, this.fileKey);
    }
    async createVariableCollection(name, options) {
        return this.bridge.request("createVariableCollection", { name, options }, this.fileKey);
    }
    async deleteVariable(variableId) {
        return this.bridge.request("deleteVariable", { variableId }, this.fileKey);
    }
    async deleteVariableCollection(collectionId) {
        return this.bridge.request("deleteVariableCollection", { collectionId }, this.fileKey);
    }
    async renameVariable(variableId, newName) {
        return this.bridge.request("renameVariable", { variableId, newName }, this.fileKey);
    }
    async addMode(collectionId, modeName) {
        return this.bridge.request("addMode", { collectionId, modeName }, this.fileKey);
    }
    async renameMode(collectionId, modeId, newName) {
        return this.bridge.request("renameMode", { collectionId, modeId, newName }, this.fileKey);
    }
    async refreshVariables() {
        return this.bridge.request("refreshVariables", {}, this.fileKey);
    }
    async getLocalComponents(opts) {
        const params = {};
        if (opts?.currentPageOnly !== undefined)
            params.currentPageOnly = opts.currentPageOnly;
        if (opts?.limit != null && opts.limit > 0)
            params.limit = opts.limit;
        return this.bridge.request("getLocalComponents", params, this.fileKey);
    }
    async searchLibraryAssets(opts) {
        const params = {};
        if (opts?.query)
            params.query = opts.query;
        if (opts?.assetTypes?.length)
            params.assetTypes = opts.assetTypes;
        if (opts?.limit != null && opts.limit > 0)
            params.limit = opts.limit;
        if (opts?.currentPageOnly === false)
            params.currentPageOnly = false;
        return this.bridge.request("searchLibraryAssets", params, this.fileKey);
    }
    async getCodeConnectHints(opts) {
        const params = {};
        if (opts?.nodeIds?.length)
            params.nodeIds = opts.nodeIds;
        if (opts?.scanCurrentPage)
            params.scanCurrentPage = true;
        if (typeof opts?.maxNodes === "number")
            params.maxNodes = opts.maxNodes;
        return this.bridge.request("getCodeConnectHints", params, this.fileKey);
    }
    async batchExportNodes(params) {
        return this.bridge.request("batchExportNodes", params, this.fileKey);
    }
    async instantiateComponent(componentKey, options) {
        return this.bridge.request("instantiateComponent", { componentKey, options }, this.fileKey);
    }
    async setNodeDescription(nodeId, description, descriptionMarkdown) {
        return this.bridge.request("setNodeDescription", { nodeId, description, descriptionMarkdown }, this.fileKey);
    }
    async addComponentProperty(nodeId, propertyName, type, defaultValue, options) {
        return this.bridge.request("addComponentProperty", { nodeId, propertyName, type, defaultValue, options }, this.fileKey);
    }
    async editComponentProperty(nodeId, propertyName, newValue) {
        return this.bridge.request("editComponentProperty", { nodeId, propertyName, newValue }, this.fileKey);
    }
    async deleteComponentProperty(nodeId, propertyName) {
        return this.bridge.request("deleteComponentProperty", { nodeId, propertyName }, this.fileKey);
    }
    async resizeNode(nodeId, width, height, withConstraints = true) {
        return this.bridge.request("resizeNode", { nodeId, width, height, withConstraints }, this.fileKey);
    }
    async moveNode(nodeId, x, y) {
        return this.bridge.request("moveNode", { nodeId, x, y }, this.fileKey);
    }
    async setNodeFills(nodeId, fills) {
        return this.bridge.request("setNodeFills", { nodeId, fills }, this.fileKey);
    }
    async setNodeStrokes(nodeId, strokes, strokeWeight) {
        return this.bridge.request("setNodeStrokes", { nodeId, strokes, strokeWeight }, this.fileKey);
    }
    async setNodeOpacity(nodeId, opacity) {
        return this.bridge.request("setNodeOpacity", { nodeId, opacity }, this.fileKey);
    }
    async setNodeCornerRadius(nodeId, radius) {
        return this.bridge.request("setNodeCornerRadius", { nodeId, radius }, this.fileKey);
    }
    async cloneNode(nodeId) {
        return this.bridge.request("cloneNode", { nodeId }, this.fileKey);
    }
    async deleteNode(nodeId) {
        return this.bridge.request("deleteNode", { nodeId }, this.fileKey);
    }
    async renameNode(nodeId, newName) {
        return this.bridge.request("renameNode", { nodeId, newName }, this.fileKey);
    }
    async setTextContent(nodeId, text, options) {
        return this.bridge.request("setTextContent", { nodeId, text, options }, this.fileKey);
    }
    async createChildNode(parentId, nodeType, properties) {
        return this.bridge.request("createChildNode", { parentId, nodeType, properties }, this.fileKey);
    }
    async captureScreenshot(nodeId, options) {
        return this.bridge.request("captureScreenshot", { nodeId, options }, this.fileKey);
    }
    /**
     * v1.8.1+: Clone a source screen and adapt it to a target device dimension.
     * Preserves library instances, bound variables, and auto-layout where possible.
     */
    async cloneScreenToDevice(params) {
        return this.bridge.request("cloneScreenToDevice", params, this.fileKey);
    }
    /**
     * v1.8.1+: Validate a screen against design-system discipline criteria.
     * Returns a DS compliance score + violation list.
     * v1.9.4: `detailed: true` adds hardcoded samples, overflow analysis, and primitive fallback list.
     */
    async validateScreen(params) {
        return this.bridge.request("validateScreen", params, this.fileKey);
    }
    /**
     * v1.9.4: Full DS compliance scan — detailed coverage breakdown with hardcoded samples,
     * overflow detection, and primitive fallback list. Calls validateScreen with detailed=true.
     */
    async scanDsCompliance(params) {
        return this.bridge.request("validateScreen", {
            nodeId: params.nodeId,
            minScore: params.threshold,
            expectedDs: params.expectedDs,
            detailed: true,
        }, this.fileKey);
    }
    /**
     * v1.9.7: Create minimal Design System (variables + text styles + components).
     * Plugin handler CREATE_MINI_DS — 2-phase batched (variables first, components second).
     */
    async createMiniDs(params) {
        return this.bridge.request("createMiniDs", params, this.fileKey);
    }
    async setInstanceProperties(nodeId, properties) {
        return this.bridge.request("setInstanceProperties", { nodeId, properties }, this.fileKey);
    }
    async getDocumentStructure(depth, verbosity, opts) {
        const params = {
            depth: depth ?? 1,
            verbosity: verbosity ?? "summary",
        };
        if (opts?.excludeScreenshot !== undefined)
            params.excludeScreenshot = opts.excludeScreenshot;
        if (opts?.includeLayout !== undefined)
            params.includeLayout = opts.includeLayout;
        if (opts?.includeVisual !== undefined)
            params.includeVisual = opts.includeVisual;
        if (opts?.includeTypography !== undefined)
            params.includeTypography = opts.includeTypography;
        if (opts?.includeCodeReady !== undefined)
            params.includeCodeReady = opts.includeCodeReady;
        if (opts?.outputHint !== undefined)
            params.outputHint = opts.outputHint;
        if (opts?.deepRead === true)
            params.deepRead = true;
        return this.bridge.request("getDocumentStructure", params, this.fileKey);
    }
    async getNodeContext(nodeId, depth, verbosity, opts) {
        // v1.8.0: Aligned with MCP tool defaults (depth=1, verbosity=summary)
        // for context safety. Pre-v1.8.0 was depth=2, verbosity=standard.
        const params = {
            nodeId,
            depth: depth ?? 1,
            verbosity: verbosity ?? "summary",
        };
        if (opts?.excludeScreenshot !== undefined)
            params.excludeScreenshot = opts.excludeScreenshot;
        if (opts?.includeLayout !== undefined)
            params.includeLayout = opts.includeLayout;
        if (opts?.includeVisual !== undefined)
            params.includeVisual = opts.includeVisual;
        if (opts?.includeTypography !== undefined)
            params.includeTypography = opts.includeTypography;
        if (opts?.includeCodeReady !== undefined)
            params.includeCodeReady = opts.includeCodeReady;
        if (opts?.outputHint !== undefined)
            params.outputHint = opts.outputHint;
        if (opts?.deepRead === true)
            params.deepRead = true;
        return this.bridge.request("getNodeContext", params, this.fileKey);
    }
    async getLocalStyles(verbosity) {
        return this.bridge.request("getLocalStyles", { verbosity: verbosity ?? "summary" }, this.fileKey);
    }
    async getConsoleLogs(limit = 50) {
        const res = (await this.bridge.request("getConsoleLogs", { limit }, this.fileKey));
        // The UI already unwraps `data`; accept both shapes so old and new plugin UIs work (v1.9.16)
        if (Array.isArray(res?.logs))
            return res;
        const inner = res?.data;
        if (Array.isArray(inner?.logs))
            return inner;
        return { logs: [], total: 0 };
    }
    async clearConsole() {
        await this.bridge.request("clearConsole", {}, this.fileKey);
    }
    async batchCreateVariables(items) {
        const res = await this.bridge.request("batchCreateVariables", { items }, this.fileKey);
        return (res ?? { created: [], failed: [] });
    }
    async batchUpdateVariables(items) {
        const res = await this.bridge.request("batchUpdateVariables", { items }, this.fileKey);
        return (res ?? { updated: [], failed: [] });
    }
    async setupDesignTokens(payload) {
        const tokens = Array.isArray(payload.tokens)
            ? payload.tokens
            : Object.entries(payload.tokens || {}).map(([name, v]) => typeof v === "object" && v !== null && "type" in v
                ? { name, ...v }
                : { name, type: "STRING", value: v });
        return this.bridge.request("setupDesignTokens", {
            collectionName: payload.collectionName,
            modes: payload.modes,
            tokens,
        }, this.fileKey);
    }
    async arrangeComponentSet(nodeIds) {
        const res = (await this.bridge.request("arrangeComponentSet", { nodeIds }, this.fileKey));
        const data = res?.data;
        return (data ?? {
            nodeId: res?.nodeId ?? "",
            name: res?.name ?? "",
        });
    }
    // ── Read-everything messages (read-only; see src/tools/read-everything.ts) ──
    // Server-side timeout = the plugin UI timeout + margin, so the plugin's own
    // { timedOut:true } reply (UI timeout) always arrives before the bridge gives up.
    async getNodeJson(params) {
        return this.bridge.request("getNodeJson", params, this.fileKey, 150000);
    }
    async getImageBytes(params) {
        return this.bridge.request("getImageBytes", params, this.fileKey, 90000);
    }
    async getSelection(params) {
        return this.bridge.request("getSelection", params, this.fileKey, 30000);
    }
    async getAnnotations(params) {
        return this.bridge.request("getAnnotations", params, this.fileKey, 90000);
    }
    async getDevResources(params) {
        return this.bridge.request("getDevResources", params, this.fileKey, 60000);
    }
    async getMeasurements(params) {
        return this.bridge.request("getMeasurements", params, this.fileKey, 60000);
    }
    async getTextSegments(params) {
        return this.bridge.request("getTextSegments", params, this.fileKey, 60000);
    }
    async getPluginData(params) {
        return this.bridge.request("getPluginData", params, this.fileKey, 60000);
    }
    async getReactions(params) {
        return this.bridge.request("getReactions", params, this.fileKey, 90000);
    }
    async dispose() {
        logger.info("Plugin bridge connector disposed");
    }
}
//# sourceMappingURL=plugin-bridge-connector.js.map