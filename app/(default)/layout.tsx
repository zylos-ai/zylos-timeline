import "../globals.css";
import { LocaleShell } from "@/components/layout/locale-shell";
import { RootDocument } from "@/components/layout/root-document";
import { rootMetadata, rootViewport } from "../root-metadata";

export const metadata = rootMetadata;
export const viewport = rootViewport;

export default function DefaultLocaleLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <RootDocument lang="en">
      <LocaleShell locale="en">{children}</LocaleShell>
    </RootDocument>
  );
}
