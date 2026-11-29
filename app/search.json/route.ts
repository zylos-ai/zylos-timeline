import { source } from "@/lib/source";
import { createTokenizer } from "@orama/tokenizers/mandarin";
import { createFromSource } from "fumadocs-core/search/server";

export const dynamic = "force-static";

const search = createFromSource(source, {
  localeMap: {
    en: { language: "english" },
    // Chinese has no spaces between words; the English tokenizer finds no words in it.
    zh: { components: { tokenizer: createTokenizer() } },
  },
});

export const GET = search.staticGET;
