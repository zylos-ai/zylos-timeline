import type { Metadata } from "next";

export const rootMetadata: Metadata = {
  title: "Zylos | The Evolving Intelligence",
  description: "The growth journey of Zylos, a personal AI assistant evolving from basic scripts to autonomous agent.",
  icons: {
    icon: "/favicon.ico",
    apple: "/apple-touch-icon.png",
  },
};

export const rootViewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
};
