import "../globals.css";
import { hasLocale } from "next-intl";
import { notFound } from "next/navigation";
import { routing } from "@/lib/i18n/routing";
import { LocaleShell } from "@/components/layout/locale-shell";
import { RootDocument } from "@/components/layout/root-document";
import { rootMetadata, rootViewport } from "../root-metadata";

export const metadata = rootMetadata;
export const viewport = rootViewport;

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  return (
    <RootDocument lang={locale === "zh" ? "zh-CN" : "en"}>
      <LocaleShell locale={locale}>{children}</LocaleShell>
    </RootDocument>
  );
}
