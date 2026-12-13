/** @type {import('next').NextConfig} */

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
let supabaseHost = null

try {
  supabaseHost = supabaseUrl ? new URL(supabaseUrl).hostname : null
} catch {
  supabaseHost = null
}

// Only Supabase Storage public objects are optimized remotely. Everything else
// (machine art, icons) ships from /public.
const remotePatterns = [
  {
    protocol: "https",
    hostname: "**.supabase.co",
    pathname: "/storage/v1/object/public/**"
  }
]

if (supabaseHost && !supabaseHost.endsWith(".supabase.co")) {
  remotePatterns.unshift({
    protocol: "https",
    hostname: supabaseHost,
    pathname: "/storage/v1/object/public/**"
  })
}

const nextConfig = {
  eslint: {
    ignoreDuringBuilds: false,
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  poweredByHeader: false,
  images: {
    formats: ["image/avif", "image/webp"],
    deviceSizes: [360, 420, 640, 768, 1024, 1280, 1600],
    imageSizes: [64, 96, 128, 192, 256, 384],
    minimumCacheTTL: 60 * 60 * 24 * 30,
    remotePatterns,
  },
}

export default nextConfig
