import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const page = {
  setExtraHTTPHeaders: vi.fn(),
  goto: vi.fn(),
  url: vi.fn(() => "https://render.example/applications/job-1/cv/print"),
  close: vi.fn(),
  emulateMediaType: vi.fn(),
  waitForSelector: vi.fn(),
  pdf: vi.fn(async () => Buffer.from("%PDF")),
}

vi.mock("@/lib/supabase/config", () => ({ isSupabaseConfigured: () => true }))
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) } }),
}))
vi.mock("@/lib/applications/route", () => ({
  resolveApplicationRoute: async () => ({ id: "a1", slug: "job-1" }),
}))
vi.mock("./pdf-browser", () => ({
  launchPdfBrowser: async () => ({ newPage: async () => page, close: vi.fn() }),
}))

import { createPdfRoute } from "./create-pdf-route"

const GET = createPdfRoute({
  templateValidator: () => true,
  printPath: "cv/print",
  dataAttribute: "data-cv-paper",
  filenamePrefix: "cv",
  defaultTemplate: "modern",
  errorLabel: "CV",
})

const call = () =>
  GET(new NextRequest("https://jobclock.dev/api/applications/job-1/cv/pdf"), {
    params: Promise.resolve({ id: "job-1" }),
  })

function respond(status: number, headers: Record<string, string> = {}) {
  page.goto.mockResolvedValue({ status: () => status, headers: () => headers })
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

describe("createPdfRoute", () => {
  it("renders through PDF_RENDER_ORIGIN when set", async () => {
    vi.stubEnv("PDF_RENDER_ORIGIN", "https://render.example")
    respond(200)
    const res = await call()
    expect(res.status).toBe(200)
    expect(page.goto.mock.calls[0][0]).toBe("https://render.example/applications/job-1/cv/print")
  })

  it("falls back to the request origin without PDF_RENDER_ORIGIN", async () => {
    respond(200)
    await call()
    expect(page.goto.mock.calls[0][0]).toBe("https://jobclock.dev/applications/job-1/cv/print")
  })

  it("fails fast on a Cloudflare challenge instead of waiting for the selector", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    respond(403, { "cf-mitigated": "challenge" })
    const res = await call()
    expect(res.status).toBe(502)
    expect(page.waitForSelector).not.toHaveBeenCalled()
  })
})
