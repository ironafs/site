import { consent } from '../content/privacy.ts';
import { analyticsCookieNames, choiceKey, cookiePlan, grantDays, noticeKey, productionHost } from '../data/analytics.ts';
import { acceptedPolicy, policyPath } from '../hosting/policy.mjs';
import { afterLoad } from './story/after-load.ts';

type Choice = { value: 'denied' } | { value: 'granted'; expires: number };
type AnalyticsWindow = Window & { dataLayer?: IArguments[] } & Partial<Record<`ga-disable-${string}`, boolean>>;

const grantLifetime = grantDays * 24 * 60 * 60 * 1000;

export function canLoadTag(hostname: string): boolean {
  return hostname === productionHost || hostname === '127.0.0.1' || hostname === 'localhost';
}

function saveChoice(choice: Choice): boolean {
  try {
    localStorage.setItem(choiceKey, JSON.stringify(choice));
    return true;
  } catch { return false; }
}

function clearCookies(domains: (string | null)[], matches: (name: string) => boolean): void {
  for (const entry of document.cookie.split(';')) {
    const name = entry.split('=')[0].trim();
    if (!matches(name)) continue;
    const expired = `${name}=; Max-Age=0; Path=/; SameSite=Lax`;
    for (const domain of domains) document.cookie = domain ? `${expired}; Domain=${domain}` : expired;
  }
}

function command(win: AnalyticsWindow): (...command: unknown[]) => void {
  const dataLayer = win.dataLayer ??= [];
  return function gtag(..._command: unknown[]): void { dataLayer.push(arguments); };
}

function loadTag(doc: Document, win: AnalyticsWindow, id: string, cookies: ReturnType<typeof cookiePlan>['settings']): HTMLScriptElement {
  const gtag = command(win);
  win[`ga-disable-${id}`] = false;
  const referrer = doc.referrer ? new URL(doc.referrer) : null;
  // The tag can send events and write cookies during initialization, before the stream config.
  gtag('set', {
    page_location: location.origin + location.pathname,
    page_referrer: referrer && (referrer.protocol === 'http:' || referrer.protocol === 'https:') ? referrer.origin + '/' : '',
    ...cookies,
  });
  gtag('consent', 'default', {
    analytics_storage: 'denied',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  });
  gtag('consent', 'update', { analytics_storage: 'granted' });
  gtag('js', new Date());
  gtag('config', id, {
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    ...cookies,
  });

  const tag = doc.createElement('script');
  tag.async = true;
  tag.referrerPolicy = 'no-referrer';
  tag.src = `https://www.googletagmanager.com/gtag/js?id=${id}`;
  doc.head.append(tag);
  return tag;
}

