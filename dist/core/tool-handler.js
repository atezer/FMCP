/**
 * Tool-handler wrapper without side effects (importing this module starts no server), so tests
 * can exercise the error path that every registered tool goes through.
 */
import { toolErrorBody } from "./plugin-bridge-server.js";
/** Wrap a tool handler with try-catch to prevent unhandled rejections. */
export function safeToolHandler(handler) {
    return async (params) => {
        try {
            return await handler(params);
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(toolErrorBody(err)),
                    },
                ],
                isError: true,
            };
        }
    };
}
//# sourceMappingURL=tool-handler.js.map