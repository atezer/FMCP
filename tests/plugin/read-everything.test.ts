/**
 * "Read everything" messages (read-only): GET_NODE_JSON, GET_IMAGE_BYTES, GET_SELECTION,
 * GET_ANNOTATIONS, GET_DEV_RESOURCES, GET_MEASUREMENTS, GET_TEXT_SEGMENTS, GET_PLUGIN_DATA,
 * GET_REACTIONS. Host-like mocks (Object.keys returns only ["id"]); no Figma, network or ports.
 */
import { host, hostNode } from "./host";
import { loadPlugin, nodesOf, plain } from "./harness";

type Any = any;

async function call(h: Any, type: string, extra: Record<string, unknown> = {}): Promise<Any> {
	h.clear();
	await h.send({ type, requestId: "q", ...extra });
	return h.last(type + "_RESULT", "q");
}

/** Last raw posted message (keeps Uint8Array, unlike h.last which JSON-copies). */
function raw(h: Any, type: string): Any {
	for (let i = h.posted.length - 1; i >= 0; i--) if (h.posted[i].type === type) return h.posted[i];
	return undefined;
}

function put(h: Any, node: Any): Any {
	nodesOf(h)[node.id] = node;
	return node;
}

describe("dispatch", () => {
	it("an unknown message type produces no reply and no throw (old-plugin behaviour: the UI times out)", async () => {
		const h = loadPlugin();
		h.clear();
		await h.send({ type: "GET_SOMETHING_NEW", requestId: "x" });
		expect(h.posted.filter((m: Any) => m.requestId === "x")).toEqual([]);
	});

	it("existing messages still answer", async () => {
		const h = loadPlugin();
		h.clear();
		await h.send({ type: "GET_CONSOLE_LOGS", requestId: "q" });
		expect(h.last("CONSOLE_LOGS_RESULT", "q").success).toBe(true);
	});

	it("does not treat Object.prototype names as handlers", async () => {
		const h = loadPlugin();
		h.clear();
		await h.send({ type: "toString", requestId: "x" });
		await h.send({ type: "constructor", requestId: "x" });
		expect(h.posted.filter((m: Any) => m.requestId === "x")).toEqual([]);
	});
});

describe("GET_NODE_JSON", () => {
	const doc = { document: { id: "1:1", name: "Frame é€😀", children: [] }, components: {}, componentSets: {}, schemaVersion: 0, styles: {} };

	it("returns the export as-is plus sizeBytes (UTF-8) and asks for JSON_REST_V1", async () => {
		const h = loadPlugin();
		const exportAsync = jest.fn(async () => doc);
		put(h, hostNode("FRAME", { id: "1:1", exportAsync }));
		const res = await call(h, "GET_NODE_JSON", { nodeId: "1:1" });
		expect(res.success).toBe(true);
		expect(exportAsync).toHaveBeenCalledWith({ format: "JSON_REST_V1" });
		expect(res.data.document).toEqual(doc.document);
		expect(res.data.schemaVersion).toBe(0);
		expect(res.data.sizeBytes).toBe(Buffer.byteLength(JSON.stringify(doc), "utf8"));
		expect(res.data.geometryRequested).toBeUndefined();
	});

	it("does not cap: a multi-megabyte export is returned whole", async () => {
		const h = loadPlugin();
		const big = { document: { text: "x".repeat(3_000_000) }, components: {}, componentSets: {}, schemaVersion: 0, styles: {} };
		put(h, hostNode("FRAME", { id: "1:1", exportAsync: async () => big }));
		const res = await call(h, "GET_NODE_JSON", { nodeId: "1:1" });
		expect(res.data.document.text.length).toBe(3_000_000);
		expect(res.data.sizeBytes).toBeGreaterThan(3_000_000);
	});

	it("reports that geometry=paths cannot be passed to the export", async () => {
		const h = loadPlugin();
		put(h, hostNode("FRAME", { id: "1:1", exportAsync: async () => doc }));
		const res = await call(h, "GET_NODE_JSON", { nodeId: "1:1", geometry: "paths" });
		expect(res.data.geometryRequested).toBe("paths");
		expect(res.data.geometryApplied).toBe(false);
	});

	it("loads the page of the node before exporting", async () => {
		const h = loadPlugin();
		const loadAsync = jest.fn(async () => undefined);
		const page = hostNode("PAGE", { id: "0:2", loadAsync, parent: null });
		put(h, hostNode("FRAME", { id: "1:1", parent: page, exportAsync: async () => doc }));
		await call(h, "GET_NODE_JSON", { nodeId: "1:1" });
		expect(loadAsync).toHaveBeenCalled();
	});

	it("clear error for a missing node and for a missing nodeId", async () => {
		const h = loadPlugin();
		const a = await call(h, "GET_NODE_JSON", { nodeId: "9:9" });
		expect(a).toMatchObject({ success: false, error: "Node not found: 9:9" });
		const b = await call(h, "GET_NODE_JSON", {});
		expect(b).toMatchObject({ success: false, error: "nodeId is required" });
	});

	it("explains an editor that does not support the format", async () => {
		const h = loadPlugin();
		put(h, hostNode("FRAME", { id: "1:1", exportAsync: async () => Promise.reject(new Error("unsupported format JSON_REST_V1")) }));
		const res = await call(h, "GET_NODE_JSON", { nodeId: "1:1" });
		expect(res.success).toBe(false);
		expect(res.error).toContain("JSON_REST_V1 export failed");
		expect(res.error).toContain("unsupported format");
		expect(res.formatSupported).toBe(false);
	});

	it("rejects a node without exportAsync and a non-object result", async () => {
		const h = loadPlugin();
		put(h, host({ id: "2:1", type: "DOCUMENT", name: "doc" }));
		const a = await call(h, "GET_NODE_JSON", { nodeId: "2:1" });
		expect(a.success).toBe(false);
		expect(a.error).toContain("cannot be exported");
		put(h, hostNode("FRAME", { id: "1:1", exportAsync: async () => "oops" }));
		const b = await call(h, "GET_NODE_JSON", { nodeId: "1:1" });
		expect(b.success).toBe(false);
		expect(b.error).toContain("instead of an object");
	});
});

