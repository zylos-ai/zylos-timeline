import { ArrowRight, ChevronDown } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { openmaxZylosUrl } from "./openmax";
import { h2, kicker, section, sub, wrap } from "./styles";

// Question order on the page. Keys match Faq.items in messages.
const linkClass =
    "text-foreground underline decoration-border underline-offset-4 transition-colors hover:text-primary hover:decoration-primary";

const questions = ["free", "plans", "data", "machine", "context", "safety", "phone"] as const;

export function LandingFaq() {
    const t = useTranslations("Faq");
    const locale = useLocale() === "zh" ? "zh" : "en";

    return (
        <section id="faq" className={section}>
            <div className={`${wrap} grid gap-8 md:grid-cols-[1fr_1.6fr] md:gap-12`}>
                <div>
                    <div className={kicker}>{t("kicker")}</div>
                    <h2 className={h2}>{t("heading")}</h2>
                    <p className={sub}>{t("subheading")}</p>
                    <a
                        href="https://github.com/zylos-ai/zylos-core/issues"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-5 inline-flex items-center gap-1.5 text-sm text-foreground transition-colors hover:text-primary"
                    >
                        {t("more")}
                        <ArrowRight className="h-[15px] w-[15px]" />
                    </a>
                </div>

                <div className="border-t border-border">
                    {questions.map((key, i) => (
                        <details key={key} className="group border-b border-border" open={i === 0}>
                            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 text-[16px] font-medium [&::-webkit-details-marker]:hidden">
                                {t(`items.${key}.q`)}
                                <ChevronDown className="h-[18px] w-[18px] shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
                            </summary>
                            <p className="pb-5 text-[14.5px] leading-relaxed text-muted-foreground">
                                {t.rich(`items.${key}.a`, {
                                    openmax: (chunks) => (
                                        <a
                                            href={openmaxZylosUrl[locale]}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className={linkClass}
                                        >
                                            {chunks}
                                        </a>
                                    ),
                                    privacy: (chunks) => (
                                        <Link href="/app/privacy" className={linkClass}>
                                            {chunks}
                                        </Link>
                                    ),
                                })}
                            </p>
                        </details>
                    ))}
                </div>
            </div>
        </section>
    );
}
