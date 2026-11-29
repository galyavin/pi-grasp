import { Acquisition } from "./acquisition.js";
import { type SourceRecord } from "./source-records.js";
import type { DocumentInput } from "./documents.js";
export interface XConfiguration {
    credential: () => string | undefined;
    fullArchive?: boolean;
}
export declare function xPostId(raw: string): string | undefined;
export declare function xCredential(config: XConfiguration): string;
export declare function parseXRecords(payload: any): SourceRecord[];
export declare function searchX(query: string, limit: number, scope: Acquisition, config: XConfiguration, freshness?: 'day' | 'week' | 'month' | 'year', pages?: number): Promise<{
    records: SourceRecord[];
    incomplete: boolean;
    window: {
        from: string;
        endpoint: string;
        verified: boolean;
    };
    key: string;
}>;
export declare function readX(url: string, scope: Acquisition, config: XConfiguration): Promise<DocumentInput>;
