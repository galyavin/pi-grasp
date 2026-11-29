import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createToolOwner } from "../extensions/tool-owner.js";


async function within(promise, milliseconds, label) {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(`${label} did not settle`)), milliseconds);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

test("shutdown aborts active calls, starts cleanup, joins settlement, and closes admission once", async () => {
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const cleanupEntered = Promise.withResolvers();
	let cleanupCount = 0;
	let executeCount = 0;
	let ownedSignal;
	const owner = createToolOwner([
		async () => {
			cleanupCount += 1;
			cleanupEntered.resolve();
		},
	]);
	const tool = owner.wrap({
		name: "controlled_search",
		parameters: { type: "object" },
		async execute(_callId, _input, signal) {
			executeCount += 1;
			ownedSignal = signal;
			entered.resolve();
			await release.promise;
			return { content: [{ type: "text", text: "late result" }] };
		},
	});

	const call = tool.execute("active", {}, new AbortController().signal);
	await within(entered.promise, 2_000, "active call entry");
	assert.equal(ownedSignal.aborted, false);

	let reenteredShutdown;
	ownedSignal.addEventListener("abort", () => { reenteredShutdown = owner.shutdown(); }, { once: true });
	const shutdown = owner.shutdown();
	assert.equal(ownedSignal.aborted, true, "the owner must cancel its call signal");
	await within(cleanupEntered.promise, 2_000, "cleanup start");
	await assert.rejects(tool.execute("new", {}, undefined), /shutting down/);
	assert.equal(executeCount, 1, "a new call must not enter the underlying tool");

	let stopped = false;
	void shutdown.then(() => {
		stopped = true;
	});
	await setImmediate();
	assert.equal(stopped, false, "cleanup alone must not release the active call");

	release.resolve();
	await assert.rejects(call, /session stopped/);
	await within(shutdown, 2_000, "shutdown join");
	assert.strictEqual(reenteredShutdown, shutdown, "an abort listener must join the same shutdown");
	assert.equal(cleanupCount, 1);
});

test("shutdown reports cleanup failure after attempting every cleanup", async () => {
	const attempted = [];
	const owner = createToolOwner([
		() => {
			attempted.push("first");
			throw new Error("first close failed");
		},
		() => {
			attempted.push("second");
		},
	]);
	const tool = owner.wrap({ execute: () => assert.fail("tool admission reopened") });
	const shutdown = owner.shutdown();
	await assert.rejects(shutdown, (error) => {
		assert.ok(error instanceof AggregateError);
		assert.match(error.errors[0]?.message, /first close failed/);
		return true;
	});
	assert.deepEqual(attempted, ["first", "second"]);
	await assert.rejects(tool.execute("new", {}, undefined), /shutting down/);
	await assert.rejects(owner.shutdown(), /cleanup failed/);
	assert.deepEqual(attempted, ["first", "second", "first", "second"]);
});
