import * as Sentry from "@sentry/nextjs"

// Errors only: no traces, replay or logs. CVs and profiles are personal data, so request
// bodies, headers, cookies and user details are not sent. Without SENTRY_DSN this does nothing.
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  enabled: Boolean(process.env.SENTRY_DSN),
  environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  release: process.env.VERCEL_GIT_COMMIT_SHA,
  tracesSampleRate: 0,
  dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [] },
})
