import { getPublicConfig, isPreviewDeployment } from '@/lib/config';

/**
 * Shown on preview deployments so nobody mistakes one for production. The
 * message says whether the preview has an API to talk to.
 */
export default function PreviewBanner() {
  if (!isPreviewDeployment()) return null;
  const { apiUrl } = getPublicConfig();

  return (
    <div
      role="status"
      data-testid="preview-banner"
      className="w-full bg-amber-100 px-4 py-2 text-center text-sm text-amber-900"
    >
      Preview deployment, not production.{' '}
      {apiUrl
        ? 'It may talk to a staging API.'
        : 'No API is configured, so invoices cannot be loaded or saved.'}
    </div>
  );
}
