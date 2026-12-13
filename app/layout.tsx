import type React from "react"
import type { Metadata } from "next"
import type { Viewport } from "next"
import "./globals.css"
import { AuthProvider } from "@/hooks/use-auth"
import { LanguageProvider } from "@/components/language-provider"
import { ServiceWorkerRegister } from "@/components/service-worker-register"
import { CurrencyProvider } from "@/contexts/CurrencyContext"

export const metadata: Metadata = {
  title: "CashRise - World's First AI Investment Platform",
  description: "Invest in AI-powered earning machines, watch ads, and grow your earnings with CashRise.",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      { url: "/cashrise-logo.svg", type: "image/svg+xml" }
    ],
    shortcut: "/icons/icon-192.png",
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }]
  },
  appleWebApp: {
    capable: true,
    title: "CashRise",
    statusBarStyle: "black-translucent"
  }
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#0f0f1a"
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="font-sans antialiased cr-theme" suppressHydrationWarning>
        <LanguageProvider>
          <AuthProvider>
            <CurrencyProvider>
              <ServiceWorkerRegister />
              {children}
            </CurrencyProvider>
          </AuthProvider>
        </LanguageProvider>
      </body>
    </html>
  )
}