describe("GET_IMAGE_BYTES", () => {
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const image = (bytes: Uint8Array, size: Any = { width: 40, height: 20 }) => ({
		hash: "h",
		getBytesAsync: async () => bytes,
		getSizeAsync: async () => size,
	});
	const withImages = (map: Record<string, Any>) => ({ getImageByHash: (hash: string) => map[hash] || null });

	it("by hash: bytes, mime from magic bytes, width/height, sizeBytes", async () => {
		const h = loadPlugin(withImages({ aaa: image(PNG) }));
		const res = await call(h, "GET_IMAGE_BYTES", { imageHash: "aaa" });
		expect(res).toMatchObject({ success: true });
		expect(res.data).toMatchObject({ imageHash: "aaa", mime: "image/png", width: 40, height: 20, sizeBytes: 11, truncated: false });
		expect(Array.from(raw(h, "GET_IMAGE_BYTES_RESULT").data.bytes)).toEqual(Array.from(PNG));
	});

	it.each([
		["image/jpeg", [0xff, 0xd8, 0xff, 0xe0, 0]],
		["image/gif", [0x47, 0x49, 0x46, 0x38, 0x39]],
		["image/webp", [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]],
		["application/octet-stream", [1, 2, 3, 4, 5]],
		["application/octet-stream", [1]],
	])("guesses %s", async (mime, bytes) => {
		const h = loadPlugin(withImages({ a: image(new Uint8Array(bytes)) }));
		const res = await call(h, "GET_IMAGE_BYTES", { imageHash: "a" });
		expect(res.data.mime).toBe(mime);
	});

	it("by node: first IMAGE paint (skipping SOLID), lists every paint", async () => {
		const h = loadPlugin(withImages({ aaa: image(PNG) }));
		put(h, hostNode("RECTANGLE", { id: "1:1", fills: [{ type: "SOLID" }, { type: "IMAGE", imageHash: "aaa" }] }));
		const res = await call(h, "GET_IMAGE_BYTES", { nodeId: "1:1" });
		expect(res.success).toBe(true);
		expect(res.data).toMatchObject({ imageHash: "aaa", paintIndex: 1, paintSource: "fills", nodeId: "1:1" });
		expect(res.data.paints.map((p: Any) => p.type)).toEqual(["SOLID", "IMAGE"]);
	});

	it("paintIndex and strokes are honoured", async () => {
		const h = loadPlugin(withImages({ a: image(PNG), b: image(new Uint8Array([0xff, 0xd8, 0xff, 0])) }));
		put(h, hostNode("RECTANGLE", { id: "1:1", fills: [{ type: "IMAGE", imageHash: "a" }, { type: "IMAGE", imageHash: "b" }], strokes: [{ type: "IMAGE", imageHash: "a" }] }));
		expect((await call(h, "GET_IMAGE_BYTES", { nodeId: "1:1", paintIndex: 1 })).data.mime).toBe("image/jpeg");
		expect((await call(h, "GET_IMAGE_BYTES", { nodeId: "1:1", paintSource: "strokes" })).data.paintSource).toBe("strokes");
		const bad = await call(h, "GET_IMAGE_BYTES", { nodeId: "1:1", paintIndex: 7 });
		expect(bad.success).toBe(false);
		expect(bad.error).toContain("out of range");
	});

	it("VIDEO paint: hard limit, no bytes", async () => {
		const h = loadPlugin(withImages({}));
		put(h, hostNode("RECTANGLE", { id: "1:1", fills: [{ type: "VIDEO", videoHash: "vid" }] }));
		const res = await call(h, "GET_IMAGE_BYTES", { nodeId: "1:1" });
		expect(res.success).toBe(false);
		expect(res.hardLimit).toBe(true);
		expect(res.videoHash).toBe("vid");
		expect(res.error).toContain("no bytes for video");
	});

	it("mixed fills, no fills, no image paint, unknown hash, missing params", async () => {
		const h = loadPlugin(withImages({}));
		put(h, hostNode("TEXT", { id: "1:1", fills: h.figma.mixed }));
		expect((await call(h, "GET_IMAGE_BYTES", { nodeId: "1:1" })).mixed).toBe(true);
		put(h, hostNode("GROUP", { id: "1:2" }));
		expect((await call(h, "GET_IMAGE_BYTES", { nodeId: "1:2" })).error).toContain("has no fills");
		put(h, hostNode("RECTANGLE", { id: "1:3", fills: [{ type: "SOLID" }] }));
		expect((await call(h, "GET_IMAGE_BYTES", { nodeId: "1:3" })).error).toContain("no IMAGE or VIDEO paint");
		expect((await call(h, "GET_IMAGE_BYTES", { imageHash: "nope" })).error).toContain("No image found");
		expect((await call(h, "GET_IMAGE_BYTES", {})).error).toContain("imageHash or nodeId is required");
		expect((await call(h, "GET_IMAGE_BYTES", { nodeId: "9:9" })).error).toBe("Node not found: 9:9");
	});

	it("maxBytes: explicit refusal, never a silent cut; equal size passes", async () => {
		const h = loadPlugin(withImages({ a: image(PNG) }));
		const res = await call(h, "GET_IMAGE_BYTES", { imageHash: "a", maxBytes: 5 });
		expect(res).toMatchObject({ success: false, truncated: false, tooLarge: true, sizeBytes: 11, maxBytes: 5, mime: "image/png", width: 40 });
		expect(res.bytes).toBeUndefined();
		const ok = await call(h, "GET_IMAGE_BYTES", { imageHash: "a", maxBytes: 11 });
		expect(ok.success).toBe(true);
	});

	it("a failing getSizeAsync does not lose the bytes", async () => {
		const img = { getBytesAsync: async () => PNG, getSizeAsync: async () => Promise.reject(new Error("size boom")) };
		const h = loadPlugin(withImages({ a: img }));
		const res = await call(h, "GET_IMAGE_BYTES", { imageHash: "a" });
		expect(res.success).toBe(true);
		expect(res.data).toMatchObject({ width: null, height: null, sizeError: "size boom", sizeBytes: 11 });
	});

	it("empty image: zero bytes are reported, not an error", async () => {
		const h = loadPlugin(withImages({ a: image(new Uint8Array(0)) }));
		const res = await call(h, "GET_IMAGE_BYTES", { imageHash: "a" });
		expect(res.data).toMatchObject({ sizeBytes: 0, mime: "application/octet-stream" });
	});
});

