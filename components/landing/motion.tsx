"use client";

import type { ReactNode } from "react";
import { motion, useReducedMotion } from "framer-motion";

export const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];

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
    const reduced = useReducedMotion();

    return (
        <motion.div
            className={className}
            initial={reduced ? false : { opacity: 0, y }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.15 }}
            transition={{ duration: reduced ? 0 : 0.36, delay: reduced ? 0 : delay, ease: EASE_OUT }}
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
    const reduced = useReducedMotion();

    return (
        <motion.div
            className={className}
            initial={reduced ? false : "hidden"}
            whileInView="visible"
            viewport={{ once: true, amount: 0.1 }}
            variants={{
                hidden: {},
                visible: {
                    transition: {
                        staggerChildren: reduced ? 0 : stagger,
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
    const reduced = useReducedMotion();

    return (
        <motion.div
            className={className}
            variants={{
                hidden: reduced ? { opacity: 1, y: 0 } : { opacity: 0, y: 8 },
                visible: {
                    opacity: 1,
                    y: 0,
                    transition: { duration: reduced ? 0 : 0.32, ease: EASE_OUT },
                },
            }}
        >
            {children}
        </motion.div>
    );
}
