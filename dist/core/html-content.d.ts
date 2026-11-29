/** Parses acquired bytes only. No scripts, resource loaders, or network callbacks. */
export declare function mainContent(html: string): {
    html: string;
    method: "landmark" | "readability" | "reducer";
};
/** Narrow observable challenge signatures, not an assertion that a page is good. */
export declare function htmlObstacle(html: string): "challenge" | undefined;