describe("GET_SELECTION", () => {
	it("empty selection never fails and still reports page, viewport and pages", async () => {
		const h = loadPlugin({
			currentPage: host({ id: "0:1", type: "PAGE", name: "Page 1", selection: [] }),
			viewport: { center: { x: 1, y: 2 }, zoom: 0.5, bounds: { x: 0, y: 0, width: 100, height: 50 } },
			root: host({ id: "0:0", name: "File", children: [host({ id: "0:1", name: "Page 1" }), host({ id: "0:2", name: "Page 2" })] }),
		});
		const res = await call(h, "GET_SELECTION");
		expect(res.success).toBe(true);
		expect(res.data).toMatchObject({
			page: { id: "0:1", name: "Page 1" },
			selection: [],
			count: 0,
			selectionTruncated: false,
			viewport: { center: { x: 1, y: 2 }, zoom: 0.5, bounds: { x: 0, y: 0, width: 100, height: 50 } },
			pages: [{ id: "0:1", name: "Page 1" }, { id: "0:2", name: "Page 2" }],
		});
	});

	it("selection with parent path, mixed size and unreadable fields", async () => {
		const page = host({ id: "0:1", type: "PAGE", name: "Page 1" });
		const frame = host({ id: "1:1", type: "FRAME", name: "Card", parent: page });
		const group = host({ id: "1:2", type: "GROUP", name: "Row", parent: frame });
		const mixedNode = host({ id: "1:3", type: "TEXT", name: "T" , parent: group });
		const leaf = host({ id: "1:4", type: "TEXT", name: "Label", width: 12, height: 8, parent: group });
		const h = loadPlugin({ currentPage: host({ id: "0:1", type: "PAGE", name: "Page 1", selection: [leaf, mixedNode] }) });
		Object.defineProperty(mixedNode, "width", { get: () => h.figma.mixed });
		Object.defineProperty(mixedNode, "height", { get: () => { throw new Error("removed"); } });
		const res = await call(h, "GET_SELECTION");
		expect(res.data.count).toBe(2);
		expect(res.data.selection[0]).toMatchObject({ id: "1:4", name: "Label", type: "TEXT", width: 12, height: 8, path: "Page 1 / Card / Row" });
		expect(res.data.selection[0].parents.map((p: Any) => p.id)).toEqual(["0:1", "1:1", "1:2"]);
		expect(res.data.selection[1].width).toBe("mixed");
	});

	it("caps the list and says so", async () => {
		const sel = Array.from({ length: 5 }, (_, i) => host({ id: `1:${i}`, type: "FRAME", name: `n${i}`, width: 1, height: 1 }));
		const h = loadPlugin({ currentPage: host({ id: "0:1", type: "PAGE", name: "P", selection: sel }) });
		const res = await call(h, "GET_SELECTION", { maxItems: 2 });
		expect(res.data).toMatchObject({ count: 5, maxItems: 2, selectionTruncated: true });
		expect(res.data.selection).toHaveLength(2);
	});

	it("a throwing viewport yields viewport:null plus the reason", async () => {
		const h = loadPlugin({ currentPage: host({ id: "0:1", type: "PAGE", name: "P", selection: [] }) });
		Object.defineProperty(h.figma, "viewport", { get: () => { throw new Error("no viewport"); } });
		const res = await call(h, "GET_SELECTION");
		expect(res.success).toBe(true);
		expect(res.data.viewport).toBeNull();
		expect(res.data.viewportError).toBe("no viewport");
	});
});

