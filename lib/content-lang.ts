// Research notes have no language field; most are English, a few are Chinese.
// Judge by Han characters in the title and description so the page can mark
// each note in its own language (WCAG "language of parts").
export function contentLang(...texts: (string | undefined)[]): "en" | "zh-CN" {
    const han = texts.join(" ").match(/[㐀-鿿]/g)?.length ?? 0;
    return han >= 4 ? "zh-CN" : "en";
}
