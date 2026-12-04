/** Wrap a tool handler with try-catch to prevent unhandled rejections. */
export declare function safeToolHandler<T>(handler: (params: T) => Promise<{
    content: Array<{
        type: "text";
        text: string;
    }>;
    isError?: boolean;
}>): (params: T) => Promise<{
    content: Array<{
        type: "text";
        text: string;
    }>;
    isError?: boolean;
}>;
//# sourceMappingURL=tool-handler.d.ts.map