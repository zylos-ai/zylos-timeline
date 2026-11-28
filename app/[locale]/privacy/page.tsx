import { setRequestLocale } from "next-intl/server";
import { hasLocale } from "next-intl";
import { routing } from "@/lib/i18n/routing";
import { LegalDocument } from "@/components/legal-document";

export const metadata = {
  title: "Privacy Policy | Zylos",
  description: "Privacy Policy for Zylos AI",
};

export default async function PrivacyPolicy({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (hasLocale(routing.locales, locale)) setRequestLocale(locale);
  return <LegalDocument name="privacy" locale={locale} />;
}
