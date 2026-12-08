import { NextResponse, type NextRequest } from "next/server"
import { isSupabaseConfigured } from "@/lib/supabase/config"
import { createClient } from "@/lib/supabase/server"
import { buildAttachmentContentDisposition } from "@/lib/document-filename"
import { resolveApplicationRoute } from "@/lib/applications/route"
import { launchPdfBrowser, type PdfBrowser } from "./pdf-browser"

type RouteParams = { params: Promise<{ id: string }> }

interface PdfRouteConfig {
  templateValidator: (name: string | null) => boolean
  printPath: string
  dataAttribute: string
  filenamePrefix: string
  defaultTemplate: string
  errorLabel: string
}

export function createPdfRoute({
  templateValidator,
  printPath,
  dataAttribute,
  filenamePrefix,
  defaultTemplate,
  errorLabel,
}: PdfRouteConfig) {
  return async function GET(request: NextRequest, { params }: RouteParams) {
    if (!isSupabaseConfigured()) {
      return NextResponse.json({ error: "Supabase not configured" }, { status: 500 })
    }

    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { id } = await params
    const route = await resolveApplicationRoute(user.id, id)
    if (!route) {
      return NextResponse.json(
        { error: `No ${errorLabel} found for this application` },
        { status: 404 },
      )
    }

    const template = request.nextUrl.searchParams.get("template")
    const requestedFilename = request.nextUrl.searchParams.get("filename")
    // The headless browser must not go through the public domain: Cloudflare's Bot Fight Mode
    // challenges datacenter Chrome, so the page never contains the CV. PDF_RENDER_ORIGIN points at
    // a direct, public alias of this same deployment (the cookie is only ever sent to our own app).
    const renderOrigin = process.env.PDF_RENDER_ORIGIN?.trim() || request.nextUrl.origin
    const printUrl = new URL(`/applications/${route.slug}/${printPath}`, renderOrigin)

    if (template && templateValidator(template)) {
      printUrl.searchParams.set("template", template)
    }

    let browser: PdfBrowser | null = null

    try {
      browser = await launchPdfBrowser()

      const page = await browser.newPage()

      await page.setExtraHTTPHeaders({
        cookie: request.headers.get("cookie") ?? "",
      })

      const response = await page.goto(printUrl.toString(), { waitUntil: "load" })

      if (response && new URL(page.url()).pathname.startsWith("/auth")) {
        await page.close()
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
      }

      if (response && response.status() === 404) {
        await page.close()
        return NextResponse.json(
          { error: `No ${errorLabel} found for this application` },
          { status: 404 },
        )
      }

      // Fail fast with the real reason instead of waiting 15s for a selector that cannot appear.
      if (response && (response.headers()["cf-mitigated"] || response.status() >= 400)) {
        console.error(`PDF print page not usable for ${errorLabel}`, {
          status: response.status(),
          host: new URL(page.url()).host,
          cfMitigated: response.headers()["cf-mitigated"] ?? null,
        })
        await page.close()
        return NextResponse.json({ error: "Failed to generate PDF" }, { status: 502 })
      }

      await page.emulateMediaType("print")
      await page.waitForSelector(`[${dataAttribute}="true"]`, { timeout: 15_000 })

      const pdfBuffer = await page.pdf({
        format: "A4",
        printBackground: true,
        displayHeaderFooter: false,
        preferCSSPageSize: true,
        margin: { top: "0", right: "0", bottom: "0", left: "0" },
      })

      await page.close()

      return new NextResponse(new Uint8Array(pdfBuffer), {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": buildAttachmentContentDisposition(
            requestedFilename ?? `${filenamePrefix}-${template ?? defaultTemplate}`,
          ),
          "Cache-Control": "no-store",
        },
      })
    } catch (error) {
      console.error(`Failed to generate ${errorLabel} PDF`, error)
      return NextResponse.json({ error: "Failed to generate PDF" }, { status: 500 })
    } finally {
      if (browser) {
        await browser.close()
      }
    }
  }
}
