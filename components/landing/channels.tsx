import { ArrowRight } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { h2, kicker, section, sub, wrap } from "./styles";

// Official channel components (docs: /docs/channels). Names that differ in Chinese come from messages.
const channels = [
    "telegram", "lark", "feishu", "wechat", "wecom", "slack", "dingtalk",
    "discord", "whatsapp", "line", "teams", "zalo",
] as const;

const chip = "inline-flex h-9 items-center gap-2 rounded-full border border-border bg-card px-3.5 text-sm";

export function LandingChannels() {
    const t = useTranslations("Channels");

    return (
        <section className={section}>
            <div className={wrap}>
                <div className={kicker}>{t("kicker")}</div>
                <h2 className={h2}>{t("heading")}</h2>
                <p className={sub}>{t("subheading")}</p>
                <ul className="mt-8 flex flex-wrap gap-2.5">
                    <li className={`${chip} border-primary/45`}>
                        Dashboard <small className="text-xs text-subtle-foreground">{t("builtIn")}</small>
                    </li>
                    {channels.map((key) => (
                        <li key={key} className={chip}>{t(`names.${key}`)}</li>
                    ))}
                    <li>
                        <Link href="/docs/channels" className={`${chip} text-muted-foreground hover:text-foreground hover:border-subtle-foreground transition-colors`}>
                            {t("all")}
                            <ArrowRight className="h-[15px] w-[15px]" />
                        </Link>
                    </li>
                </ul>
            </div>
        </section>
    );
}
