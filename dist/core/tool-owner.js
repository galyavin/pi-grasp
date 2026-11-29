/** One owner per registration. Failed close never reopens tool admission. */
export function createToolOwner(cleanup = [], live = () => false) {
    const lifetime = new AbortController();
    const active = new Set();
    let shutdownPromise;
    return {
        isQuiescent: () => active.size === 0 && !live(),
        wrap(tool) {
            return {
                ...tool,
                async execute(id, params, signal, onUpdate, context) {
                    if (lifetime.signal.aborted)
                        throw new Error("Search tools session is shutting down");
                    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
                    const call = Promise.resolve().then(() => {
                        combined.throwIfAborted();
                        return tool.execute(id, params, combined, onUpdate, context);
                    });
                    active.add(call);
                    try {
                        const result = await call;
                        if (lifetime.signal.aborted)
                            throw new Error("Search tools session stopped");
                        return result;
                    }
                    finally {
                        active.delete(call);
                    }
                },
            };
        },
        shutdown() {
            if (shutdownPromise)
                return shutdownPromise;
            shutdownPromise = (async () => {
                const outcomes = Promise.allSettled(cleanup.map((close) => Promise.resolve().then(close)));
                await Promise.allSettled([...active]);
                const failures = (await outcomes).flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
                if (live())
                    failures.push(new Error("Research resources remain live; owner retained"));
                if (failures.length)
                    throw new AggregateError(failures, "Search tools cleanup failed");
            })().catch((error) => {
                shutdownPromise = undefined;
                throw error;
            });
            // Abort listeners run synchronously and can call shutdown again.
            lifetime.abort(new Error("Search tools session stopped"));
            return shutdownPromise;
        },
    };
}
