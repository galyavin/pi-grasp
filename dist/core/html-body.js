import { load } from "cheerio";
/** Preserve quotation and code boundaries instead of flattening authored stance. */
export function htmlBody(html) {
    const $ = load(html, {}, false);
    $('script,style,button,faceplate-screen-reader-content').remove();
    const walk = (node) => {
        if (node.type === 'text')
            return node.data ?? '';
        const tag = node.name ?? '';
        const children = () => (node.children ?? []).map(walk).join('');
        if (tag === 'pre') {
            const text = $(node).text();
            const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(s => s.length + 1)));
            return `\n\n${fence}\n${text}\n${fence}\n\n`;
        }
        if (tag === 'blockquote')
            return '\n\n' + children().trim().split('\n').map((line) => '> ' + line).join('\n') + '\n\n';
        if (tag === 'br')
            return '\n';
        if (tag === 'a') {
            const label = children(), href = $(node).attr('href') ?? '';
            return /^https?:\/\//i.test(href) || href.startsWith('/')
                ? `[${label.replace(/[\\\[\]]/g, '\\$&')}](${href.replace(/[()\s]/g, char => char === '(' ? '%28' : char === ')' ? '%29' : encodeURIComponent(char))})` : label;
        }
        if (tag === 'code') {
            const value = $(node).text(), fence = '`'.repeat(Math.max(1, ...(value.match(/`+/g) ?? []).map(s => s.length + 1)));
            return fence + (/^`|`$/.test(value) ? ' ' + value + ' ' : value) + fence;
        }
        if (/^h[1-6]$/.test(tag))
            return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + children().trim() + '\n\n';
        if (['p', 'div', 'li', 'ul', 'ol', 'table', 'tr'].includes(tag))
            return '\n' + (tag === 'li' ? '- ' : '') + children() + '\n';
        return children();
    };
    return $.root().contents().toArray().map(walk).join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
