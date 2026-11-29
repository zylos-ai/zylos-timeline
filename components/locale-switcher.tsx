"use client";

import { useLocale, useTranslations } from "next-intl";
import { getPathname, usePathname } from "@/lib/i18n/navigation";
import { routing } from "@/lib/i18n/routing";

export function LocaleSwitcher() {
  const locale = useLocale();
  const pathname = usePathname();
  const t = useTranslations("LocaleSwitcher");

  return (
    <div className="flex items-center gap-1 text-sm" role="group" aria-label="Language switcher">
      {routing.locales.map((l) => {
        const isCurrent = l === locale;

        if (isCurrent) {
          return (
            <span
              key={l}
              aria-current="true"
              className="px-2 py-1 rounded text-primary font-medium"
            >
              {t(l)}
            </span>
          );
        }

        // The static export has no middleware, so link straight to the target
        // locale's canonical URL (English unprefixed) instead of next-intl's
        // <Link locale>, which forces an /en/ prefix for the default locale.
        return (
          <a
            key={l}
            href={getPathname({ href: pathname, locale: l })}
            aria-label={`Switch to ${l === "en" ? "English" : "Chinese"}`}
            className="px-2 py-1 rounded transition-colors text-muted-foreground hover:text-foreground"
          >
            {t(l)}
          </a>
        );
      })}
    </div>
  );
}
