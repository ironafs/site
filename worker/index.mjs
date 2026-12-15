import { policyHeaders } from '../src/hosting/headers.mjs';
import { policyAllow, policyBodies, policyMediaType, policyPath } from '../src/hosting/policy.mjs';

export default {
  fetch(request, env) {
    if (new URL(request.url).pathname !== policyPath) return env.ASSETS.fetch(request);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { ...policyHeaders, Allow: policyAllow } });
    }
    const body = request.cf?.country === 'US' ? policyBodies.US : policyBodies['non-US'];
    return new Response(request.method === 'HEAD' ? null : body, {
      headers: { ...policyHeaders, 'Content-Type': policyMediaType },
    });
  },
};
