import { Inter, JetBrains_Mono } from "next/font/google";
import { GoogleAnalytics } from "@/components/google-analytics";

// Same type as the Zylos Dashboard and App: Inter for text, JetBrains Mono for code.
const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
});

// Each locale tree has its own root layout so <html lang> matches the page.
export function RootDocument({
  lang,
  children,
}: {
  lang: string;
  children: React.ReactNode;
}) {
  return (
    <html lang={lang} className={`${inter.variable} ${jetbrainsMono.variable}`} suppressHydrationWarning>
      <body
        className="font-sans antialiased"
        suppressHydrationWarning
      >
        <GoogleAnalytics />
        {children}
      </body>
    </html>
  );
}
