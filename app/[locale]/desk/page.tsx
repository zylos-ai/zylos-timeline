import { Download } from "lucide-react";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import { LandingFooter } from "@/components/landing/footer";
import { btnPrimary, wrap } from "@/components/landing/styles";
import { deskRelease } from "@/lib/desk-release";
import { routing } from "@/lib/i18n/routing";

type PageProps = { params: Promise<{ locale: string }> };

const steps = ["open", "connect", "allow"] as const;

async function getDeskLocale({ params }: PageProps) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return locale;
}

export async function generateMetadata(props: PageProps) {
  const locale = await getDeskLocale(props);
  const t = await getTranslations({ locale, namespace: "DeskDownload" });
  return { title: t("metaTitle"), description: t("description") };
}

export default async function DeskDownload(props: PageProps) {
  const locale = await getDeskLocale(props);
  setRequestLocale(locale);
  const t = await getTranslations("DeskDownload");

  return (
    <>
      <main className={`${wrap} pt-32 pb-20 md:pt-40 md:pb-28`}>
        <div className="mx-auto max-w-[640px]">
          <img src="/desk/icon.png" alt="" width={96} height={96} className="-ml-2 h-24 w-24" />
          <h1 className="mt-5 text-[36px] font-bold leading-[1.15] tracking-[-0.025em] md:text-[48px]">{t("title")}</h1>
          <p className="mt-4 text-[17px] leading-relaxed text-muted-foreground">{t("description")}</p>

          <a href={deskRelease.url} className={`${btnPrimary} mt-8`}>
            <Download aria-hidden="true" />
            {t("download")}
          </a>
          <p className="mt-4 text-[13.5px] text-subtle-foreground">
            {t("release", { version: deskRelease.version, size: deskRelease.size })}
          </p>

          <h2 className="mt-14 border-t border-border pt-10 text-[22px] font-bold tracking-[-0.02em]">{t("installHeading")}</h2>
          <ol className="mt-6 flex flex-col gap-[22px]">
            {steps.map((step, index) => (
              <li key={step} className="grid grid-cols-[32px_1fr] gap-3.5">
                <span className="grid h-8 w-8 place-items-center rounded-full border border-border bg-card font-mono text-[13px] font-semibold text-muted-foreground">
                  {index + 1}
                </span>
                <div>
                  <h3 className="mb-0.5 font-semibold">{t(`steps.${step}.title`)}</h3>
                  <p className="text-[14.5px] text-muted-foreground">{t(`steps.${step}.body`)}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-8 text-[13.5px] text-subtle-foreground">{t("updates")}</p>
        </div>
      </main>
      <LandingFooter />
    </>
  );
}
