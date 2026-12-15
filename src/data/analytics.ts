export const measurementId = 'G-RZM2LM714L';
export const choiceKey = 'ironafs-analytics-choice-v1';
export const noticeKey = 'ironafs-analytics-notice-v1';
export const grantDays = 180;
export const cookieDays = 30;
export const cookiePrefix = 'ironafs';
export const legacyCookieNames = ['_ga', `_ga_${measurementId.slice(2)}`];
export const analyticsCookieNames = legacyCookieNames.map(name => `${cookiePrefix}${name}`);
export const productionHost = 'www.ironafs.org';
export const nonProductionPrefix = 'ironafs_nonprod';

export function cookiePlan(hostname: string) {
  const production = hostname === productionHost;
  const names = production ? analyticsCookieNames : legacyCookieNames.map(name => `${nonProductionPrefix}${name}`);
  const disabledNames = production ? names : [...names, ...analyticsCookieNames];
  return {
    settings: {
      cookie_expires: cookieDays * 86400,
      cookie_update: false,
      cookie_path: '/',
      cookie_prefix: production ? cookiePrefix : nonProductionPrefix,
      ...(!production && { cookie_domain: 'none' }),
    },
    names,
    legacyNames: legacyCookieNames,
    // Other hosts clear matching host-only cookies, including old production-prefixed ones.
    // Leave all Domain cookies on those hosts to protect cookies shared across the site.
    domains: production ? [null, productionHost, 'ironafs.org'] : [null],
    clearsWhenDisabled: (name: string) => name === '_ga' || name.startsWith('_ga_') || disabledNames.includes(name),
  };
}
