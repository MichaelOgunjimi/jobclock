type ApplicationsQueryError = {
  message: string
  code?: string
}

export function assertApplicationsQuerySucceeded(
  error: ApplicationsQueryError | null,
  resource: "applications" | "application statuses"
) {
  if (!error) return

  // A real Error as the cause, so error tracking records the Supabase code and message.
  throw new Error(`Unable to load ${resource}.`, {
    cause: new Error(`${error.code ?? "no-code"}: ${error.message}`, { cause: error }),
  })
}
