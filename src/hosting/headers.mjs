import { policyPath } from './policy.mjs';

export const securityHeaders = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://www.googletagmanager.com; style-src 'self'; img-src 'self' data: https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; font-src 'self'; connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

export const cache = {
  revalidate: 'no-cache',
  immutable: 'public, max-age=31536000, immutable',
  missing: 'no-store',
  week: 'public, max-age=604800',
  policy: 'private, no-store',
};

export const weekExtensions = ['ico', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'woff', 'woff2', 'webp', 'avif', 'webmanifest', 'txt', 'xml'];
export const manifestType = 'application/manifest+json';
export const policyHeaders = { ...securityHeaders, 'Cache-Control': cache.policy };

const staging = 'staging.ironafs.org';
const www = 'www.ironafs.org';

export const stagingGateHeader = 'X-IronAFS-Staging';
export const stagingGateKeyPattern = /^[0-9a-f]{64}$/;

// Each condition combines its path and statuses with AND. An except condition excludes only their intersection.
const missing = {
  id: 'Z1', phase: 'response', when: { statuses: [404] },
  action: { set: { ...securityHeaders, 'Cache-Control': cache.missing } },
};
const redirect = {
  id: 'Z2', phase: 'response', when: { statuses: [307, 308] },
  action: { set: { ...securityHeaders, 'Cache-Control': cache.revalidate } },
};
const bypassPolicy = {
  id: 'Z4', phase: 'request', when: { path: policyPath },
  action: { cache: 'bypass' },
};

export const zoneRules = [
  { ...missing, hosts: [staging] },
  { ...redirect, hosts: [staging] },
  {
    id: 'Z3', hosts: [staging], phase: 'response', when: { except: { path: policyPath, statuses: [429] } },
    action: { set: { 'X-Robots-Tag': 'noindex' } },
  },
  { ...bypassPolicy, hosts: [staging] },
  {
    id: 'Z5', hosts: [staging], phase: 'firewall', when: { missingHeaderMatch: stagingGateHeader },
    action: { block: true },
  },
  { ...missing, hosts: [www] },
  { ...redirect, hosts: [www] },
  { ...bypassPolicy, hosts: [www] },
];
