import "./globals.css";
import type { Metadata } from "next";
import { RootDocument } from "@/components/layout/root-document";

// Needed because each locale tree has its own root layout (see app/(default)/layout.tsx).
export const metadata: Metadata = {
  title: "404: Page not found | Zylos",
};

export default function GlobalNotFound() {
  return (
    <RootDocument lang="en">
      <main className="min-h-screen bg-background text-foreground flex flex-col items-center justify-center gap-4 px-4 text-center">
        <h1 className="text-4xl font-bold">404</h1>
        <p className="text-muted-foreground">This page could not be found.</p>
        <a href="/" className="text-primary hover:underline">Back to Home</a>
      </main>
    </RootDocument>
  );
}
