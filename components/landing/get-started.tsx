import { useLocale, useTranslations } from "next-intl";
import { openmaxZylosUrl } from "./openmax";
import { h2, kicker, section, sub, wrap } from "./styles";

const steps = ["install", "signIn", "hello"] as const;

// Terminal lines: [kind, message key]. Kinds set the colour, like zylos init's own output.
const lines = [
    ["cmd", "line0"], ["info", "line1"], ["ok", "line2"], ["ok", "line3"], ["info", "line4"],
    ["ok", "line5"], ["ok", "line6"], ["ok", "line7"], ["done", "line8"],
] as const;

const lineClass = { cmd: "text-white", info: "text-[#7fa8ff]", ok: "text-[#5fd08f]", done: "text-white" } as const;
const marker = { cmd: "", info: "ℹ ", ok: "✔ ", done: "" } as const;

export function LandingGetStarted() {
    const t = useTranslations("Start");
    const locale = useLocale() === "zh" ? "zh" : "en";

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

                <div className="min-w-0 overflow-hidden rounded-xl border border-border bg-term shadow-card">
                    <div className="flex h-[38px] items-center gap-[7px] border-b border-white/5 px-3.5" aria-hidden="true">
                        <i className="h-2.5 w-2.5 rounded-full bg-white/15" />
                        <i className="h-2.5 w-2.5 rounded-full bg-white/15" />
                        <i className="h-2.5 w-2.5 rounded-full bg-white/15" />
                        <em className="ml-auto font-mono text-xs not-italic text-[#7d879a]">{t("windowLabel")}</em>
                    </div>
                    <pre className="overflow-x-auto px-[22px] py-5 font-mono text-[13.5px] leading-[1.9] text-term-foreground">
                        {lines.map(([kind, key]) => (
                            <div key={key} className={kind === "cmd" || kind === "done" ? lineClass[kind] : undefined}>
                                {kind === "cmd" ? "> " : null}
                                {marker[kind] && <span className={lineClass[kind]}>{marker[kind]}</span>}
                                {t(key)}
                            </div>
                        ))}
                    </pre>
                </div>
            </div>
        </section>
    );
}
