import { measurementId } from '../../src/data/analytics.ts';

export const tagUrl = `https://www.googletagmanager.com/gtag/js?id=${measurementId}`;
export const collectors = Object.freeze(['https://www.google-analytics.com', 'https://region1.google-analytics.com']);

export const mockTag = '(' + function () {
  const commands = window.dataLayer.map(args => Array.from(args));
  const [, initial] = commands.find(command => command[0] === 'set');
  const [, id, configured] = commands.find(command => command[0] === 'config');
  for (const [settings, suffix] of [[initial, '_ga'], [configured, '_ga_' + id.slice(2)]]) {
    const name = settings.cookie_prefix + suffix;
    if (settings.cookie_update === false && document.cookie.split('; ').some(cookie => cookie.startsWith(name + '='))) continue;
    const domain = settings.cookie_domain === 'none' ? '' : '; Domain=ironafs.org';
    document.cookie = name + '=mock; Path=' + settings.cookie_path + '; Max-Age=' + settings.cookie_expires + domain;
  }
}.toString() + ')();';
