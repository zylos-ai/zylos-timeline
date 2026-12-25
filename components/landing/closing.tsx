import { ArrowRight, Github } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { arrowShift, btnPrimary, btnSecondary, h2, section, sub, wrap } from "./styles";
import { Reveal } from "./motion";

export function LandingClosing() {
    const t = useTranslations("Closing");

    return (
        <section className={`${section} text-center`}>
            <Reveal className={wrap}>
                <h2 className={h2}>{t("heading")}</h2>
                <p className={`${sub} mx-auto`}>{t("subheading")}</p>
                <div className="mt-7 flex flex-wrap justify-center gap-3">
                    <Link href="/docs/getting-started/installation" className={btnPrimary}>
                        {t("quickStart")}
                        <ArrowRight className={arrowShift} />
                    </Link>
                    <a href="https://github.com/zylos-ai/zylos-core" target="_blank" rel="noopener noreferrer" className={btnSecondary}>
                        <Github />
                        GitHub
                    </a>
                </div>
            </Reveal>
        </section>
    );
}
