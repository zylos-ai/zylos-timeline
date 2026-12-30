import { ArrowRight, LayoutDashboard, Server, Smartphone } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { arrowShift, card, h2, kicker, section, sub, wrap } from "./styles";
import { RevealGroup, RevealItem } from "./motion";

// Where Zylos runs and where you reach it. The App links to the Android beta sign-up form until it is public on Google Play.
export const androidBetaFormUrl = "https://docs.google.com/forms/d/e/1FAIpQLScviD9bCc7TuSfeyhRBVVfAx4hu2Nx9Yfj-xGeOw0x2_rKxVQ/viewform";

type PlatformLink = {
    href: string;
    label: "platforms.server.link" | "platforms.dashboard.link" | "platforms.app.link";
    external?: boolean;
};

const platforms: { key: "server" | "dashboard" | "app"; icon: LucideIcon; link?: PlatformLink }[] = [
    { key: "server", icon: Server, link: { href: "/docs/getting-started/installation", label: "platforms.server.link" } },
    { key: "dashboard", icon: LayoutDashboard, link: { href: "/docs/dashboard", label: "platforms.dashboard.link" } },
    { key: "app", icon: Smartphone, link: { href: androidBetaFormUrl, label: "platforms.app.link", external: true } },
];

// Official channel components (docs: /docs/channels). Names that differ in Chinese come from messages.
const channels = [
    "telegram", "lark", "feishu", "wechat", "wecom", "slack", "dingtalk",
    "discord", "whatsapp", "line", "teams", "zalo",
] as const;

const platformLink = "group mt-3.5 inline-flex items-center gap-1.5 text-sm text-foreground transition-colors hover:text-primary";
const chip = "inline-flex h-9 items-center gap-2 rounded-full border border-border bg-card px-3.5 text-sm";

export function LandingChannels() {
    const t = useTranslations("Channels");

    return (
        <section className={section}>
            <div className={wrap}>
                <div className={kicker}>{t("kicker")}</div>
                <h2 className={h2}>{t("heading")}</h2>
                <p className={sub}>{t("subheading")}</p>

                <RevealGroup className="mt-9 grid grid-cols-1 gap-4 md:grid-cols-3" stagger={0.05}>
                    {platforms.map(({ key, icon: Icon, link }) => (
                        <RevealItem key={key} className={`${card} flex flex-col p-6 transition-colors duration-150 hover:border-subtle-foreground/60`}>
                            <div className="mb-4 grid h-9 w-9 place-items-center rounded-[9px] border border-border bg-muted text-foreground">
                                <Icon className="h-[18px] w-[18px]" />
                            </div>
                            <h3 className="text-[17px] font-semibold tracking-[-0.01em]">{t(`platforms.${key}.title`)}</h3>
                            <div className="mt-1 font-mono text-[12.5px] text-subtle-foreground">{t(`platforms.${key}.meta`)}</div>
                            <p className="mt-3 flex-1 text-[14.5px] leading-relaxed text-muted-foreground">{t(`platforms.${key}.body`)}</p>
                            {link && (link.external ? (
                                <a href={link.href} target="_blank" rel="noopener noreferrer" className={platformLink}>
                                    {t(link.label)}
                                    <ArrowRight className={`h-[15px] w-[15px] ${arrowShift}`} />
                                </a>
                            ) : (
                                <Link href={link.href} className={platformLink}>
                                    {t(link.label)}
                                    <ArrowRight className={`h-[15px] w-[15px] ${arrowShift}`} />
                                </Link>
                            ))}
                        </RevealItem>
                    ))}
                </RevealGroup>

                <p className="mt-10 text-[15px] text-muted-foreground">{t("chatApps")}</p>
                <ul className="mt-4 flex flex-wrap gap-2.5">
                    {channels.map((key) => (
                        <li key={key} className={chip}>{t(`names.${key}`)}</li>
                    ))}
                    <li>
                        <Link href="/docs/channels" className={`group ${chip} text-muted-foreground hover:text-foreground hover:border-subtle-foreground transition-colors`}>
                            {t("all")}
                            <ArrowRight className={`h-[15px] w-[15px] ${arrowShift}`} />
                        </Link>
                    </li>
                </ul>
            </div>
        </section>
    );
}
