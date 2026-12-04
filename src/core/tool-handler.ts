/**
 * Tool-handler wrapper without side effects (importing this module starts no server), so tests
 * can exercise the error path that every registered tool goes through.
 */
import { toolErrorBody } from "./plugin-bridge-server.js";

/** Wrap a tool handler with try-catch to prevent unhandled rejections. */
export function safeToolHandler<T>(
	handler: (params: T) => Promise<{
		content: Array<{ type: "text"; text: string }>;
		isError?: boolean;
	}>,
) {
	return async (params: T) => {
		try {
			return await handler(params);
		} catch (err) {
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify(toolErrorBody(err)),
					},
				],
				isError: true,
			};
		}
	};
}
