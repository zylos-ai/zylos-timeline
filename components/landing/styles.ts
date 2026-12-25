// Shared class names for the landing page (one button family, one card, one section rhythm).
export const btnBase =
    "group inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-lg border px-4 text-[15px] font-medium transition-[color,background-color,border-color,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring [&_svg]:h-[18px] [&_svg]:w-[18px] [&_svg]:shrink-0";
export const btnPrimary = `${btnBase} border-primary bg-primary text-primary-foreground hover:border-primary-hover hover:bg-primary-hover`;
export const btnSecondary = `${btnBase} border-border bg-card text-foreground hover:border-subtle-foreground`;
export const arrowShift = "transition-transform duration-150 group-hover:translate-x-0.5";

export const wrap = "mx-auto max-w-[1120px] px-6";
export const section = "border-t border-border py-[72px] md:py-24";
export const kicker = "font-mono text-[13px] font-medium tracking-[0.04em] text-primary";
export const h2 = "mt-2.5 mb-3.5 text-[28px] font-bold leading-[1.15] tracking-[-0.025em] md:text-[40px]";
export const sub = "max-w-[640px] text-[17px] text-muted-foreground";
export const card = "rounded-xl border border-border bg-card";
