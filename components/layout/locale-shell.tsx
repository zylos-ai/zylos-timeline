import { Navbar } from "@/components/layout/navbar";
import { RootProvider } from "fumadocs-ui/provider/next";
import { NextIntlClientProvider } from "next-intl";
import { setRequestLocale } from "next-intl/server";

// Chinese labels for the built-in Fumadocs UI (search, table of contents, page nav).
const zhDocsTranslations = {
  search: "搜索",
  searchNoResult: "没有找到结果",
  toc: "本页目录",
  tocNoHeadings: "没有标题",
  lastUpdate: "最后更新于",
  chooseLanguage: "选择语言",
  nextPage: "下一页",
  previousPage: "上一页",
  chooseTheme: "主题",
  editOnGithub: "在 GitHub 上编辑",
};

interface LocaleShellProps {
  children: React.ReactNode;
  locale: "en" | "zh";
}

export async function LocaleShell({ children, locale }: LocaleShellProps) {
  setRequestLocale(locale);
  const messages = (await import(`../../messages/${locale}.json`)).default;

  return (
    <NextIntlClientProvider messages={messages} locale={locale}>
      <RootProvider
        i18n={{
          locale,
          translations: locale === "zh" ? zhDocsTranslations : undefined,
          locales: [
            { name: "English", locale: "en" },
            { name: "中文", locale: "zh" },
          ],
        }}
        search={{
          options: {
            type: "static",
            api: "/search.json",
          },
        }}
        theme={{
          defaultTheme: "dark",
          enableSystem: true,
        }}
      >
        <Navbar />
        {children}
      </RootProvider>
    </NextIntlClientProvider>
  );
}
