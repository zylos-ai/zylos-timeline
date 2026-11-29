import { defineI18n } from "fumadocs-core/i18n";

export const i18n = defineI18n({
  defaultLanguage: "en",
  languages: ["en", "zh"],
  // English pages live at /docs/... (next-intl localePrefix "as-needed"), not /en/docs/...
  hideLocale: "default-locale",
});
