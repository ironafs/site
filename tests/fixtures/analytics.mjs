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

export const probePath = '/analytics-probe/';

export function delayedTag({ deliveryValue } = {}) {
  return '(' + function (path, collector, deliveryValue) {
    const tagOrigin = new URL(document.currentScript.src).origin;
    let held;
    const url = (kind, value) => {
      console.debug('analytics-probe', kind, value);
      return (kind === 'script' ? tagOrigin : collector) + path + kind + '?value=' + encodeURIComponent(value);
    };
    const send = value => {
      fetch(url('fetch', value), { keepalive: true }).catch(() => {});
      new Image().src = url('image', value);
      const script = document.createElement('script');
      script.src = url('script', value);
      document.head.append(script);
    };
    window.__delayedTag = {
      send,
      hold(value) {
        held = value;
        setTimeout(() => send(value), 100);
      },
    };
    window.addEventListener('pagehide', () => {
      if (held) navigator.sendBeacon(url('beacon', held));
    });
    if (deliveryValue) send(deliveryValue);
  }.toString() + ')(' + JSON.stringify(probePath) + ', ' + JSON.stringify(collectors[0]) + ', '
    + JSON.stringify(deliveryValue ?? null) + ');\n'
    + 'if (!window[' + JSON.stringify('ga-disable-' + measurementId) + ']) {\n' + mockTag + '\n}';
}
