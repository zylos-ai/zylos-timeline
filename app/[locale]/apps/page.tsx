import { ArrowRight } from "lucide-react";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import { androidBetaFormUrl } from "@/components/landing/channels";
import { LandingFooter } from "@/components/landing/footer";
import { arrowShift, btnSecondary, card, wrap } from "@/components/landing/styles";
import { Link } from "@/lib/i18n/navigation";
import { routing } from "@/lib/i18n/routing";

type PageProps = { params: Promise<{ locale: string }> };

const appCard = `${card} flex flex-col items-start p-6`;
const appName = "mt-4 text-[20px] font-semibold tracking-[-0.01em]";
const appMeta = "mt-1 text-[13.5px] text-subtle-foreground";
const appBody = "mt-3 mb-6 flex-1 text-[15px] leading-relaxed text-muted-foreground";

async function getAppsLocale({ params }: PageProps) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return locale;
}

export async function generateMetadata(props: PageProps) {
  const locale = await getAppsLocale(props);
  const t = await getTranslations({ locale, namespace: "Apps" });
  return { title: t("metaTitle"), description: t("description") };
}

export default async function Apps(props: PageProps) {
  const locale = await getAppsLocale(props);
  setRequestLocale(locale);
  const t = await getTranslations("Apps");
  const app = await getTranslations("Channels.platforms.app");

  return (
    <>
      <main className={`${wrap} pt-32 pb-20 md:pt-40 md:pb-28`}>
        <div className="mx-auto max-w-[800px]">
          <h1 className="text-[36px] font-bold leading-[1.15] tracking-[-0.025em] md:text-[48px]">{t("title")}</h1>
          <p className="mt-4 text-[17px] leading-relaxed text-muted-foreground">{t("description")}</p>

          <div className="mt-10 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className={appCard}>
              <img src="/desk/icon.png" alt="" width={64} height={64} className="-ml-1.5 h-16 w-16" />
              <h2 className={appName}>Zylos Desk</h2>
              <p className={appMeta}>{t("desk.meta")}</p>
              <p className={appBody}>{t("desk.body")}</p>
              <Link href="/desk" className={btnSecondary}>
                {t("desk.link")}
                <ArrowRight aria-hidden="true" className={arrowShift} />
              </Link>
            </div>
            <div className={appCard}>
              <img src="/app/icon.png" alt="" width={52} height={52} className="my-1.5 h-[52px] w-[52px] rounded-xl border border-border" />
              <h2 className={appName}>{app("title")}</h2>
              <p className={appMeta}>{app("meta")}</p>
              <p className={appBody}>{app("body")}</p>
              <a href={androidBetaFormUrl} target="_blank" rel="noopener noreferrer" className={btnSecondary}>
                {app("link")}
                <ArrowRight aria-hidden="true" className={arrowShift} />
              </a>
            </div>
          </div>
        </div>
      </main>
      <LandingFooter />
    </>
  );
}
