import { useLocale, useTranslations } from "next-intl";
import { openmaxZylosUrl } from "./openmax";
import { h2, kicker, section, sub, wrap } from "./styles";
import { TerminalDemo, type TerminalLine } from "./terminal-demo";

const steps = ["install", "signIn", "hello"] as const;

// Terminal lines: [kind, message key]. Kinds set the colour, like zylos init's own output.
const lineSpecs = [
    ["cmd", "line0"], ["info", "line1"], ["ok", "line2"], ["ok", "line3"], ["info", "line4"],
    ["ok", "line5"], ["ok", "line6"], ["ok", "line7"], ["done", "line8"],
] as const;

export function LandingGetStarted() {
    const t = useTranslations("Start");
    const locale = useLocale() === "zh" ? "zh" : "en";

    const lines: TerminalLine[] = lineSpecs.map(([kind, key]) => ({
        key,
        kind,
        text: t(key),
    }));

    return (
        <section className={section}>
            <div className={`${wrap} grid items-center gap-8 md:grid-cols-[1fr_1.15fr] md:gap-12`}>
                <div>
                    <div className={kicker}>{t("kicker")}</div>
                    <h2 className={h2}>{t("heading")}</h2>
                    <p className={sub}>{t("subheading")}</p>
                    <ol className="mt-[30px] flex flex-col gap-[22px]">
                        {steps.map((step, i) => (
                            <li key={step} className="grid grid-cols-[32px_1fr] gap-3.5">
                                <span className="grid h-8 w-8 place-items-center rounded-full border border-border bg-card font-mono text-[13px] font-semibold text-muted-foreground">
                                    {i + 1}
                                </span>
                                <div>
                                    <b className="mb-0.5 block font-semibold">{t(`${step}.title`)}</b>
                                    <span className="text-[14.5px] text-muted-foreground">{t(`${step}.description`)}</span>
                                </div>
                            </li>
                        ))}
                    </ol>
                    <p className="mt-7 text-[13.5px] text-subtle-foreground">
                        {t.rich("hosted", {
                            openmax: (chunks) => (
                                <a
                                    href={openmaxZylosUrl[locale]}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-muted-foreground underline decoration-border underline-offset-4 transition-colors hover:text-primary hover:decoration-primary"
                                >
                                    {chunks}
                                </a>
                            ),
                        })}
                    </p>
                </div>

                <TerminalDemo
                    lines={lines}
                    windowLabel={t("windowLabel")}
                    replayLabel={t("replay")}
                />
            </div>
        </section>
    );
}
