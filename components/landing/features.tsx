import { Activity, ArrowRight, History, LayoutDashboard, Network, Repeat } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { cn } from "@/lib/utils";
import { card, h2, kicker, section, sub, wrap } from "./styles";

type FeatureKey = "oneConsciousness" | "contextGuaranteed" | "selfHealing" | "bestInClass" | "dashboard";

type FeatureLink = { href: string; label: "bestInClass.link" | "dashboard.link" };

const features: { key: FeatureKey; icon: LucideIcon; wide?: boolean; link?: FeatureLink }[] = [
    { key: "oneConsciousness", icon: Network },
    { key: "contextGuaranteed", icon: History },
    { key: "selfHealing", icon: Activity },
    { key: "bestInClass", icon: Repeat, wide: true, link: { href: "/docs/getting-started/runtimes", label: "bestInClass.link" } },
    { key: "dashboard", icon: LayoutDashboard, wide: true, link: { href: "/docs/dashboard", label: "dashboard.link" } },
];

export function LandingFeatures() {
    const t = useTranslations("Features");

    return (
        <section id="features" className={section}>
            <div className={wrap}>
                <div className={kicker}>{t("kicker")}</div>
                <h2 className={h2}>{t("heading")}</h2>
                <p className={sub}>{t("subheading")}</p>

                <div className="mt-10 grid grid-cols-1 gap-4 md:grid-cols-6">
                    {features.map(({ key, icon: Icon, wide, link }) => (
                        <div key={key} className={cn(card, "p-6", wide ? "md:col-span-3" : "md:col-span-2")}>
                            <div className="mb-4 grid h-9 w-9 place-items-center rounded-[9px] border border-border bg-muted text-foreground">
                                <Icon className="h-[18px] w-[18px]" />
                            </div>
                            <h3 className="mb-2 text-[17px] font-semibold tracking-[-0.01em]">{t(`${key}.title`)}</h3>
                            <p className="text-[14.5px] leading-relaxed text-muted-foreground">{t(`${key}.description`)}</p>
                            {link && (
                                <Link href={link.href} className="mt-3.5 inline-flex items-center gap-1.5 text-sm text-foreground hover:text-primary transition-colors">
                                    {t(link.label)}
                                    <ArrowRight className="h-[15px] w-[15px]" />
                                </Link>
                            )}
                        </div>
                    ))}
                </div>
            </div>
        </section>
    );
}
