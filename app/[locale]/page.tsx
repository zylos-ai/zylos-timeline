import { LandingHero } from "@/components/landing/hero";
import { LandingChannels } from "@/components/landing/channels";
import { LandingFeatures } from "@/components/landing/features";
import { LandingGetStarted } from "@/components/landing/get-started";
import { LandingLatestResearch } from "@/components/landing/latest-research";
import { LandingOwn } from "@/components/landing/own";
import { LandingFaq } from "@/components/landing/faq";
import { LandingClosing } from "@/components/landing/closing";
import { LandingFooter } from "@/components/landing/footer";
import { getContent } from "@/lib/posts";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { routing } from "@/lib/i18n/routing";
import { hasLocale } from "next-intl";
import { notFound } from "next/navigation";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: "Meta" });
  return {
    title: t("title"),
    description: t("description"),
  };
}

export default async function LandingPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  const research = getContent("research", true);
  const latestResearch = research.slice(0, 3);

  return (
    <main className="min-h-screen overflow-x-hidden">
      <LandingHero />
      <LandingChannels />
      <LandingFeatures />
      <LandingOwn />
      <LandingGetStarted />
      <LandingFaq />
      <LandingLatestResearch posts={latestResearch} total={research.length} />
      <LandingClosing />
      <LandingFooter />
    </main>
  );
}