export function initAnalyticsConsent(doc: Document): void {
  const notice = doc.querySelector<HTMLElement>('[data-analytics-banner]');
  const preferences = doc.querySelector<HTMLDialogElement>('[data-analytics-preferences]');
  const toggle = preferences?.querySelector<HTMLInputElement>('[data-analytics-toggle]');
  const allow = preferences?.querySelector<HTMLButtonElement>('[data-analytics-allow]');
  const decline = preferences?.querySelector<HTMLButtonElement>('[data-analytics-decline]');
  const win = doc.defaultView as AnalyticsWindow | null;
  if (!notice || !preferences || !toggle || !allow || !decline || !win) return;

  const id = notice.dataset.measurementId ?? '';
  const configured = /^G-[A-Z0-9]+$/.test(id);
  const status = doc.querySelectorAll<HTMLElement>('[data-analytics-status]');
  const showStatus = (key: keyof typeof consent.status) => {
    for (const node of status) node.textContent = consent.status[key];
  };
  if (!configured || typeof preferences.showModal !== 'function') {
    showStatus('inactive');
    return;
  }

  const cookies = cookiePlan(location.hostname);
  if (location.hostname !== productionHost) {
    for (const cell of preferences.querySelectorAll('.analytics-details tbody th code')) {
      const index = analyticsCookieNames.indexOf(cell.textContent ?? '');
      if (index !== -1) cell.textContent = cookies.names[index];
    }
  }
  clearCookies(cookies.domains, name => cookies.legacyNames.includes(name));
  let choiceReadFailed = false;
  let policyPending = false;
  const readChoice = (): Choice | null | undefined => {
    let raw: string | null;
    try { raw = localStorage.getItem(choiceKey); } catch {
      choiceReadFailed = true;
      policyPending = false;
      return undefined;
    }
    try {
      const saved = JSON.parse(raw ?? 'null');
      if (saved?.value === 'denied') return { value: 'denied' };
      if (saved?.value === 'granted' && Number.isFinite(saved.expires)) {
        const now = Date.now();
        if (saved.expires > now + grantLifetime) {
          try { localStorage.removeItem(choiceKey); } catch { /* storage blocked */ }
        } else if (saved.expires > now) return saved;
      }
    } catch { /* invalid choice */ }
    return null;
  };
  let choice = readChoice() ?? null;
  policyPending = !choiceReadFailed && choice === null;
  let unsaved = false;
  let allowNotSaved = false;
  let noticeAllowNotSaved = false;
  const reconcile = (saved: Choice | null | undefined) => {
    if (saved === undefined || (unsaved && choice?.value === 'denied')) return;
    if (unsaved && choice?.value === 'granted' && choice.expires > Date.now() && saved === null) return;
    choice = saved;
    unsaved = false;
  };
  let dismissed = false;
  try { dismissed = sessionStorage.getItem(noticeKey) === '1'; } catch { /* storage blocked */ }
  const readGpc = () => (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
  let gpc = false;
  let tag: HTMLScriptElement | undefined;
  let sealed = false;
  let defaultOn = false;
  let acknowledging = false;
  let toggleEdited = false;
  const noticeStatus = notice.querySelector<HTMLElement>('[data-analytics-notice-status]');
  const noticeAllow = notice.querySelector<HTMLButtonElement>('[data-notice-allow]');
  const noticeDecline = notice.querySelector<HTMLButtonElement>('[data-notice-decline]');
  const noticeActions = notice.querySelector<HTMLElement>('[data-analytics-notice-actions]');
  const noted = notice.querySelector<HTMLElement>('[data-analytics-noted]');
  let timer: number | undefined;
  let returnFocus: HTMLElement | undefined;
  // set below where adopted style sheets are supported: publishes the open notice's height as --analytics-clearance
  let updateClearance = () => {};

  const focusMain = () => {
    const main = doc.getElementById('main');
    main?.setAttribute('tabindex', '-1');
    main?.focus({ preventScroll: true });
  };

  const regionalDefault = () => !sealed && !choiceReadFailed && !policyPending && defaultOn;
  const enabled = () => !gpc && (choice?.value === 'granted' || (choice === null && regionalDefault()));
  const showChoice = () => { if (!toggleEdited) toggle.checked = enabled() && !sealed; };

  type Start = { cancel?: () => void };
  let pending: Start | undefined;
  let away = false;
  let reloading = false;
  const cancelStart = () => {
    const old = pending;
    pending = undefined;
    old?.cancel?.();
  };
  const seal = () => {
    cancelStart();
    win[`ga-disable-${id}`] = true;
    if (tag && !sealed) {
      const policy = doc.createElement('meta');
      policy.httpEquiv = 'Content-Security-Policy';
      policy.content = "connect-src 'self'; img-src 'self' data:; script-src 'self'";
      doc.head.append(policy);
      sealed = true;
      policyPending = false; // the regional default cannot apply here any more
    }
  };
  const schedule = () => {
    if (pending) return;
    const mine: Start = {};
    pending = mine;
    const current = () => {
      if (pending !== mine) return false;
      sync();
      return pending === mine && !away && canLoadTag(location.hostname);
    };
    afterLoad(() => {
      if (!current()) return;
      const start = () => {
        if (!current()) return;
        pending = undefined;
        tag = loadTag(doc, win, id, cookies.settings);
      };
      if (typeof win.requestIdleCallback === 'function') {
        const handle = win.requestIdleCallback(start, { timeout: 1500 });
        mine.cancel = () => win.cancelIdleCallback?.(handle);
      } else {
        const handle = win.setTimeout(start, 200);
        mine.cancel = () => win.clearTimeout(handle);
      }
    });
  };

  const refresh = (checkSavedDenial = true, fromNotice?: boolean) => {
    gpc = readGpc();
    if (gpc) {
      policyPending = false;
      allowNotSaved = noticeAllowNotSaved = false;
      seal();
      if (choice?.value !== 'denied' || readChoice()?.value !== 'denied') {
        choice = { value: 'denied' };
        unsaved = !saveChoice(choice);
      }
    }
    win.clearTimeout(timer);
    const now = Date.now();
    if (choice?.value === 'granted' && choice.expires <= now) choice = null;
    let reloadGrant = false;
    if (sealed && !away && choice?.value === 'granted') {
      const saved = readChoice();
      if (saved?.value === 'granted') reloadGrant = true;
      else {
        allowNotSaved = fromNotice !== undefined || saved?.value !== 'denied';
        if (saved?.value === 'denied') reconcile(saved);
        else {
          choice = { value: 'denied' };
          unsaved = true;
        }
      }
    }
    if (choice?.value === 'granted') timer = win.setTimeout(refresh, Math.min(choice.expires - now, 2 ** 31 - 1));

    if (fromNotice !== undefined && preferences.open && !allowNotSaved) preferences.close();
    if (fromNotice === true) {
      if (allowNotSaved) noticeAllowNotSaved = true;
      else {
        acknowledging = true;
        if (notice.contains(doc.activeElement)) focusMain();
        win.setTimeout(() => { acknowledging = false; refresh(); }, 1000);
      }
    }

    if (!enabled()) {
      reloading = false;
      seal();
      clearCookies(cookies.domains, cookies.clearsWhenDisabled);
      if (tag?.isConnected) {
        tag.remove();
        command(win)('consent', 'update', { analytics_storage: 'denied' });
        // Reload to discard the tag and its listeners. The added CSP blocks analytics requests during unload.
        // A readable saved denial is required before reloading.
        const reload = () => {
          const saved = readChoice();
          if (saved?.value === 'denied') location.reload();
          else if (saved === undefined && choice === null) refresh(false);
        };
        if (checkSavedDenial) { if (acknowledging) win.setTimeout(reload, 1000); else reload(); }
      }
    }

    const hadFocus = notice.contains(doc.activeElement);
    notice.hidden = !(acknowledging || noticeAllowNotSaved) && (gpc || choice !== null || dismissed);
    notice.toggleAttribute('data-allow-not-saved', noticeAllowNotSaved);
    if (noted) {
      noted.hidden = !(acknowledging || noticeAllowNotSaved);
      noted.textContent = noticeAllowNotSaved ? consent.status.allowNotSaved : enabled() && !sealed ? consent.enabled : consent.noted;
    }
    if (noticeActions) noticeActions.hidden = acknowledging && !noticeAllowNotSaved;
    const visible = doc.documentElement.classList.contains('analytics-notice-visible');
    doc.documentElement.classList.toggle('analytics-notice-visible', !notice.hidden);
    if (visible !== !notice.hidden) {
      // measured now, not on the resize observer's first frame, which a busy page can hold back for seconds
      updateClearance();
      win.dispatchEvent(new Event('analytics-clearance-change'));
    }
    if (noticeStatus) noticeStatus.textContent = gpc ? consent.noticeGpc : noticeAllowNotSaved ? consent.notice : policyPending && choice === null ? consent.pending : choice?.value === 'granted' && !sealed ? consent.enabled : choice === null && regionalDefault() ? consent.defaultOn : consent.notice;
    if (notice.hidden && hadFocus) focusMain();
    // Under GPC neither choice applies: both are shown locked, never one more available than the other.
    toggle.disabled = allow.disabled = decline.disabled = gpc;
    const choiceStatus = choice?.value === 'granted' && unsaved ? 'pageOnly' : choice?.value;
    showStatus(gpc ? 'gpc' : allowNotSaved ? 'allowNotSaved' : sealed && choice?.value === 'granted' ? 'denied'
      : choiceStatus ?? (policyPending ? 'pending' : regionalDefault() ? 'defaultOn' : choiceReadFailed ? 'unreadable' : 'undecided'));

    if (enabled()) {
      if (away || !canLoadTag(location.hostname)) return;
      if (!tag) schedule();
      else if (!tag.isConnected && reloadGrant && !reloading) {
        // One reload for each grant: a later refresh must not restart it while the server is still answering.
        reloading = true;
        location.reload();
      }
    }
  };

  const choose = (value: Choice['value']) => {
    const fromNotice = !preferences.open && !notice.hidden;
    allowNotSaved = noticeAllowNotSaved = reloading = false;
    gpc = readGpc();
    choice = value === 'granted' && !gpc ? { value, expires: Date.now() + grantLifetime - 60000 } : { value: 'denied' };
    if (choice.value === 'denied') seal();
    unsaved = !saveChoice(choice);
    if (!sealed && unsaved && choice.value === 'granted') {
      const saved = readChoice();
      reconcile(saved);
      if (saved?.value === 'denied') seal();
    }
    refresh(true, fromNotice);
    if (preferences.open && allowNotSaved) {
      toggleEdited = false;
      showChoice();
      doc.getElementById('analytics-state')?.scrollIntoView({ block: 'nearest' });
    } else if (noticeAllowNotSaved) noted?.scrollIntoView({ block: 'nearest' });
  };
  noticeAllow?.addEventListener('click', () => choose('granted'));
  noticeDecline?.addEventListener('click', () => choose('denied'));
  toggle.addEventListener('change', () => { toggleEdited = true; });
  allow.addEventListener('click', () => choose('granted'));
  decline.addEventListener('click', () => choose('denied'));
  // Saving without touching the switch keeps the current choice.
  preferences.querySelector('[data-analytics-save]')?.addEventListener('click', () => {
    if (toggleEdited) choose(toggle.checked ? 'granted' : 'denied');
    else preferences.close();
  });
  preferences.querySelector('[data-analytics-close]')?.addEventListener('click', () => preferences.close());
  const policyLink = preferences.querySelector<HTMLAnchorElement>('.analytics-policy-link');
  policyLink?.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || policyLink.pathname !== location.pathname) return;
    returnFocus = doc.getElementById(policyLink.hash.slice(1)) ?? undefined;
    preferences.close();
  });

  for (const opener of doc.querySelectorAll<HTMLButtonElement>('[data-analytics-settings]')) {
    opener.hidden = false;
    opener.addEventListener('click', () => {
      refresh();
      returnFocus = opener;
      toggleEdited = false;
      showChoice();
      preferences.showModal();
      const body = preferences.querySelector<HTMLElement>('.analytics-dialog-body');
      if (body) body.scrollTop = 0;
    });
  }
  notice.querySelector('[data-analytics-dismiss]')?.addEventListener('click', () => {
    dismissed = true;
    try { sessionStorage.setItem(noticeKey, '1'); } catch { /* storage blocked */ }
    allowNotSaved = noticeAllowNotSaved = false;
    focusMain();
    refresh();
  });
  preferences.addEventListener('close', () => {
    if (returnFocus?.getClientRects().length) returnFocus.focus({ preventScroll: true });
    else focusMain();
    returnFocus = undefined;
  });

  // Dismiss only a full click on the backdrop, including its release.
  let backdropPressed = false;
  const onBackdrop = (event: MouseEvent) => {
    if (event.target !== preferences) return false;
    const { left, right, top, bottom } = preferences.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  };
  preferences.addEventListener('pointerdown', event => { backdropPressed = event.button === 0 && onBackdrop(event); });
  preferences.addEventListener('pointercancel', () => { backdropPressed = false; });
  preferences.addEventListener('click', event => {
    if (backdropPressed && onBackdrop(event)) preferences.close();
    backdropPressed = false;
  });
  preferences.addEventListener('keydown', event => {
    if (event.key === 'Escape') event.stopPropagation();
    if (event.key !== 'Tab') return;
    // Include every visible control even when the OS limits the browser's default tab order.
    const controls = [...preferences.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href], summary')]
      .filter(el => el.getClientRects().length);
    const current = controls.indexOf(doc.activeElement as HTMLElement);
    const next = current + (event.shiftKey ? -1 : 1);
    const index = current === -1 && event.shiftKey ? controls.length - 1 : (next + controls.length) % controls.length;
    event.preventDefault();
    controls[index]?.focus();
  });

  // The fixed notice leaves room at the bottom of the page and clears a focused target it would cover.
  if ('adoptedStyleSheets' in doc && 'replaceSync' in CSSStyleSheet.prototype) {
    const sheet = new CSSStyleSheet();
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
    let previous = -1;
    updateClearance = () => {
      const height = getComputedStyle(notice).position === 'fixed' ? notice.getBoundingClientRect().height : 0;
      const clearance = Math.ceil(height);
      if (clearance === previous) return;
      previous = clearance;
      sheet.replaceSync(`:root { --analytics-clearance: ${clearance}px }`);
      win.dispatchEvent(new Event('analytics-clearance-change'));
    };
    new ResizeObserver(updateClearance).observe(notice);
    updateClearance();
  }
  doc.addEventListener('focusin', event => {
    const target = event.target;
    if (notice.hidden || preferences.open || !(target instanceof HTMLElement) || notice.contains(target)
      || target.tabIndex < 0 || getComputedStyle(notice).position !== 'fixed') return;
    const box = target.getBoundingClientRect();
    const { top } = notice.getBoundingClientRect();
    if (box.bottom > top && box.top < win.innerHeight) win.scrollBy({ top: box.bottom - top + 8, behavior: 'instant' });
  });

  const sync = (storageEvent = false) => {
    const saved = readChoice();
    const blocked = storageEvent && saved === undefined;
    reconcile(blocked ? { value: 'denied' } : saved);
    refresh(!blocked);
    if (preferences.open) showChoice();
  };
  // Kept once readable: the browser can block access to it later.
  let store: Storage | undefined;
  try { store = localStorage; } catch { /* storage blocked */ }
  win.addEventListener('storage', event => {
    if (event.key !== choiceKey && event.key !== null) return;
    try { if (event.storageArea !== (store ??= localStorage)) return; } catch { return; }
    sync(true);
  }, true);
  // Before the tag's own handler: the choice may have changed or expired without this page hearing of it yet.
  win.addEventListener('pagehide', () => {
    away = true;
    reloading = false;
    cancelStart();
    if (choice?.value !== 'denied') reconcile(readChoice());
    refresh(false);
  }, true);
  win.addEventListener('pageshow', event => { if (event.persisted) { away = false; sync(); } }, true);
  // A tab can return before its storage event arrives: read the choice before the tag hears of the return.
  // A denial in this page lasts until an event, or a return from pagehide, brings a readable choice.
  const returned = () => {
    if ((away && !doc.hidden) || choice?.value !== 'denied') sync();
    else refresh();
  };
  for (const type of ['visibilitychange', 'prerenderingchange', 'resume']) win.addEventListener(type, returned, true);
  refresh();
  if (!gpc && policyPending) {
    Promise.resolve().then(() => fetch(policyPath, {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(3000),
    })).then(acceptedPolicy)
      .catch(() => null)
      .then(policy => {
        if (choice?.value !== 'denied') reconcile(readChoice());
        policyPending = false;
        defaultOn = policy === 'opt-out';
        refresh(!away);
        if (preferences.open) showChoice();
      });
  }
}
