"use client"

import { useEffect, useState } from "react"
import { DownloadCloud, RefreshCw, X } from "lucide-react"

export function ServiceWorkerRegister() {
  const [updateReady, setUpdateReady] = useState(false)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return

    let hadController = Boolean(navigator.serviceWorker.controller)
    let registration: ServiceWorkerRegistration | undefined
    let updateTimer: number | undefined

    const handleControllerChange = () => {
      if (hadController) setUpdateReady(true)
      hadController = true
    }

    const checkForUpdate = () => {
      if (document.visibilityState === "visible") void registration?.update().catch(() => {})
    }

    navigator.serviceWorker.addEventListener("controllerchange", handleControllerChange)
    navigator.serviceWorker
      .register("/sw.js", { updateViaCache: "none" })
      .then((nextRegistration) => {
        registration = nextRegistration
        void registration.update().catch(() => {})
        updateTimer = window.setInterval(checkForUpdate, 60 * 60 * 1000)
        document.addEventListener("visibilitychange", checkForUpdate)
      })
      .catch((error) => console.error("Service worker registration failed:", error))

    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", handleControllerChange)
      document.removeEventListener("visibilitychange", checkForUpdate)
      if (updateTimer) window.clearInterval(updateTimer)
    }
  }, [])

  if (!updateReady || dismissed) return null

  return (
    <div className="cr-update-banner" role="status" aria-live="polite">
      <div className="cr-update-icon"><DownloadCloud className="h-5 w-5" /></div>
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-white">CashRise has an update</p>
        <p className="text-xs text-slate-300">Refresh to get the latest app experience.</p>
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="cr-update-action"
        aria-label="Refresh CashRise to install the update"
      >
        <RefreshCw className="h-4 w-4" />
        <span>Update</span>
      </button>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        className="cr-update-dismiss"
        aria-label="Dismiss update notice"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}
