/**
 * Receives Content-Security-Policy violation reports (`report-uri`). They are
 * written to the server log, truncated, and never stored or echoed back.
 */
const MAX_BYTES = 8 * 1024;

export async function POST(request: Request): Promise<Response> {
  // Refuse an oversized or unsized body before reading it.
  const length = Number(request.headers.get('content-length'));
  if (!Number.isFinite(length) || length <= 0 || length > MAX_BYTES) {
    return new Response(null, { status: 413 });
  }
  const text = (await request.text()).slice(0, MAX_BYTES);
  try {
    const report = JSON.parse(text)['csp-report'] ?? JSON.parse(text);
    console.warn('CSP violation', {
      directive: report['violated-directive'] ?? report.effectiveDirective,
      blocked: report['blocked-uri'] ?? report.blockedURL,
      document: report['document-uri'] ?? report.documentURL,
    });
  } catch {
    // Not a report we understand; nothing to log.
  }
  return new Response(null, { status: 204 });
}
