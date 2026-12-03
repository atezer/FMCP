import { loadUiEnv } from "./ui-loader";
function connect(env: any, primary: boolean, port = 5454): any {
	if (primary) env.run("connectMcpBridge()");
	else env.run(`connectToExtraPort(${port}, 'localhost')`);
	const ws = env.sockets[env.sockets.length - 1];
	ws.readyState = 1;
	ws.onopen && ws.onopen();
	ws.onmessage({
		data: JSON.stringify({
			type: "welcome",
			port,
			clientName: "t",
			bridgeVersion: "x",
		}),
	});
	return ws;
}
async function posted(env: any, ws: any, method: string, params: any) {
	const before = env.parentPosted.length;
	ws.onmessage({
		data: JSON.stringify({ id: "r" + Math.random(), method, params }),
	});
	await new Promise((r) => setImmediate(r));
	return env.parentPosted[before] && env.parentPosted[before].pluginMessage;
}
describe("rv: deepRead over both sockets", () => {
	for (const primary of [true, false])
		for (const [method, extra] of [
			["getDocumentStructure", {}],
			["getNodeContext", { nodeId: "1:1" }],
		] as const)
			it(`${method} primary=${primary}`, async () => {
				const env = loadUiEnv();
				const ws = connect(env, primary);
				const deep = await posted(env, ws, method, {
					...extra,
					depth: 6,
					deepRead: true,
					outputHint: "react",
				});
				expect(deep.deepRead).toBe(true);
				expect(deep.depth).toBe(6);
				expect(deep.outputHint).toBe("react");
				const plain = await posted(env, ws, method, { ...extra, depth: 2 });
				expect("deepRead" in plain).toBe(false);
				const falsy = await posted(env, ws, method, {
					...extra,
					depth: 2,
					deepRead: "true",
				});
				expect("deepRead" in falsy).toBe(false);
			});
});
