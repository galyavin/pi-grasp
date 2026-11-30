import type { DocumentInput, SourceSpan } from "./documents.js";
import type { DateEvidence } from "./date-evidence.js";
/** Search freshness windows in days. */
export declare const FRESHNESS_DAYS: {
    readonly day: 1;
    readonly week: 7;
    readonly month: 30;
    readonly year: 365;
};
/** One declared date, clipped to 100 characters. */
export declare function declaredDate(kind: DateEvidence["kind"], field: string, value: string): DateEvidence;
/** Parent and thread ids that records cite but the returned document does not contain. */
export declare function recordMissingContext(source: DocumentInput, ids: Set<string>): void;
/** An observed record, not a claim that its content is true or current. */
export interface SourceRecord {
    id: string;
    url: string;
    kind: "post" | "comment" | "excerpt";
    title?: string;
    author?: string;
    author_id?: string;
    parent_id?: string;
    thread_id?: string;
    referenced_ids?: string[];
    references?: Array<{
        id: string;
        type: string;
    }>;
    date_evidence?: DateEvidence[];
    representation: string;
    text: string;
}
export type SourceContext = Pick<SourceRecord, 'author' | 'author_id' | 'parent_id' | 'thread_id' | 'referenced_ids' | 'references'> & Partial<Pick<SourceRecord, 'id' | 'kind' | 'representation'>>;
/** Carry only observed identity/relationships, never inferred author or stance. */
export declare function sourceContext(record: SourceContext): SourceContext | undefined;
export interface RecordSpan extends SourceSpan, Omit<SourceRecord, "text"> {
    role: "target" | "context";
    quotes: SourceSpan[];
}
/** Labels live outside authored bodies; all offsets refer to this immutable text. */
export declare function recordDocument(records: SourceRecord[], target: string | undefined, metadata: Record<string, unknown>): DocumentInput;
