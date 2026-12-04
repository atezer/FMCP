/**
 * Plugin Bridge WebSocket Server
 *
 * Listens on a FIXED port for connections from the F-MCP ATezer Bridge plugin
 * (no CDP needed). Supports MULTIPLE simultaneous plugin connections
 * (e.g. Figma Desktop + FigJam browser + Figma browser — all on one port).
 * Each connected plugin identifies itself with a fileKey; requests are routed accordingly.
 *
 * Port strategy: smart auto-increment with coexistence.
 * - If the preferred port (default 5454) is occupied by a HEALTHY F-MCP bridge
 *   (active clients), the server skips to the next port (5455, 5456, …).
 * - If the port is occupied by a STALE F-MCP bridge (0 clients, uptime ≥ 30s),
 *   the server sends a /shutdown request and takes over.
 * - If the port is occupied by a non-F-MCP service or unresponsive process,
 *   the server skips to the next port.
 * - The Figma plugin scans all ports 5454–5470 automatically.
 */
import { type WebSocket } from "ws";
/**
 * v1.10.0: Which WebSocket/HTTP origins may talk to the bridge.
 * - undefined: non-browser clients (sibling bridges, Node tools)
 * - "null": sandboxed iframes — the Figma plugin UI sends exactly this (verified live)
 * - https://*.figma.com: in case Figma ever serves plugin UIs from its own origin
 * Any other browser origin (a regular web page) is rejected, unless
 * FMCP_BRIDGE_ALLOW_ANY_ORIGIN=1 is set as an escape hatch.
 */
export declare function isAllowedOrigin(origin: string | undefined): boolean;
/**
 * WebSocket close code (4000-4999 is the application range) sent to the OLD connection of a file when a
 * NEW one for the same file arrives. The plugin UI uses it to know "another window took this file" instead
 * of guessing from connection lifetimes. Must equal FMCP_CLOSE_REPLACED in f-mcp-plugin/ui.html.
 */
export declare const BRIDGE_CLOSE_REPLACED = 4001;
/** Random id of THIS bridge process, sent in `welcome` so a plugin can tell a restarted bridge from the same one. */
export declare const BRIDGE_INSTANCE_ID: `${string}-${string}-${string}-${string}-${string}`;
/**
 * Error for a plugin error reply. The message stays exactly the plugin's text; networkStalled / api /
 * waitedMs / restFallback (when the plugin sent them) become properties, so classifiers can read a flag
 * first and keep the text match only for an older plugin.
 */
export declare function pluginReplyError(msg: Record<string, unknown>): Error;
/**
 * The structured network-failure fields of a thrown Error (networkStalled / api / waitedMs / restFallback),
 * as a plain object for a tool's error envelope. Empty when the error carries none.
 */
