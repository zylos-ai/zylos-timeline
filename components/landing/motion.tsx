"use client";

import type { ReactNode } from "react";
import { useRef, useSyncExternalStore } from "react";
import { motion, useInView, useReducedMotion } from "framer-motion";

export const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];

const emptySubscribe = () => () => {};

/**
 * Returns false on SSR and initial hydration render, then true on the client.
 * Keeps static HTML fully visible (opacity: 1) when JS is disabled or fails to load,
 * while avoiding React hydration mismatches.
 */
export function useHydrated(): boolean {
    return useSyncExternalStore(emptySubscribe, () => true, () => false);
}

export function Reveal({
    children,
    className,
    delay = 0,
    y = 10,
}: {
    children: ReactNode;
    className?: string;
    delay?: number;
    y?: number;
}) {
    const ref = useRef<HTMLDivElement>(null);
    const hydrated = useHydrated();
    const reduced = useReducedMotion();
    const inView = useInView(ref, { once: true, amount: 0.15 });
    const shouldHide = hydrated && !reduced && !inView;

    return (
        <motion.div
            ref={ref}
            className={className}
            initial={false}
            animate={shouldHide ? { opacity: 0, y } : { opacity: 1, y: 0 }}
            transition={{
                duration: !hydrated || reduced || shouldHide ? 0 : 0.36,
                delay: !hydrated || reduced || shouldHide ? 0 : delay,
                ease: EASE_OUT,
            }}
        >
            {children}
        </motion.div>
    );
}

export function RevealGroup({
    children,
    className,
    stagger = 0.05,
}: {
    children: ReactNode;
    className?: string;
    stagger?: number;
}) {
    const ref = useRef<HTMLDivElement>(null);
    const hydrated = useHydrated();
    const reduced = useReducedMotion();
    const inView = useInView(ref, { once: true, amount: 0.1 });
    const shouldHide = hydrated && !reduced && !inView;

    return (
        <motion.div
            ref={ref}
            className={className}
            initial={false}
            animate={shouldHide ? "hidden" : "visible"}
            variants={{
                hidden: {},
                visible: {
                    transition: {
                        staggerChildren: !hydrated || reduced ? 0 : stagger,
                    },
                },
            }}
        >
            {children}
        </motion.div>
    );
}

export function RevealItem({
    children,
    className,
}: {
    children: ReactNode;
    className?: string;
}) {
    const hydrated = useHydrated();
    const reduced = useReducedMotion();

    return (
        <motion.div
            className={className}
            variants={{
                hidden: !hydrated || reduced ? { opacity: 1, y: 0 } : { opacity: 0, y: 8 },
                visible: {
                    opacity: 1,
                    y: 0,
                    transition: { duration: !hydrated || reduced ? 0 : 0.32, ease: EASE_OUT },
                },
            }}
        >
            {children}
        </motion.div>
    );
}
