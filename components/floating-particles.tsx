"use client"

import { useEffect, useState } from "react"

type Particle = { id: number; delay: number; left: number }

const DESKTOP_PARTICLES = 18
const TABLET_PARTICLES = 12
const MOBILE_PARTICLES = 6

/**
 * Ambient background particles.
 *
 * 20 always-on, blurred DOM nodes were a measurable cost on low-end phones and
 * ignored the user's motion preference. The count now scales with viewport and
 * drops to zero when `prefers-reduced-motion: reduce` is set.
 */
export function FloatingParticles() {
  const [particles, setParticles] = useState<Particle[]>([])

  useEffect(() => {
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)")

    const build = () => {
      if (motionQuery.matches) {
        setParticles([])
        return
      }

      const width = window.innerWidth
      const count =
        width < 768 ? MOBILE_PARTICLES : width < 1280 ? TABLET_PARTICLES : DESKTOP_PARTICLES

      setParticles(
        Array.from({ length: count }, (_, index) => ({
          id: index,
          delay: Math.random() * 8,
          left: Math.random() * 100
        }))
      )
    }

    build()

    const handleChange = () => build()
    motionQuery.addEventListener("change", handleChange)
    window.addEventListener("resize", handleChange)

    return () => {
      motionQuery.removeEventListener("change", handleChange)
      window.removeEventListener("resize", handleChange)
    }
  }, [])

  if (particles.length === 0) return null

  return (
    <div className="fixed inset-0 pointer-events-none z-0" aria-hidden="true">
      {particles.map((particle) => (
        <div
          key={particle.id}
          className="absolute w-1.5 h-1.5 bg-emerald-300/60 rounded-full floating-particle blur-[0.2px]"
          style={{
            left: `${particle.left}%`,
            animationDelay: `${particle.delay}s`
          }}
        />
      ))}
    </div>
  )
}