describe("GET_ANNOTATIONS", () => {
	const cats = [
		host({ id: "c1", label: "Accessibility", color: "blue", isPreset: true }),
		host({ id: "c2", label: "Dev", color: "green", isPreset: false }),
	];
	const annApi = { getAnnotationCategoriesAsync: async () => cats };

	it("resolves categoryId to name+color and keeps label/labelMarkdown/properties", async () => {
		const h = loadPlugin({ annotations: annApi });
		put(h, hostNode("FRAME", { id: "1:1", annotations: [
			{ label: "Tap target", labelMarkdown: "**Tap** target", categoryId: "c1", properties: [{ type: "width" }, { type: "fills" }] },
			{ label: "No category" },
			{ label: "Gone", categoryId: "zzz" },
		] }));
		const res = await call(h, "GET_ANNOTATIONS", { nodeId: "1:1" });
		expect(res.success).toBe(true);
		const [a, b, c] = res.data.results[0].annotations;
		expect(a).toMatchObject({ label: "Tap target", labelMarkdown: "**Tap** target", properties: [{ type: "width" }, { type: "fills" }], category: { id: "c1", name: "Accessibility", color: "blue", isPreset: true } });
		expect(b.category).toBeUndefined();
		expect(c).toMatchObject({ category: null, categoryResolved: false, categoryId: "zzz" });
		expect(res.data).toMatchObject({ annotationCount: 3, nodesVisited: 1, capped: false, deep: false });
	});

	it("reads annotation fields by name when the objects are host-like", async () => {
		const h = loadPlugin({ annotations: annApi });
		put(h, hostNode("FRAME", { id: "1:1", annotations: [host({ label: "L", categoryId: "c2" })] }));
		const res = await call(h, "GET_ANNOTATIONS", { nodeId: "1:1" });
		expect(res.data.results[0].annotations[0]).toMatchObject({ label: "L", category: { name: "Dev", color: "green" } });
	});

	it("empty result: root is still listed with count 0", async () => {
		const h = loadPlugin({ annotations: annApi });
		put(h, hostNode("FRAME", { id: "1:1", annotations: [] }));
		const res = await call(h, "GET_ANNOTATIONS", { nodeId: "1:1" });
		expect(res.data.results).toEqual([expect.objectContaining({ id: "1:1", supported: true, annotationCount: 0, annotations: [] })]);
	});

	it("deep: only nodes that have annotations, plus unsupported count", async () => {
		const h = loadPlugin({ annotations: annApi });
		const a = hostNode("TEXT", { id: "2:1", annotations: [{ label: "a" }], children: undefined });
		const b = hostNode("FRAME", { id: "2:2", annotations: [] });
		const c = hostNode("SLICE", { id: "2:3" });
		put(h, hostNode("FRAME", { id: "1:1", annotations: [{ label: "root" }], children: [a, b, c] }));
		const res = await call(h, "GET_ANNOTATIONS", { nodeId: "1:1", deep: true });
		expect(res.data.results.map((r: Any) => r.id)).toEqual(["1:1", "2:1"]);
		expect(res.data).toMatchObject({ nodesVisited: 4, capped: false, annotationCount: 2, unsupportedNodes: 1 });
	});

	it("deep cap is counted and reported", async () => {
		const h = loadPlugin({ annotations: annApi });
		const kids = Array.from({ length: 10 }, (_, i) => hostNode("FRAME", { id: `3:${i}`, annotations: [{ label: "k" + i }] }));
		put(h, hostNode("FRAME", { id: "1:1", annotations: [], children: kids }));
		const res = await call(h, "GET_ANNOTATIONS", { nodeId: "1:1", deep: true, maxNodes: 4 });
		expect(res.data).toMatchObject({ nodesVisited: 4, capped: true, maxNodes: 4 });
		expect(res.data.results).toHaveLength(4); // root + 3 annotated kids
	});

	it("categories API missing or failing: annotations still returned with the reason", async () => {
		const h = loadPlugin({ annotations: undefined });
		put(h, hostNode("FRAME", { id: "1:1", annotations: [{ label: "x", categoryId: "c1" }] }));
		const a = await call(h, "GET_ANNOTATIONS", { nodeId: "1:1" });
		expect(a.success).toBe(true);
		expect(a.data.categoriesError).toContain("not available");
		expect(a.data.results[0].annotations[0]).toMatchObject({ label: "x", categoryResolved: false });
		const h2 = loadPlugin({ annotations: { getAnnotationCategoriesAsync: async () => Promise.reject(new Error("cat boom")) } });
		put(h2, hostNode("FRAME", { id: "1:1", annotations: [] }));
		expect((await call(h2, "GET_ANNOTATIONS", { nodeId: "1:1" })).data.categoriesError).toBe("cat boom");
	});

	it("missing node and a root without annotation support", async () => {
		const h = loadPlugin({ annotations: annApi });
		expect((await call(h, "GET_ANNOTATIONS", { nodeId: "9:9" })).error).toBe("Node not found: 9:9");
		put(h, hostNode("SLICE", { id: "1:1" }));
		const res = await call(h, "GET_ANNOTATIONS", { nodeId: "1:1" });
		expect(res.data.results[0]).toMatchObject({ supported: false, annotationCount: 0 });
	});
});

