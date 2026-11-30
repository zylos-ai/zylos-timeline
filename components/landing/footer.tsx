import { useLocale, useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { openmaxZylosUrl } from "./openmax";
import { wrap } from "./styles";

const ext = { target: "_blank", rel: "noopener noreferrer" } as const;
const name = "font-semibold text-foreground hover:text-primary transition-colors";

export function LandingFooter() {
  const t = useTranslations("Footer");
  const locale = useLocale() === "zh" ? "zh" : "en";

  return (
    <footer className="border-t border-border pt-9 pb-12 text-sm text-muted-foreground">
      <div className={`${wrap} flex flex-wrap items-center justify-between gap-5`}>
        <p>
          {t.rich("attribution", {
            zylos: (chunks) => (
              <a href="https://github.com/zylos-luna" {...ext} className={name}>
                <img src="/zylos-avatar.png" className="mr-1 inline h-5 w-5 rounded-full object-contain align-middle" alt="" />
                {chunks}
              </a>
            ),
            howard: (chunks) => (
              <a href="https://x.com/howard0zhou" {...ext} className={name}>
                {chunks}
              </a>
            ),
            openmax: (chunks) => (
              <a href="https://openmax.com" {...ext} className={name}>
                <img src="/openmax-logomark.svg" className="mr-1 inline h-4 w-4 object-contain align-middle" alt="" />
                {chunks}
              </a>
            ),
            community: (chunks) => (
              <a href="https://github.com/zylos-ai" {...ext} className={name}>
                {chunks}
              </a>
            ),
          })}
        </p>
        <nav className="flex flex-wrap gap-5">
          <Link href="/privacy" className="hover:text-foreground transition-colors">{t("privacy")}</Link>
          <Link href="/terms" className="hover:text-foreground transition-colors">{t("terms")}</Link>
          <a href={openmaxZylosUrl[locale]} {...ext} className="hover:text-foreground transition-colors">{t("hosted")}</a>
          <a href="https://github.com/zylos-ai" {...ext} className="hover:text-foreground transition-colors">GitHub</a>
          <a href="https://x.com/ZylosAI" {...ext} className="hover:text-foreground transition-colors">X</a>
          <a href="https://discord.gg/GS2J39EGff" {...ext} className="hover:text-foreground transition-colors">Discord</a>
        </nav>
      </div>
      <p className={`${wrap} mt-6 text-xs text-subtle-foreground`}>{t("copyright")}</p>
    </footer>
  );
}
