import { useMessages, useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { card, h2, kicker, section, sub, wrap } from "./styles";
import { RevealGroup, RevealItem } from "./motion";

// Each feature is shown as a short scene: a few timestamped lines, then the title and description.
// Row kinds: you / agent = chat bubbles, note = system line (tone sets its dot), cmd = a terminal line,
// head = a conversation label (used by the parallel scene).
type Row =
    | { kind: "you" | "agent"; text: string; time?: string }
    | { kind: "note"; text: string; tone?: "ok" | "err" | "muted" }
    | { kind: "cmd"; text: string }
    | { kind: "head"; text: string };

type SceneKey = "memory" | "schedule" | "parallel" | "handoff" | "switch" | "heal" | "browserUse" | "computerUse";

const scenes: { key: SceneKey; rows: (k: (id: string) => string) => Row[] }[] = [
    {
        key: "memory",
        rows: (k) => [
            { kind: "you", time: k("t1"), text: k("u1") },
            { kind: "agent", text: k("a1") },
            { kind: "note", text: k("note") },
            { kind: "agent", time: k("t2"), text: k("a2") },
        ],
    },
    {
        key: "schedule",
        rows: (k) => [
            { kind: "you", time: k("t1"), text: k("u1") },
            { kind: "agent", text: k("a1") },
            { kind: "note", text: k("note") },
            { kind: "agent", time: k("t2"), text: k("a2") },
        ],
    },
    {
        key: "parallel",
        rows: (k) => [
            { kind: "head", text: k("c1") },
            { kind: "agent", time: k("t1"), text: k("a1") },
            { kind: "head", text: k("c2") },
            { kind: "agent", time: k("t2"), text: k("a2") },
            { kind: "note", text: k("note"), tone: "ok" },
        ],
    },
    {
        key: "handoff",
        rows: (k) => [
            { kind: "note", text: k("n1") },
            { kind: "note", text: k("n2"), tone: "ok" },
            { kind: "agent", time: k("t1"), text: k("a1") },
        ],
    },
    {
        key: "switch",
        rows: (k) => [
            { kind: "cmd", text: k("cmd") },
            { kind: "note", text: k("note"), tone: "ok" },
            { kind: "you", time: k("t1"), text: k("u1") },
            { kind: "agent", text: k("a1") },
        ],
    },
    {
        key: "heal",
        rows: (k) => [
            { kind: "note", text: k("n1"), tone: "err" },
            { kind: "note", text: k("n2"), tone: "ok" },
            { kind: "agent", time: k("t1"), text: k("a1") },
        ],
    },
    {
        key: "browserUse",
        rows: (k) => [
            { kind: "you", time: k("t1"), text: k("u1") },
            { kind: "agent", text: k("a1") },
        ],
    },
    {
        key: "computerUse",
        rows: (k) => [
            { kind: "you", time: k("t1"), text: k("u1") },
            { kind: "agent", text: k("a1") },
        ],
    },
];

const dot = { ok: "bg-ok", err: "bg-destructive", muted: "bg-subtle-foreground" } as const;

function SceneRow({ row, you }: { row: Row; you: string }) {
    if (row.kind === "head") {
        return <div className="pt-1 font-mono text-[11.5px] text-subtle-foreground">{row.text}</div>;
    }
    if (row.kind === "note") {
        return (
            <div className="flex items-center gap-2 py-0.5 text-[12px] text-subtle-foreground">
                <i className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot[row.tone ?? "muted"])} />
                {row.text}
            </div>
        );
    }
    if (row.kind === "cmd") {
        return (
            <div className="rounded-md bg-term px-2.5 py-1.5 font-mono text-[12px] text-term-foreground">
                <span className="mr-1.5 text-[#7d879a] select-none">$</span>
                {row.text}
            </div>
        );
    }
    const mine = row.kind === "you";
    return (
        <div className={cn("flex flex-col", mine ? "items-end" : "items-start")}>
            {row.time && (
                <span className="mb-0.5 font-mono text-[11px] text-subtle-foreground">
                    {mine ? `${you} · ${row.time}` : `Zylos · ${row.time}`}
                </span>
            )}
            <span
                className={cn(
                    "max-w-[92%] rounded-xl px-3 py-1.5 text-[13px] leading-snug",
                    mine ? "rounded-br-sm bg-primary text-primary-foreground" : "rounded-bl-sm border border-border bg-card text-foreground",
                )}
            >
                {row.text}
            </span>
        </div>
    );
}

export function LandingFeatures() {
    const t = useTranslations("Features");
    // Scene lines are plain strings read straight from the messages (their keys differ per scene).
    const lines = useMessages().Features as unknown as Record<SceneKey, Record<string, string>>;

    return (
        <section id="features" className={section}>
            <div className={wrap}>
                <div className={kicker}>{t("kicker")}</div>
                <h2 className={h2}>{t("heading")}</h2>
                <p className={sub}>{t("subheading")}</p>

                <RevealGroup className="mt-10 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" stagger={0.04}>
                    {scenes.map(({ key, rows }) => (
                        <RevealItem key={key} className={cn(card, "flex flex-col overflow-hidden transition-colors duration-150 hover:border-subtle-foreground/60")}>
                            <div className="flex flex-1 flex-col gap-1.5 border-b border-border bg-muted px-4 py-4" aria-hidden="true">
                                {rows((id) => lines[key][id]).map((row, i) => (
                                    <SceneRow key={i} row={row} you={t("you")} />
                                ))}
                            </div>
                            <div className="p-5">
                                <h3 className="mb-1.5 text-[17px] font-semibold tracking-[-0.01em]">{t(`${key}.title`)}</h3>
                                <p className="text-[14.5px] leading-relaxed text-muted-foreground">{t(`${key}.description`)}</p>
                                {(key === "browserUse" || key === "computerUse") && (
                                    <p className="mt-2 text-[14.5px] leading-relaxed text-muted-foreground">
                                        {t.rich(`${key}.availability`, {
                                            store: (text) => (
                                                <a className="underline underline-offset-2" href="https://chromewebstore.google.com/detail/zylos-browser/mehokihmomodpmdghdeajmgpphncanae">{text}</a>
                                            ),
                                            extension: (text) => (
                                                <a className="underline underline-offset-2" href="https://github.com/zylos-ai/zylos-browser-extension/releases/latest">{text}</a>
                                            ),
                                            remote: (text) => (
                                                <a className="underline underline-offset-2" href="https://github.com/zylos-ai/zylos-browser-remote">{text}</a>
                                            ),
                                            mac: (text) => (
                                                <a className="underline underline-offset-2" href="https://github.com/zylos-ai/openmax-computer-use-releases/releases/latest">{text}</a>
                                            ),
                                        })}
                                    </p>
                                )}
                            </div>
                        </RevealItem>
                    ))}
                </RevealGroup>
            </div>
        </section>
    );
}
