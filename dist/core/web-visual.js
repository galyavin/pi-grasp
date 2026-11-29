import { createHash } from "node:crypto";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assertPublicUrlShape, disposePublicResponse, PublicWebClient } from "./public-web.js";
import { inspectImage, MAX_IMAGE_BYTES } from "./media.js";
/** Cancel and join the acquired body's reader, including injected streams that ignore fetch's signal. */
async function imageBytes(response, signal) {
    const reader = response.body?.getReader();
    let cancellation;
    const cancel = () => {
        disposePublicResponse(response);
        cancellation ??= reader?.cancel().catch(() => undefined) ?? Promise.resolve();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        signal.throwIfAborted();
        if (!response.ok)
            throw new Error(`Image request failed: HTTP ${response.status}`);
        if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES)
            throw new Error("image_byte_limit: at most 3000000 encoded bytes");
        const parts = [];
        let length = 0;
        if (!reader)
            throw new Error("invalid_image: empty response");
        for (;;) {
            const next = await reader.read();
            signal.throwIfAborted();
            if (next.done)
                break;
            length += next.value.byteLength;
            if (length > MAX_IMAGE_BYTES)
                throw new Error("image_byte_limit: at most 3000000 encoded bytes");
            parts.push(Buffer.from(next.value));
        }
        return Buffer.concat(parts, length);
    }
    finally {
        signal.removeEventListener("abort", cancel);
        cancel();
        await cancellation;
        reader?.releaseLock();
    }
}
export function createWebViewTool(renderer, fetchImpl) {
    const client = new PublicWebClient(), fetch = fetchImpl ?? client.fetch.bind(client);
    let active = 0;
    return defineTool({
        name: "web_view", label: "View a public image or page region",
        description: "View a public static PNG/JPEG/WebP (mode=image, no decoding/resizing) or a fresh browser viewport/CSS element (mode=screenshot). Select figures using web_read media references; no text required. Per-call attachments are not retained snapshots; Pi may resize/filter them. Pixels establish neither completeness nor truth. Limits: 3 MB, 8 million pixels, two active calls, 20-second acquisition deadline.",
        parameters: Type.Object({
            url: Type.String({ minLength: 1, maxLength: 4096 }),
            mode: Type.Enum(["image", "screenshot"], { type: "string" }),
            selector: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "Screenshot only: CSS selector matching one visible main-document element; scrolls into view. Earlier references are hints, not stable identities." })),
            wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000, description: "Screenshot only: wait after positioning, default 1000 ms. Does not certify graphics completion." })),
        }, { additionalProperties: false }),
        execute: async (_id, input, signal, _update, context) => {
            if (!input.url || input.url.length > 4096 || !["image", "screenshot"].includes(input.mode))
                throw new Error("Supply a public url and mode=image or screenshot");
            if (input.mode === "image" && (input.selector !== undefined || input.wait_ms !== undefined))
                throw new Error("selector and wait_ms require screenshot mode");
            if (input.selector !== undefined && (!input.selector.trim() || input.selector.length > 500))
                throw new Error("selector must be 1–500 characters");
            if (input.wait_ms !== undefined && (!Number.isInteger(input.wait_ms) || input.wait_ms < 0 || input.wait_ms > 5000))
                throw new Error("wait_ms must be between 0 and 5000");
            assertPublicUrlShape(new URL(input.url));
            signal?.throwIfAborted();
            if (context?.model && !context.model.input.includes("image"))
                throw new Error("image_input_unavailable: selected model does not advertise image input");
            if (active >= 2)
                throw new Error("visual_busy: two visual acquisitions are already active");
            active++;
            const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(new Error("visual_deadline: acquisition exceeded 20 seconds")), 20_000);
            const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
            try {
                let bytes, finalUrl, acquiredAt, region;
                if (input.mode === "screenshot") {
                    if (!renderer)
                        throw new Error("Screenshot renderer unavailable; install this package's Chromium");
                    const capture = await renderer.capture(input.url, { selector: input.selector, wait_ms: input.wait_ms }, combined);
                    ({ bytes, finalUrl, capturedAt: acquiredAt, region } = capture);
                }
                else {
                    const response = await fetch(input.url, { headers: { accept: "image/png,image/jpeg,image/webp" }, signal: combined });
                    bytes = await imageBytes(response, combined);
                    finalUrl = response.url || input.url;
                    acquiredAt = new Date().toISOString();
                }
                combined.throwIfAborted();
                assertPublicUrlShape(new URL(finalUrl));
                const info = inspectImage(bytes), sha256 = createHash("sha256").update(bytes).digest("hex");
                const details = {
                    url: input.url, final_url: finalUrl, acquisition: input.mode, acquired_at: acquiredAt,
                    image: { sha256, mime_type: info.mimeType, width: info.width, height: info.height, encoded_bytes: bytes.length },
                    ...(input.mode === "screenshot" ? { selector: input.selector ?? null, region, wait_ms: input.wait_ms ?? 1000, visual_completeness: "not_established" } : {}),
                    model_visibility: "not_verified", note: "Per-call image; Pi may resize or filter it. Dimensions describe encoded pixels. No text snapshot or image replay ID is created.",
                };
                return { details, content: [{ type: "text", text: JSON.stringify(details) }, { type: "image", data: bytes.toString("base64"), mimeType: info.mimeType }] };
            }
            finally {
                clearTimeout(timer);
                active--;
            }
        },
    });
}
