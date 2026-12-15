export const policyPath = '/privacy/analytics-policy';
export const policyMediaType = 'application/json';
export const policyAllow = 'GET, HEAD';
export const policyBodies = { US: '{"mode":"opt-out"}', 'non-US': '{"mode":"opt-in"}' };

export async function acceptedPolicy(response) {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (response.status !== 200 || mediaType !== policyMediaType) return null;
  // Preserve a byte-order mark, which would make the body differ from the contract.
  const body = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer());
  if (body === policyBodies.US) return 'opt-out';
  if (body === policyBodies['non-US']) return 'opt-in';
  return null;
}
