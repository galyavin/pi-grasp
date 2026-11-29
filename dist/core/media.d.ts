import type { CheerioAPI } from "cheerio";
export declare const MAX_IMAGE_BYTES = 3000000;
export declare const MAX_IMAGE_PIXELS = 8000000;
export declare const MAX_IMAGE_AXIS = 20000;
export interface ImageInfo {
    width: number;
    height: number;
    mimeType: "image/png" | "image/jpeg" | "image/webp";
}
export interface ScreenshotOptions {
    selector?: string;
    wait_ms?: number;
}
export interface VisualAcquisition extends ImageInfo {
    bytes: Buffer;
    finalUrl: string;
    capturedAt: string;
    region?: {
        x: number;
        y: number;
        width: number;
        height: number;
    };
}
export interface VisualAcquirer {
    capture(url: string, options: ScreenshotOptions, signal?: AbortSignal): Promise<VisualAcquisition>;
}
export interface MediaReference {
    kind: "image" | "canvas" | "svg";
    url?: string;
    selector?: string;
    alt?: string;
    caption?: string;
}
export interface MediaDiscovery {
    items: MediaReference[];
    truncated: boolean;
}
export declare function checkImageDimensions(width: number, height: number): void;
/** Inspect encoded dimensions without decoding or allocating a pixel buffer. Not a pixel-validity certificate. */
export declare function inspectImage(bytes: Buffer): ImageInfo;
/** Figure references are observations, never implicit fetch/crawl destinations. */
export declare function discoverMedia($: CheerioAPI, base: string): MediaDiscovery;
