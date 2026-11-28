import { setRequestLocale } from "next-intl/server";
import { hasLocale } from "next-intl";
import { routing } from "@/lib/i18n/routing";
import { LegalDocument } from "@/components/legal-document";

export const metadata = {
  title: "Terms of Service | Zylos",
  description: "Terms of Service for Zylos AI",
};

export default async function TermsOfService({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (hasLocale(routing.locales, locale)) setRequestLocale(locale);
  return <LegalDocument name="terms" locale={locale} />;
}
