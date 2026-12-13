"use client"

import { supabase } from "@/lib/supabase"

/**
 * Small wrapper for calling CashRise API routes from the browser.
 *
 * Money and privilege changes are only allowed through API routes now, so every
 * call needs the Supabase access token. Routes answer with `{ success, error }`
 * and the helpers below turn that into a predictable result object instead of
 * throwing on network hiccups.
 */

export type ApiResult<T> = {
  ok: boolean
  status: number
  data: T | null
  error: string | null
}

export async function apiFetch<T = unknown>(
  path: string,
  init: RequestInit & { json?: unknown } = {}
): Promise<ApiResult<T>> {
  const { json, headers, ...rest } = init

  try {
    const { data: sessionData } = await supabase.auth.getSession()
    const token = sessionData?.session?.access_token

    const response = await fetch(path, {
      ...rest,
      headers: {
        ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(headers || {})
      },
      body: json !== undefined ? JSON.stringify(json) : rest.body
    })

    const payload = await response.json().catch(() => null)

    return {
      ok: response.ok && (payload as { success?: boolean } | null)?.success !== false,
      status: response.status,
      data: payload as T | null,
      error:
        (payload as { error?: string } | null)?.error ||
        (response.ok ? null : `Request failed (${response.status})`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Network request failed"
    console.error(`API call failed: ${path}`, error)
    return { ok: false, status: 0, data: null, error: message }
  }
}
