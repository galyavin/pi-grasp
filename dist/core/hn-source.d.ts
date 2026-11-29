import { Acquisition } from "./acquisition.js";
import { type SourceRecord } from "./source-records.js";
import type { DocumentInput } from "./documents.js";
export declare function hnItemId(raw: string): string | undefined;
/** The fragment names an exact comment, not an interchangeable story URL. */
export declare function hnTargetId(raw: string): string | undefined;
/** Literal > indicators stay visible but unclassified; HTML blockquotes own quotes. */
export declare function hnBody(html: string): string;
export interface HNSelection {
    type: 'stories' | 'comments';
    pages?: number;
}
/** Unhighlighted index declarations; highlights and ranking are not authored text. */
export declare function parseHNSearch(value: unknown, type: HNSelection['type'], page?: number): {
    records: SourceRecord[];
    incomplete: boolean;
    next: boolean;
};
export declare function searchHN(query: string, selection: HNSelection, limit: number, scope: Acquisition, freshness?: 'day' | 'week' | 'month' | 'year'): Promise<{
    records: SourceRecord[];
    incomplete: boolean;
}>;
export declare function parseHNPage(html: string, page: string, targetId?: string | undefined): {
    records: SourceRecord[];
    article?: string;
    next?: string;
    incomplete: boolean;
};
export declare function readHN(url: string, scope: Acquisition): Promise<DocumentInput>;
