/** The cause a driver's error carries under drizzle's «Failed query» (whose text holds the query's parameters). */
export function errorCode(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : cause instanceof Error ? cause.name : "error";
}