describe("GET_DEV_RESOURCES", () => {
	it("returns resources, passes includeChildren", async () => {
		const h = loadPlugin();
		const getDevResourcesAsync = jest.fn(async () => [
			host({ name: "Storybook", url: "https://example.test/s", nodeId: "1:1" }),
			{ name: "Spec", url: "https://example.test/p", nodeId: "1:2", inheritedNodeId: "1:1" },
		]);
		put(h, hostNode("FRAME", { id: "1:1", getDevResourcesAsync }));
		const res = await call(h, "GET_DEV_RESOURCES", { nodeId: "1:1", includeChildren: true });
		expect(getDevResourcesAsync).toHaveBeenCalledWith({ includeChildren: true });
		expect(res.data).toMatchObject({ count: 2, returned: 2, capped: false, includeChildren: true });
		expect(res.data.resources[0]).toMatchObject({ name: "Storybook", url: "https://example.test/s", nodeId: "1:1" });
		expect(res.data.resources[1].inheritedNodeId).toBe("1:1");
	});

	it("empty result, cap and failures", async () => {
		const h = loadPlugin();
		put(h, hostNode("FRAME", { id: "1:1", getDevResourcesAsync: async () => [] }));
		expect((await call(h, "GET_DEV_RESOURCES", { nodeId: "1:1" })).data).toMatchObject({ count: 0, returned: 0, resources: [], includeChildren: false });
		const many = Array.from({ length: 5 }, (_, i) => ({ name: "r" + i, url: "u", nodeId: "1:2" }));
		put(h, hostNode("FRAME", { id: "1:2", getDevResourcesAsync: async () => many }));
		expect((await call(h, "GET_DEV_RESOURCES", { nodeId: "1:2", maxItems: 2 })).data).toMatchObject({ count: 5, returned: 2, capped: true, maxItems: 2 });
		put(h, hostNode("FRAME", { id: "1:3" }));
		const unsupported = await call(h, "GET_DEV_RESOURCES", { nodeId: "1:3" });
		expect(unsupported).toMatchObject({ success: false, supported: false });
		put(h, hostNode("FRAME", { id: "1:4", getDevResourcesAsync: async () => Promise.reject(new Error("dev boom")) }));
		expect((await call(h, "GET_DEV_RESOURCES", { nodeId: "1:4" })).error).toContain("dev boom");
		expect((await call(h, "GET_DEV_RESOURCES", { nodeId: "9:9" })).error).toBe("Node not found: 9:9");
	});
});

describe("GET_MEASUREMENTS", () => {
	const m = (id: string) => ({
		id,
		start: { node: host({ id: "1:1", name: "A" }), side: "RIGHT" },
		end: { node: host({ id: "1:2", name: "B" }), side: "LEFT" },
		offset: { type: "OUTER", fixed: 8 },
		freeText: "gap",
	});

	it("current page by default; resolves node refs; loads the page first", async () => {
		const loadAsync = jest.fn(async () => undefined);
		const page = host({ id: "0:1", type: "PAGE", name: "P", loadAsync, getMeasurements: () => [m("m1")] });
		const h = loadPlugin({ currentPage: page });
		const res = await call(h, "GET_MEASUREMENTS");
		expect(loadAsync).toHaveBeenCalled();
		expect(res.data).toMatchObject({ page: { id: "0:1", name: "P" }, count: 1, returned: 1, capped: false });
		expect(res.data.measurements[0]).toEqual({
			id: "m1",
			start: { nodeId: "1:1", nodeName: "A", side: "RIGHT" },
			end: { nodeId: "1:2", nodeName: "B", side: "LEFT" },
			offset: { type: "OUTER", fixed: 8 },
			freeText: "gap",
		});
	});

	it("pageId, empty, cap, not a page, unsupported", async () => {
		const h = loadPlugin();
		put(h, host({ id: "0:5", type: "PAGE", name: "Other", getMeasurements: () => [] }));
		expect((await call(h, "GET_MEASUREMENTS", { pageId: "0:5" })).data).toMatchObject({ page: { id: "0:5" }, count: 0, measurements: [] });
		put(h, host({ id: "0:6", type: "PAGE", name: "Big", getMeasurements: () => [m("a"), m("b"), m("c")] }));
		expect((await call(h, "GET_MEASUREMENTS", { pageId: "0:6", maxItems: 1 })).data).toMatchObject({ count: 3, returned: 1, capped: true, maxItems: 1 });
		put(h, hostNode("FRAME", { id: "1:1" }));
		expect((await call(h, "GET_MEASUREMENTS", { pageId: "1:1" })).error).toContain("not a PAGE");
		expect((await call(h, "GET_MEASUREMENTS", { pageId: "9:9" })).error).toBe("Node not found: 9:9");
		const h2 = loadPlugin({ currentPage: host({ id: "0:1", type: "PAGE", name: "P" }) });
		expect(await call(h2, "GET_MEASUREMENTS")).toMatchObject({ success: false, supported: false });
	});
});

