import { ArrowRight } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { openmaxZylosUrl } from "./openmax";
import { arrowShift, h2, kicker, section, sub, wrap } from "./styles";
import { FaqAccordion, type FaqItem } from "./faq-accordion";

// Question order on the page. Keys match Faq.items in messages.
const linkClass =
    "text-foreground underline decoration-border underline-offset-4 transition-colors hover:text-primary hover:decoration-primary";

const questions = ["free", "plans", "data", "machine", "context", "safety", "phone"] as const;

export function LandingFaq() {
    const t = useTranslations("Faq");
    const locale = useLocale() === "zh" ? "zh" : "en";

    const items: FaqItem[] = questions.map((key) => ({
        key,
        question: t(`items.${key}.q`),
        answer: t.rich(`items.${key}.a`, {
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
        }),
    }));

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
                        className="group mt-5 inline-flex items-center gap-1.5 text-sm text-foreground transition-colors hover:text-primary"
                    >
                        {t("more")}
                        <ArrowRight className={`h-[15px] w-[15px] ${arrowShift}`} />
                    </a>
                </div>

                <FaqAccordion items={items} />
            </div>
        </section>
    );
}