export declare function networkFailureFields(err: unknown): Record<string, unknown>;
/** JSON body of a tool's error envelope: the message plus the structured network fields of the thrown Error. */
export declare function toolErrorBody(err: unknown): Record<string, unknown>;
export interface BridgeRequest {
    id: string;
    method: string;
    params?: Record<string, unknown>;
}
export interface BridgeResponse {
    id: string;
    result?: unknown;
    error?: string;
}
export interface ClientInfo {
    ws: WebSocket;
    clientId: string;
    fileKey: string | null;
    fileName: string | null;
    pluginVersion: string | null;
    alive: boolean;
    missedHeartbeats: number;
    connectedAt: number;
}
export interface ConnectedFileInfo {
    clientId: string;
    fileKey: string | null;
    fileName: string | null;
    pluginVersion: string | null;
    connectedAt: number;
}
/** Sibling bridge discovered on a neighbouring port (v1.10.2+). */
export interface SiblingBridgeInfo {
    port: number;
    /** null when the sibling is too old to report a version on /status. */
    version: string | null;
    clients: number;
    uptime: number;
    idleSeconds?: number;
    checkedAt: number;
}
/** Which connected file a request without explicit fileKey would be routed to. */
export interface RoutedTarget {
    clientId: string;
    fileKey: string | null;
    fileName: string | null;
}
export interface FigmaRestTokenInfo {
    token: string;
    setAt: number;
    /** First 8 hex chars of sha256(token): lets two sessions compare tokens without exposing one. */
    fingerprint: string;
    /** Which client / file set the token ("env", "plugin-ui:<file>", "mcp-tool:<client>"), when known. */
    setBy?: string;
    rateLimit?: {
        remaining: number;
        limit: number;
        resetAt: number;
    };
}
/** First 8 hex chars of sha256(token). Never returns or logs the token itself. */
export declare function tokenFingerprint(token: string): string;
export declare class PluginBridgeServer {
    private wss;
    private httpServer;
    private clients;
    private pending;
    private requestTimeoutMs;
    private heartbeatTimer;
    private auditLogPath;
    private clientIdCounter;
    /** v1.9.1+ Sibling bridge discovery state — cached list of active fmcp ports. */
    private knownSiblings;
    /** v1.10.2+: per-port details of the siblings above (version etc.). */
    private siblingInfo;
    /** v1.10.2+: listeners notified whenever the set of connected clients/files changes. */
    private clientsChangedListeners;
    private siblingProbeInterval;
    /** Figma REST API token (in-memory only, never written to disk). */
    private figmaRestToken;
    /** AI client name detected from parent process (Claude, Cursor, etc.) */
    private clientName;
    /** User/config preferred port (before clamp and fallback). */
    private readonly preferredPort;
    /** Ports scanned for sibling bridges (injectable so tests never touch real ports). */
    private readonly siblingPorts;
    /** v1.10.2+: true once at least one sibling probe has completed (K6). */
    private siblingsProbed;
    constructor(port: number, options?: {
        auditLogPath?: string;
        siblingPorts?: number[];
    });
    /** Detect AI client name from env vars (instant, no I/O). */
    private detectClientNameSync;
    /** Async detection via process tree walk — updates clientName in background. */
    private detectClientNameAsync;
    private port;
    /** Last error message when bridge could not bind (port conflict, etc.) */
    private startError;
    /**
     * v1.10.0: Bumped by stop(). Async bind/retry chains capture it and abandon
     * themselves when it changes, so a restart can't race an older chain.
     */
    private generation;
    private retryTimers;
    private relocateTimer;
    /** When the connected-client count last changed (for /status idleSeconds). */
    private lastClientChangeAt;
    /** setTimeout tracked for cancellation by stop(). */
    private later;
    start(): void;
    /** Get last startup error (null if running fine). */
    getStartError(): string | null;
    /** Stop current WebSocket server (if any) and restart on a new port. Returns when binding resolves or fails. Token is preserved across restart. */
    restart(newPort: number): Promise<{
        success: boolean;
        port: number;
        error?: string;
    }>;
    /** Async listen attempt — resolves when port binds successfully or all ports exhausted. */
    private tryListenAsync;
    /** Internal resolve callback for async listen flow. */
    private _listenResolve;
    /** Currently listening port (or preferred port if not yet listening). */
    getPort(): number;
    /** User/config preferred port before auto-increment fallback. */
    getPreferredPort(): number;
    /** Whether WebSocket server is actively listening. */
    isListening(): boolean;
    private generateClientId;
    private findClientByFileKey;
    /**
     * v1.10.2: subscribe to client set changes (connect, handshake "ready", disconnect).
     * Used by the MCP layer to drop response-cache entries that may belong to another file.
     * Returns an unsubscribe function.
     */
    onClientsChanged(cb: () => void): () => void;
    private notifyClientsChanged;
    /**
     * v1.10.2: the client a request with this fileKey (or none) is routed to right now.
     * Mirrors request() routing without sending anything. Null when nothing matches.
     */
    resolveRoutedClient(fileKey?: string): RoutedTarget | null;
    /** Number of requests awaiting a plugin response. */
    getPendingRequestCount(): number;
    /** v1.10.2: last known details of sibling bridges (other ports, other versions). */
    getSiblingBridges(): SiblingBridgeInfo[];
    private getDefaultClient;
    /**
     * v1.10.0: strict — when a fileKey is given, only that file's client is returned.
     * The old fallback to the most recent client could send writes to the wrong file.
     */
    private resolveClient;
    /**
     * v1.10.0: For mutating tools without an explicit target. Returns an error
     * message when more than one distinct file is connected (ambiguous target),
     * otherwise null. Disable with FMCP_REQUIRE_TARGET=0.
     */
    getAmbiguousTargetError(): string | null;
    /**
     * Wait for a client to become ready (fileKey populated via "ready" message).
     * Polls at 200ms intervals. Used to handle the race between plugin connection
     * and the first incoming MCP request.
     */
    waitForClient(fileKey?: string, timeoutMs?: number): Promise<ClientInfo | undefined>;
    private removeClient;
    /**
     * Probe a port via HTTP to determine if a live F-MCP bridge is already
     * running or if the port is held by a stale/dead process.
     * Returns "fmcp" | "other" | "dead".
     */
    private probePort;
    /**
     * Probe a live F-MCP bridge's /status endpoint to get its health info.
     * Returns { clients, uptime } or { -1, -1 } if the endpoint is unavailable
     * (e.g. older bridge version without /status).
     */
    private probeStatus;
    /**
     * v1.9.1+ Probe all sibling bridges in range (5454-5470) and return active fmcp ports.
     * Parallel probe, ~2-3s worst case. Errors are swallowed (silent — port inactive).
     * Node.js network errors stay in server stdout, NEVER leak to plugin browser DevTools.
     */
    private probeSiblingBridges;
    /** v1.10.2: has a sibling probe finished yet? (false → empty sibling info means "not known yet") */
    hasProbedSiblings(): boolean;
    /** v1.10.2: like probeSiblingBridges but returns per-port details (version, clients). Port list is injectable for tests. */
    probeSiblingInfo(ports: number[]): Promise<SiblingBridgeInfo[]>;
    /**
     * v1.9.1+ Broadcast activeBridges update to all connected plugin clients.
     * Used when periodic probe detects a new sibling (or one disappears).
     */
    private broadcastSiblingUpdate;
    /**
     * Send a POST /shutdown to an old F-MCP bridge. Calls onAccepted if the bridge
     * responds with 200, or onRefused otherwise. On error/timeout, assumes the bridge
     * may have already exited and calls onAccepted.
     */
    private sendShutdownRequest;
    /** Create an HTTP server with /shutdown, /status, and default F-MCP marker endpoints. */
    private createBridgeHttpServer;
    /**
     * Set up WebSocket server, heartbeat, client handling on a successfully bound HTTP server.
     * Called from both tryListenFixed and tryListenWithAutoIncrement on bind success.
     */
    private setupBridgeOnServer;
    /**
     * Try to bind starting from `port`, auto-incrementing through the valid range.
     * - Healthy F-MCP bridges (active clients) are skipped.
     * - Stale F-MCP bridges (0 clients, uptime ≥ 30s) are taken over.
     * - Freshly started bridges (0 clients, uptime < 30s) are skipped.
     * - Unknown/old-version bridges and non-F-MCP services are skipped.
     *
     * `_listenResolve` is called exactly once: on success or when all ports are exhausted.
     */
    private tryListenWithAutoIncrement;
    /**
     * Send a request to a plugin and wait for the response.
     * If fileKey is specified, routes to the client serving that file.
     * Otherwise routes to the most recently connected client.
     */
    request<T = unknown>(method: string, params?: Record<string, unknown>, fileKey?: string, timeoutMs?: number): Promise<T>;
    isConnected(fileKey?: string): boolean;
    listConnectedFiles(): ConnectedFileInfo[];
    connectedClientCount(): number;
    private rejectPendingForClient;
    private rejectAllPending;
    setFigmaRestToken(token: string, setBy?: string): void;
    clearFigmaRestToken(): void;
    /** Name of the AI client this bridge was started by (Claude, Cursor, ...; "MCP" when unknown). */
    getClientName(): string;
    getFigmaRestToken(): FigmaRestTokenInfo | null;
    updateRateLimit(remaining: number, limit: number, resetAt: number): void;
    stop(): void;
}
//# sourceMappingURL=plugin-bridge-server.d.ts.map