describe("GET_TEXT_SEGMENTS", () => {
	const ALL = [
		"fontSize", "fontName", "fontWeight", "fontStyle", "textDecoration", "textDecorationStyle", "textDecorationOffset",
		"textDecorationThickness", "textDecorationColor", "textDecorationSkipInk", "textCase", "lineHeight", "letterSpacing",
		"fills", "textStyleId", "fillStyleId", "listOptions", "listSpacing", "indentation", "paragraphIndent", "paragraphSpacing",
		"textWrapStyle", "hyperlink", "openTypeFeatures", "boundVariables", "textStyleOverrides",
	];
	const seg = (start: number, end: number, extra: Record<string, unknown> = {}) => ({ characters: "x".repeat(end - start), start, end, fontSize: 12, ...extra });

	it("asks for every StyledTextSegment field and returns them all", async () => {
		const h = loadPlugin();
		const getStyledTextSegments = jest.fn((fields: string[]) => [
			seg(0, 3, { fontName: { family: "Inter", style: "Bold" }, fills: [{ type: "SOLID" }], hyperlink: { type: "URL", value: "https://example.test" }, listOptions: { type: "ORDERED" }, openTypeFeatures: { LIGA: true }, boundVariables: { fontSize: { type: "VARIABLE_ALIAS", id: "V:1" } }, textStyleId: "S:1" }),
			seg(3, 5, { fontName: { family: "Inter", style: "Regular" }, hyperlink: null }),
		]);
		put(h, hostNode("TEXT", { id: "1:1", characters: "hello", getStyledTextSegments }));
		const res = await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1" });
		expect(getStyledTextSegments.mock.calls[0][0]).toEqual(ALL);
		expect(res.data).toMatchObject({ segmentCount: 2, returned: 2, capped: false, characterCount: 5, fields: ALL });
		expect(res.data.segments[0]).toMatchObject({ characters: "xxx", start: 0, end: 3, fontName: { family: "Inter", style: "Bold" }, hyperlink: { type: "URL" }, listOptions: { type: "ORDERED" }, textStyleId: "S:1", boundVariables: { fontSize: { id: "V:1" } } });
		expect(res.data.segments[1].hyperlink).toBeNull();
	});

	it("figma.mixed inside a segment is reported as 'mixed'", async () => {
		const h = loadPlugin();
		put(h, hostNode("TEXT", { id: "1:1", characters: "ab", getStyledTextSegments: () => [seg(0, 2, { fills: h.figma.mixed, fontName: { family: "Inter", style: h.figma.mixed } })] }));
		const res = await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1" });
		expect(res.data.segments[0].fills).toBe("mixed");
		expect(res.data.segments[0].fontName.style).toBe("mixed");
	});

	it("selected fields, unknown fields reported, start/end passed through", async () => {
		const h = loadPlugin();
		const getStyledTextSegments = jest.fn(() => [seg(1, 3)]);
		put(h, hostNode("TEXT", { id: "1:1", characters: "abcd", getStyledTextSegments }));
		const res = await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1", fields: ["fontSize", "bogus"], start: 1, end: 3 });
		expect(getStyledTextSegments).toHaveBeenCalledWith(["fontSize"], 1, 3);
		expect(res.data.unknownFields).toEqual(["bogus"]);
		const none = await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1", fields: ["bogus"] });
		expect(none.success).toBe(false);
		expect(none.error).toContain("No valid fields");
	});

	it("a field this editor cannot read is dropped and named; the others survive", async () => {
		const h = loadPlugin();
		const getStyledTextSegments = jest.fn((fields: string[]) => {
			if (fields.includes("textDecorationSkipInk")) throw new Error("unknown field textDecorationSkipInk");
			return [seg(0, 2)];
		});
		put(h, hostNode("TEXT", { id: "1:1", characters: "ab", getStyledTextSegments }));
		const res = await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1" });
		expect(res.success).toBe(true);
		expect(res.data.fieldsUnavailable).toEqual({ textDecorationSkipInk: "unknown field textDecorationSkipInk" });
		expect(res.data.fields).not.toContain("textDecorationSkipInk");
		expect(res.data.fields).toHaveLength(ALL.length - 1);
	});

	it("every field failing is an error", async () => {
		const h = loadPlugin();
		put(h, hostNode("TEXT", { id: "1:1", characters: "ab", getStyledTextSegments: () => { throw new Error("font not loaded"); } }));
		const res = await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1" });
		expect(res.success).toBe(false);
		expect(res.error).toContain("font not loaded");
	});

	it("empty text, cap, not TEXT, missing node", async () => {
		const h = loadPlugin();
		put(h, hostNode("TEXT", { id: "1:1", characters: "", getStyledTextSegments: () => [] }));
		expect((await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1" })).data).toMatchObject({ segmentCount: 0, returned: 0, segments: [], characterCount: 0 });
		put(h, hostNode("TEXT", { id: "1:2", characters: "abcdef", getStyledTextSegments: () => [seg(0, 1), seg(1, 2), seg(2, 3)] }));
		expect((await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:2", maxSegments: 2 })).data).toMatchObject({ segmentCount: 3, returned: 2, capped: true, maxSegments: 2 });
		put(h, hostNode("FRAME", { id: "1:3" }));
		expect((await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:3" })).error).toContain("not TEXT");
		expect((await call(h, "GET_TEXT_SEGMENTS", { nodeId: "9:9" })).error).toBe("Node not found: 9:9");
	});
});

describe("GET_PLUGIN_DATA", () => {
	const dataNode = (extra: Record<string, unknown> = {}) => {
		const own: Record<string, string> = { a: "1", b: "2" };
		const shared: Record<string, Record<string, string>> = { ns1: { x: "X", y: "Y" }, ns2: { z: "Z" } };
		return hostNode("FRAME", {
			id: "1:1",
			getPluginDataKeys: () => Object.keys(own),
			getPluginData: (k: string) => own[k] || "",
			getSharedPluginDataKeys: (ns: string) => Object.keys(shared[ns] || {}),
			getSharedPluginData: (ns: string, k: string) => (shared[ns] || {})[k] || "",
			...extra,
		});
	};

	it("all own keys and values", async () => {
		const h = loadPlugin();
		put(h, dataNode());
		const res = await call(h, "GET_PLUGIN_DATA", { nodeId: "1:1" });
		expect(res.data.pluginData).toMatchObject({ keys: ["a", "b"], values: { a: "1", b: "2" }, totalKeys: 2, capped: false });
		expect(res.data.pluginDataScope).toBe("this plugin id only");
		expect(res.data.shared).toBeUndefined();
	});

	it("requested keys: missing ones are listed", async () => {
		const h = loadPlugin();
		put(h, dataNode());
		const res = await call(h, "GET_PLUGIN_DATA", { nodeId: "1:1", keys: ["a", "nope"] });
		expect(res.data.pluginData.values).toEqual({ a: "1", nope: "" });
		expect(res.data.pluginData.missingKeys).toEqual(["nope"]);
	});

	it("shared namespaces (string or array), unknown namespace is empty", async () => {
		const h = loadPlugin();
		put(h, dataNode());
		const one = await call(h, "GET_PLUGIN_DATA", { nodeId: "1:1", sharedNamespace: "ns1" });
		expect(one.data.shared.ns1).toMatchObject({ keys: ["x", "y"], values: { x: "X", y: "Y" } });
		const many = await call(h, "GET_PLUGIN_DATA", { nodeId: "1:1", sharedNamespace: ["ns1", "ns2", "empty"] });
		expect(Object.keys(many.data.shared)).toEqual(["ns1", "ns2", "empty"]);
		expect(many.data.shared.empty).toMatchObject({ keys: [], values: {}, totalKeys: 0 });
	});

	it("key cap is counted", async () => {
		const h = loadPlugin();
		const own: Record<string, string> = {};
		for (let i = 0; i < 7; i++) own["k" + i] = String(i);
		put(h, dataNode({ getPluginDataKeys: () => Object.keys(own), getPluginData: (k: string) => own[k] }));
		const res = await call(h, "GET_PLUGIN_DATA", { nodeId: "1:1", maxKeys: 3 });
		expect(res.data.pluginData).toMatchObject({ totalKeys: 7, capped: true, maxKeys: 3 });
		expect(res.data.pluginData.keys).toHaveLength(3);
	});

	it("node without plugin-data API, missing node, empty node", async () => {
		const h = loadPlugin();
		put(h, host({ id: "2:1", type: "DOCUMENT", name: "d" }));
		const a = await call(h, "GET_PLUGIN_DATA", { nodeId: "2:1", sharedNamespace: "ns" });
		expect(a.data).toMatchObject({ pluginData: null, pluginDataSupported: false, sharedSupported: false });
		expect((await call(h, "GET_PLUGIN_DATA", { nodeId: "9:9" })).error).toBe("Node not found: 9:9");
		put(h, hostNode("FRAME", { id: "1:9", getPluginDataKeys: () => [] }));
		expect((await call(h, "GET_PLUGIN_DATA", { nodeId: "1:9" })).data.pluginData).toMatchObject({ keys: [], values: {} });
	});
});

describe("GET_REACTIONS", () => {
	const deepAction = (depth: number): Any =>
		depth === 0 ? { type: "BACK" } : { type: "CONDITIONAL", conditionalBlocks: [{ condition: { type: "VARIABLE_CONDITION" }, actions: [deepAction(depth - 1)] }] };

	const reaction = {
		trigger: { type: "ON_KEY_DOWN", device: "KEYBOARD", keyCodes: [13, 27] },
		actions: [
			{ type: "NODE", destinationId: "5:5", navigation: "NAVIGATE", transition: { type: "MOVE_IN", direction: "LEFT", matchLayers: true, easing: { type: "EASE_IN" }, duration: 0.3 }, preserveScrollPosition: true, resetVideoPosition: false },
			{ type: "SET_VARIABLE", variableId: "VariableID:1", variableValue: { type: "BOOLEAN", resolvedType: "BOOLEAN", value: true } },
			{ type: "SET_VARIABLE_MODE", variableCollectionId: "VC:1", variableModeId: "1:0" },
			{ type: "UPDATE_MEDIA_RUNTIME", destinationId: "6:6", mediaAction: "SKIP_TO", newTimestamp: 12 },
			{ type: "URL", url: "https://example.test", openInNewTab: true },
			{ type: "CONDITIONAL", conditionalBlocks: [{ condition: { type: "VARIABLE_CONDITION", value: { type: "BOOLEAN", value: true } }, actions: [{ type: "CLOSE" }] }, { actions: [{ type: "BACK" }] }] },
		],
	};

	it("copies every trigger/action/transition field, including nested actions", async () => {
		const h = loadPlugin();
		put(h, hostNode("FRAME", { id: "1:1", reactions: [reaction] }));
		const res = await call(h, "GET_REACTIONS", { nodeId: "1:1" });
		expect(res.success).toBe(true);
		const r = res.data.results[0];
		expect(r).toMatchObject({ id: "1:1", supported: true, reactionCount: 1 });
		expect(r.reactions[0]).toEqual(reaction);
		expect(res.data).toMatchObject({ reactionCount: 1, deep: false, nodesVisited: 1, capped: false, clonedCuts: 0 });
	});

	it("deeply nested CONDITIONAL actions survive beyond the old clone depth", async () => {
		const h = loadPlugin();
		const nested = { trigger: { type: "ON_CLICK" }, actions: [deepAction(6)] };
		put(h, hostNode("FRAME", { id: "1:1", reactions: [nested] }));
		const res = await call(h, "GET_REACTIONS", { nodeId: "1:1" });
		expect(res.data.results[0].reactions[0]).toEqual(nested);
		expect(res.data.clonedCuts).toBe(0);
	});

	it("an absurdly deep structure is cut and the cut is counted", async () => {
		const h = loadPlugin();
		put(h, hostNode("FRAME", { id: "1:1", reactions: [{ trigger: { type: "ON_CLICK" }, actions: [deepAction(40)] }] }));
		const res = await call(h, "GET_REACTIONS", { nodeId: "1:1" });
		expect(res.data.clonedCuts).toBeGreaterThan(0);
	});

	it("reads reaction fields by name when the objects are host-like; legacy single `action` kept", async () => {
		const h = loadPlugin();
		put(h, hostNode("FRAME", { id: "1:1", reactions: [host({ trigger: { type: "ON_CLICK" }, action: { type: "BACK" }, actions: [{ type: "BACK" }] })] }));
		const res = await call(h, "GET_REACTIONS", { nodeId: "1:1" });
		expect(res.data.results[0].reactions[0]).toEqual({ trigger: { type: "ON_CLICK" }, action: { type: "BACK" }, actions: [{ type: "BACK" }] });
	});

	it("deep walk lists only nodes with reactions, counts unsupported, reports the cap", async () => {
		const h = loadPlugin();
		const withR = (id: string) => hostNode("FRAME", { id, reactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "BACK" }] }] });
		const kids = [withR("2:1"), hostNode("FRAME", { id: "2:2", reactions: [] }), hostNode("SLICE", { id: "2:3" }), withR("2:4"), withR("2:5")];
		put(h, hostNode("FRAME", { id: "1:1", reactions: [], children: kids }));
		const full = await call(h, "GET_REACTIONS", { nodeId: "1:1", deep: true });
		expect(full.data.results.map((r: Any) => r.id)).toEqual(["1:1", "2:1", "2:4", "2:5"]);
		expect(full.data).toMatchObject({ reactionCount: 3, nodesVisited: 6, capped: false, unsupportedNodes: 1 });
		const capped = await call(h, "GET_REACTIONS", { nodeId: "1:1", deep: true, maxNodes: 3 });
		expect(capped.data).toMatchObject({ nodesVisited: 3, capped: true, maxNodes: 3 });
	});

	it("a PAGE reports flowStartingPoints (and its reactions are unsupported, not an error)", async () => {
		const h = loadPlugin();
		const page = host({ id: "0:3", type: "PAGE", name: "Flows", loadAsync: async () => undefined, flowStartingPoints: [{ nodeId: "1:1", name: "Start" }], children: [] });
		put(h, page);
		const res = await call(h, "GET_REACTIONS", { nodeId: "0:3" });
		expect(res.success).toBe(true);
		expect(res.data.flowStartingPoints).toEqual([{ nodeId: "1:1", name: "Start" }]);
		expect(res.data.flowStartingPointsPage).toEqual({ id: "0:3", name: "Flows" });
		expect(res.data.results[0]).toMatchObject({ supported: false, reactionCount: 0 });
	});

	it("includeFlowStartingPoints on a node reports the points of its page; empty list stays []", async () => {
		const h = loadPlugin();
		const page = host({ id: "0:3", type: "PAGE", name: "Flows", loadAsync: async () => undefined, flowStartingPoints: [], parent: null });
		put(h, hostNode("FRAME", { id: "1:1", parent: page, reactions: [] }));
		const res = await call(h, "GET_REACTIONS", { nodeId: "1:1", includeFlowStartingPoints: true });
		expect(res.data.flowStartingPoints).toEqual([]);
		expect((await call(h, "GET_REACTIONS", { nodeId: "1:1" })).data.flowStartingPoints).toBeUndefined();
	});

	it("figma.mixed inside reactions is 'mixed'; missing node errors; pageId alias works", async () => {
		const h = loadPlugin();
		put(h, hostNode("FRAME", { id: "1:1", reactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: h.figma.mixed, navigation: "NAVIGATE", transition: null }] }] }));
		const res = await call(h, "GET_REACTIONS", { nodeId: "1:1" });
		expect(res.data.results[0].reactions[0].actions[0].destinationId).toBe("mixed");
		expect((await call(h, "GET_REACTIONS", { nodeId: "9:9" })).error).toBe("Node not found: 9:9");
		put(h, host({ id: "0:3", type: "PAGE", name: "P", flowStartingPoints: [], children: [] }));
		expect((await call(h, "GET_REACTIONS", { pageId: "0:3" })).success).toBe(true);
		expect((await call(h, "GET_REACTIONS", {})).error).toContain("nodeId is required");
	});
});

// keep imports used even if a case above is removed
void plain;
