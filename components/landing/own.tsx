import { ArrowRight, Check, HardDrive, Lock } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { arrowShift, card, h2, kicker, section, wrap } from "./styles";
import { RevealGroup, RevealItem } from "./motion";

const runtimes = [
    { name: "Claude Code", key: "claude" },
    { name: "Codex", key: "codex" },
    { name: "Antigravity", key: "agy" },
] as const;

export function LandingOwn() {
    const t = useTranslations("Own");
    const items = t.raw("local.items") as string[];

    return (
        <section className={section}>
            <div className={wrap}>
                <div className={kicker}>{t("kicker")}</div>
                <h2 className={`${h2} max-w-[760px]`}>{t("heading")}</h2>

                <RevealGroup className="mt-10 grid grid-cols-1 gap-4 md:grid-cols-2" stagger={0.06}>
                    <RevealItem className={`${card} flex flex-col p-6 transition-colors duration-150 hover:border-subtle-foreground/60`}>
                        <h3 className="mb-2 text-[17px] font-semibold tracking-[-0.01em]">{t("plan.title")}</h3>
                        <p className="text-[14.5px] leading-relaxed text-muted-foreground">{t("plan.body")}</p>
                        <ul className="mt-5 flex flex-col gap-2">
                            {runtimes.map(({ name, key }) => (
                                <li key={key} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 rounded-lg border border-border bg-muted px-3.5 py-2.5">
                                    <b className="text-[14.5px] font-semibold">{name}</b>
                                    <span className="text-[13px] text-muted-foreground">{t(`plan.${key}`)}</span>
                                </li>
                            ))}
                        </ul>
                        <Link href="/docs/getting-started/runtimes" className="group mt-4 inline-flex items-center gap-1.5 text-sm text-foreground transition-colors hover:text-primary">
                            {t("plan.link")}
                            <ArrowRight className={`h-[15px] w-[15px] ${arrowShift}`} />
                        </Link>
                    </RevealItem>

                    <RevealItem className={`${card} grid grid-cols-1 gap-6 p-6 transition-colors duration-150 hover:border-subtle-foreground/60 sm:grid-cols-[1fr_200px]`}>
                        <div>
                            <h3 className="mb-2 text-[17px] font-semibold tracking-[-0.01em]">{t("local.title")}</h3>
                            <p className="text-[14.5px] leading-relaxed text-muted-foreground">
                                {t.rich("local.body", {
                                    privacy: (chunks) => (
                                        <Link href="/app/privacy" className="text-foreground underline decoration-border underline-offset-4 transition-colors hover:text-primary hover:decoration-primary">
                                            {chunks}
                                        </Link>
                                    ),
                                })}
                            </p>
                        </div>
                        <div className="self-start rounded-xl border border-border bg-muted p-3">
                            <div className="mb-2 flex items-center justify-between px-1 text-[12.5px] font-medium text-muted-foreground">
                                <span className="inline-flex items-center gap-1.5">
                                    <HardDrive className="h-3.5 w-3.5" />
                                    {t("local.label")}
                                </span>
                                <Lock className="h-3.5 w-3.5" />
                            </div>
                            <ul className="flex flex-col gap-1">
                                {items.map((item) => (
                                    <li key={item} className="flex items-center gap-2 rounded-md bg-card px-2.5 py-1.5 text-[13.5px]">
                                        <Check className="h-3.5 w-3.5 text-ok" />
                                        {item}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    </RevealItem>
                </RevealGroup>
            </div>
        </section>
    );
}
