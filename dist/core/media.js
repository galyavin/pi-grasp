export const MAX_IMAGE_BYTES = 3_000_000;
export const MAX_IMAGE_PIXELS = 8_000_000;
export const MAX_IMAGE_AXIS = 20_000;
export function checkImageDimensions(width, height) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > MAX_IMAGE_AXIS || height > MAX_IMAGE_AXIS || width * height > MAX_IMAGE_PIXELS) {
        throw new Error("image_pixel_limit: image must have positive dimensions, at most 20000 per axis and 8000000 pixels");
    }
}
/** Inspect encoded dimensions without decoding or allocating a pixel buffer. Not a pixel-validity certificate. */
export function inspectImage(bytes) {
    if (bytes.length > MAX_IMAGE_BYTES)
        throw new Error("image_byte_limit: at most 3000000 encoded bytes");
    let width = 0, height = 0, mimeType;
    if (bytes.length >= 33 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" && bytes.toString("ascii", 12, 16) === "IHDR" && bytes.readUInt32BE(8) === 13) {
        mimeType = "image/png";
        width = bytes.readUInt32BE(16);
        height = bytes.readUInt32BE(20);
        let data = false, end = false;
        for (let offset = 8; offset + 12 <= bytes.length;) {
            const length = bytes.readUInt32BE(offset), type = bytes.toString("ascii", offset + 4, offset + 8);
            if (offset + length + 12 > bytes.length)
                throw new Error("invalid_image: truncated PNG chunk");
            if (type === "IHDR" && offset !== 8)
                throw new Error("invalid_image: duplicate PNG dimensions");
            if (type === "acTL")
                throw new Error("unsupported_image: animated PNG is not supported");
            data ||= type === "IDAT" && length > 0;
            offset += length + 12;
            if (type === "IEND") {
                end = length === 0 && offset === bytes.length;
                break;
            }
        }
        if (!data || !end)
            throw new Error("invalid_image: PNG requires complete IDAT and IEND chunks");
    }
    else if (bytes.length >= 12 && bytes.readUInt16BE(0) === 0xffd8) {
        mimeType = "image/jpeg";
        for (let offset = 2; offset + 4 <= bytes.length;) {
            if (bytes[offset++] !== 0xff)
                break;
            while (bytes[offset] === 0xff)
                offset++;
            const marker = bytes[offset++];
            if (marker === undefined || marker === 0xda || marker === 0xd9)
                break;
            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7))
                continue;
            if (offset + 2 > bytes.length)
                break;
            const length = bytes.readUInt16BE(offset);
            if (length < 2 || offset + length > bytes.length)
                break;
            if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
                height = bytes.readUInt16BE(offset + 3);
                width = bytes.readUInt16BE(offset + 5);
                break;
            }
            offset += length;
        }
        if (!width || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)
            throw new Error("invalid_image: JPEG requires supported dimensions and an end marker");
    }
    else if (bytes.length >= 26 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" && bytes.readUInt32LE(4) + 8 === bytes.length) {
        mimeType = "image/webp";
        const type = bytes.toString("ascii", 12, 16);
        if (type === "VP8X" && bytes.length >= 30 && bytes.readUInt32LE(16) === 10) {
            if (bytes[20] & 2)
                throw new Error("unsupported_image: animated WebP is not supported");
            width = bytes.readUIntLE(24, 3) + 1;
            height = bytes.readUIntLE(27, 3) + 1;
        }
        let data = false, offset = 12;
        while (offset + 8 <= bytes.length) {
            const chunk = bytes.toString("ascii", offset, offset + 4), length = bytes.readUInt32LE(offset + 4);
            if (offset + 8 + length > bytes.length)
                throw new Error("invalid_image: truncated WebP chunk");
            if (chunk === "ANIM" || chunk === "ANMF")
                throw new Error("unsupported_image: animated WebP is not supported");
            if (["VP8 ", "VP8L"].includes(chunk)) {
                let frameWidth = 0, frameHeight = 0;
                const start = offset + 8;
                if (chunk === "VP8 " && length >= 10 && bytes.toString("hex", start + 3, start + 6) === "9d012a") {
                    frameWidth = bytes.readUInt16LE(start + 6) & 0x3fff;
                    frameHeight = bytes.readUInt16LE(start + 8) & 0x3fff;
                }
                else if (chunk === "VP8L" && length >= 5 && bytes[start] === 0x2f) {
                    const bits = bytes.readUInt32LE(start + 1);
                    frameWidth = (bits & 0x3fff) + 1;
                    frameHeight = ((bits >>> 14) & 0x3fff) + 1;
                }
                // Simple WebP starts with its frame; extended WebP must agree with its canvas header.
                if (offset === 12) {
                    width = frameWidth;
                    height = frameHeight;
                }
                if (data || !frameWidth || frameWidth !== width || frameHeight !== height)
                    throw new Error("invalid_image: inconsistent WebP dimensions");
                data = true;
            }
            offset += 8 + length + (length % 2);
        }
        if (!data || offset !== bytes.length)
            throw new Error("invalid_image: incomplete WebP chunks");
    }
    else
        throw new Error("unsupported_image: expected a static PNG, JPEG or WebP; use screenshot mode for SVG or page content");
    checkImageDimensions(width, height);
    return { width, height, mimeType };
}
/** Figure references are observations, never implicit fetch/crawl destinations. */
export function discoverMedia($, base) {
    const items = [], seen = new Set();
    let chars = 2, truncated = false;
    const candidates = $("main img,main canvas,main svg,main object,main embed,article img,article canvas,article svg,article object,article embed").toArray();
    candidates.push(...$("img,canvas,svg,object,embed").toArray());
    for (const element of candidates) {
        if (seen.has(element))
            continue;
        seen.add(element);
        const node = $(element), tag = element.tagName;
        let url;
        try {
            const raw = tag === "object" ? node.attr("data") : node.attr("src") || node.attr("data-src");
            const parsed = raw ? new URL(raw, base) : undefined;
            if (parsed && /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password && parsed.href.length <= 4096)
                url = parsed.href;
        }
        catch { /* Malformed or non-public-scheme references still have a capture selector. */ }
        const externalSvg = (tag === "object" || tag === "embed") && (node.attr("type")?.split(";", 1)[0]?.trim().toLowerCase() === "image/svg+xml" ||
            (url ? new URL(url).pathname.toLowerCase().endsWith(".svg") : false));
        if ((tag === "object" || tag === "embed") && !externalSvg)
            continue;
        if (items.length === 20) {
            truncated = true;
            break;
        }
        const kind = tag === "img" ? "image" : tag === "canvas" ? "canvas" : "svg";
        const id = node.attr("id");
        const path = [];
        let current = node;
        while (current.length && path.length < 12) {
            const currentTag = current.prop("tagName")?.toLowerCase();
            if (!currentTag)
                break;
            path.unshift(`${currentTag}:nth-of-type(${current.prevAll(currentTag).length + 1})`);
            if (currentTag === "body" || currentTag === "html")
                break;
            current = current.parent();
        }
        const idSelector = id ? `[id="${id.replace(/[\x00-\x1f\x7f"\\]/g, c => `\\${c.codePointAt(0).toString(16)} `)}"]` : undefined;
        const selector = idSelector && idSelector.length <= 500 ? idSelector : path.join(" > ");
        const alt = (node.attr("alt") || node.attr("aria-label") || node.children("title").first().text()).replace(/\s+/g, " ").trim().slice(0, 300);
        const caption = node.closest("figure").children("figcaption").text().replace(/\s+/g, " ").trim().slice(0, 300);
        const item = { kind, ...(url ? { url } : {}), ...(selector.length <= 500 ? { selector } : {}), ...(alt ? { alt } : {}), ...(caption ? { caption } : {}) };
        const size = JSON.stringify(item).length + 1;
        if (chars + size > 8000) {
            truncated = true;
            continue;
        }
        items.push(item);
        chars += size;
    }
    return { items, truncated };
}
