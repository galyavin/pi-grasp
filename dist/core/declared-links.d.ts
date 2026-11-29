import type { CheerioAPI } from "cheerio";
import type { DocumentLink } from "./documents.js";
export declare function hasDeclaredRelation(value: string | undefined): boolean;
export declare function declaredLinks($: CheerioAPI | undefined, header: string | null | undefined, responseUrl: string): {
    links: DocumentLink[];
    linksTruncated: boolean;
};
