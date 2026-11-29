import { Type } from "typebox";
import type { DocumentLibrary, LibraryReadInput } from "./document-library.js";
export declare const DOCUMENT_ANCHOR: Type.TObject<{
    source_id: Type.TString;
    revision: Type.TString;
    page: Type.TInteger;
    start: Type.TInteger;
    end: Type.TOptional<Type.TInteger>;
    unit: Type.TLiteral<"utf16">;
}>;
export declare const DOCUMENT_READ_PARAMETERS: Type.TObject<{
    source_id: Type.TOptional<Type.TString>;
    anchor: Type.TOptional<Type.TUnion<[Type.TObject<{
        source_id: Type.TString;
        revision: Type.TString;
        page: Type.TInteger;
        start: Type.TInteger;
        end: Type.TOptional<Type.TInteger>;
        unit: Type.TLiteral<"utf16">;
    }>, Type.TObject<{
        source_id: Type.TString;
        revision: Type.TString;
        page: Type.TInteger;
        object_id: Type.TString;
        start: Type.TInteger;
        end: Type.TOptional<Type.TInteger>;
        unit: Type.TLiteral<"utf16">;
        view: Type.TLiteral<"structure">;
        part: Type.TOptional<Type.TLiteral<"headers">>;
    }>]>>;
    region: Type.TOptional<Type.TObject<{
        page: Type.TInteger;
        bbox: Type.TTuple<[Type.TNumber, Type.TNumber, Type.TNumber, Type.TNumber]>;
        unit: Type.TLiteral<"pdf_canvas_top_left">;
    }>>;
    context: Type.TOptional<Type.TEnum<["passage", "page"]>>;
    pages: Type.TOptional<Type.TArray<Type.TInteger>>;
    text_method: Type.TOptional<Type.TEnum<["text", "ocr"]>>;
    metadata: Type.TOptional<Type.TLiteral<"full">>;
    include_images: Type.TOptional<Type.TBoolean>;
    offset: Type.TOptional<Type.TInteger>;
    end_offset: Type.TOptional<Type.TInteger>;
    max_chars: Type.TOptional<Type.TInteger>;
}>;
/** One delivery adapter for document_read and existing web_read consumers. */
export declare function readRetainedDocument(library: Pick<DocumentLibrary, "read">, input: LibraryReadInput, signal?: AbortSignal, context?: {
    model?: {
        input: readonly string[];
    };
}): Promise<{
    details: Record<string, unknown>;
    content: ({
        type: "image";
        data: string;
        mimeType: "image/png";
        text?: undefined;
    } | {
        type: "text";
        text: string;
    })[];
}>;
export declare function documentTools(get: () => DocumentLibrary): ((import("@earendil-works/pi-coding-agent").ToolDefinition<Type.TObject<{
    action: Type.TOptional<Type.TEnum<["prepare", "resume", "inspect", "release", "evict_index"]>>;
    request_key: Type.TOptional<Type.TString>;
    url: Type.TOptional<Type.TString>;
    file: Type.TOptional<Type.TString>;
    source_id: Type.TOptional<Type.TString>;
    pages: Type.TOptional<Type.TArray<Type.TInteger>>;
    filter: Type.TOptional<Type.TString>;
    after_source_id: Type.TOptional<Type.TString>;
    limit: Type.TOptional<Type.TInteger>;
    views: Type.TOptional<Type.TArray<Type.TEnum<["text", "semantic", "visual", "ocr", "structure"]>>>;
    max_units: Type.TOptional<Type.TInteger>;
    retry_failed: Type.TOptional<Type.TBoolean>;
}>, Record<string, unknown>, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>) | (import("@earendil-works/pi-coding-agent").ToolDefinition<Type.TObject<{
    query: Type.TString;
    source_ids: Type.TArray<Type.TString>;
    mode: Type.TOptional<Type.TEnum<["literal", "lexical", "semantic", "hybrid", "visual"]>>;
    limit: Type.TOptional<Type.TInteger>;
    lexical_fallback: Type.TOptional<Type.TBoolean>;
}>, Record<string, unknown>, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>) | (import("@earendil-works/pi-coding-agent").ToolDefinition<Type.TObject<{
    source_id: Type.TOptional<Type.TString>;
    anchor: Type.TOptional<Type.TUnion<[Type.TObject<{
        source_id: Type.TString;
        revision: Type.TString;
        page: Type.TInteger;
        start: Type.TInteger;
        end: Type.TOptional<Type.TInteger>;
        unit: Type.TLiteral<"utf16">;
    }>, Type.TObject<{
        source_id: Type.TString;
        revision: Type.TString;
        page: Type.TInteger;
        object_id: Type.TString;
        start: Type.TInteger;
        end: Type.TOptional<Type.TInteger>;
        unit: Type.TLiteral<"utf16">;
        view: Type.TLiteral<"structure">;
        part: Type.TOptional<Type.TLiteral<"headers">>;
    }>]>>;
    region: Type.TOptional<Type.TObject<{
        page: Type.TInteger;
        bbox: Type.TTuple<[Type.TNumber, Type.TNumber, Type.TNumber, Type.TNumber]>;
        unit: Type.TLiteral<"pdf_canvas_top_left">;
    }>>;
    context: Type.TOptional<Type.TEnum<["passage", "page"]>>;
    pages: Type.TOptional<Type.TArray<Type.TInteger>>;
    text_method: Type.TOptional<Type.TEnum<["text", "ocr"]>>;
    metadata: Type.TOptional<Type.TLiteral<"full">>;
    include_images: Type.TOptional<Type.TBoolean>;
    offset: Type.TOptional<Type.TInteger>;
    end_offset: Type.TOptional<Type.TInteger>;
    max_chars: Type.TOptional<Type.TInteger>;
}>, unknown, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>))[];
