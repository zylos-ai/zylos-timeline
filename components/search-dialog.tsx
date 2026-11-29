"use client";

import { create } from "@orama/orama";
import { createTokenizer } from "@orama/tokenizers/mandarin";
import { useDocsSearch } from "fumadocs-core/search/client";
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from "fumadocs-ui/components/dialog/search";
import { useI18n } from "fumadocs-ui/contexts/i18n";
import { useMemo } from "react";

type Result = { type: string; content: unknown };

// Orama ranks pages by body matches, so a page that mentions a word often beats
// the page named after it ("dashboard" listed Configuration before Dashboard).
// Keep Orama's order but move pages whose title contains the query to the top,
// an exact title match first.
function titleFirst<T extends Result>(items: T[], search: string): T[] {
  const q = search.trim().toLowerCase();
  if (!q) return items;
  const groups: T[][] = [];
  for (const item of items) {
    if (item.type === "page" || groups.length === 0) groups.push([]);
    groups[groups.length - 1].push(item);
  }
  const rank = (group: T[]) => {
    const head = group[0];
    if (head.type !== "page" || typeof head.content !== "string") return 2;
    const title = head.content.replace(/<[^>]+>/g, "").trim().toLowerCase();
    return title === q ? 0 : title.includes(q) ? 1 : 2;
  };
  return groups
    .map((group, i) => ({ group, i, r: rank(group) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .flatMap((g) => g.group);
}

// The exported index is keyed by locale ("en", "zh"). Fumadocs' default static
// client passes that key to Orama as the language, which Orama rejects, so every
// search silently returned nothing. Create each database with the same tokenizer
// the index was built with (app/search.json/route.ts).
function initOrama(locale?: string) {
  if (locale === "zh") {
    return create({ schema: { _: "string" }, components: { tokenizer: createTokenizer() } });
  }
  return create({ schema: { _: "string" }, language: "english" });
}

export default function DocsSearchDialog(props: SharedProps) {
  const { locale } = useI18n();
  const { search, setSearch, query } = useDocsSearch({
    type: "static",
    from: "/search.json",
    locale,
    initOrama,
  });

  const items = useMemo(
    () => (query.data === "empty" ? null : query.data && titleFirst(query.data, search)),
    [query.data, search],
  );

  return (
    <SearchDialog search={search} onSearchChange={setSearch} isLoading={query.isLoading} {...props}>
      <SearchDialogOverlay className="z-[60]" />
      <SearchDialogContent className="z-[60]">
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList items={items} />
      </SearchDialogContent>
    </SearchDialog>
  );
}
