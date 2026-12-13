import type { MetadataRoute } from "next"

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "CashRise",
    short_name: "CashRise",
    description: "CashRise AI investment platform",
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    background_color: "#0f0f1a",
    theme_color: "#0f0f1a",
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png"
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png"
      },
      {
        src: "/icons/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable"
      }
    ]
  }
}
