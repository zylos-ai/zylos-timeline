"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { cn } from "@/lib/utils";
import { EASE_OUT } from "./motion";

export type FaqItem = {
    key: string;
    question: string;
    answer: ReactNode;
};

export function FaqAccordion({ items }: { items: FaqItem[] }) {
    const [openKeys, setOpenKeys] = useState<Set<string>>(() =>
        items.length > 0 ? new Set([items[0].key]) : new Set(),
    );
    const reduced = useReducedMotion();

    const toggle = (key: string) => {
        setOpenKeys((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    return (
        <div className="border-t border-border">
            {items.map(({ key, question, answer }) => {
                const isOpen = openKeys.has(key);
                const btnId = `faq-btn-${key}`;
                const panelId = `faq-panel-${key}`;
                return (
                    <div key={key} className="border-b border-border">
                        <button
                            id={btnId}
                            type="button"
                            aria-expanded={isOpen}
                            aria-controls={panelId}
                            onClick={() => toggle(key)}
                            className="group flex w-full cursor-pointer items-center justify-between gap-4 py-4 text-left text-[16px] font-medium text-foreground transition-colors duration-150 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background rounded-sm"
                        >
                            <span>{question}</span>
                            <ChevronDown
                                className={cn(
                                    "h-[18px] w-[18px] shrink-0 text-muted-foreground transition-transform duration-200 group-hover:text-primary",
                                    isOpen && "rotate-180",
                                )}
                                aria-hidden="true"
                            />
                        </button>
                        <AnimatePresence initial={false}>
                            {isOpen && (
                                <motion.div
                                    id={panelId}
                                    role="region"
                                    aria-labelledby={btnId}
                                    initial={reduced ? false : { height: 0, opacity: 0 }}
                                    animate={{ height: "auto", opacity: 1 }}
                                    exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
                                    transition={{ duration: reduced ? 0 : 0.22, ease: EASE_OUT }}
                                    className="overflow-hidden"
                                >
                                    <p className="pb-5 text-[14.5px] leading-relaxed text-muted-foreground">
                                        {answer}
                                    </p>
                                </motion.div>
                            )}
                        </AnimatePresence>
                    </div>
                );
            })}
        </div>
    );
}
