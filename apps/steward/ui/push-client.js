// Web Push subscription controller extracted from workspace.js.
// Keeps VAPID key rotation, local opt-out, quiet hours, and sign-out revocation isolated and testable.

export function pushKeyBytes(value) {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

export function pushKeyMatches(subscription, publicKey) {
  const existing = subscription.options?.applicationServerKey;
  if (!existing) return true; // older browsers do not expose subscription options
  const expected = pushKeyBytes(publicKey);
  const actual = new Uint8Array(existing);
  return actual.length === expected.length && actual.every((byte, index) => byte === expected[index]);
}

export function pushDisabledLocally() {
  try { return localStorage.getItem('otto.push.disabled') === 'true'; } catch { return false; }
}

export function withPushTimeout(promise, ms = 10000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('push_timeout')), ms);
  })]).finally(() => clearTimeout(timer));
}

export function createPushController({ state, request, toast, t, bumpDialog }) {
  try { state.pushQuiet = localStorage.getItem('otto.push.quiet') !== 'false'; } catch { /* private mode */ }

  /** The result goes into the dialog (a toast paints under a modal backdrop) and out to the toast. */
  function pushResult(key) {
    state.pushNotice = key;
    toast(t(key));
  }

  async function refreshPushSubscription() {
    if (!state.settings?.push?.available || !('serviceWorker' in navigator)) return;
    try {
      const registration = await withPushTimeout(navigator.serviceWorker.getRegistration('/app/'));
      let subscription = await withPushTimeout(registration?.pushManager?.getSubscription());
      if (pushDisabledLocally()) {
        // A server-revoked endpoint is inert. Keep the browser subscription so a later
        // explicit opt-in can reuse it without waiting for FCM to unsubscribe first.
        // Never silently re-register a device the owner explicitly turned off.
        state.pushSubscription = null;
      } else {
        if (subscription && !pushKeyMatches(subscription, state.settings.push.publicKey)) {
          await withPushTimeout(request('/app/api/push/unsubscribe', { endpoint: subscription.endpoint }));
          await withPushTimeout(subscription.unsubscribe());
          subscription = null;
        }
        state.pushSubscription = subscription ?? null;
        if (subscription) await withPushTimeout(request('/app/api/push/subscribe', {
          subscription: subscription.toJSON(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', quiet: state.pushQuiet,
        }));
      }
    } catch { /* In-app inbox remains available without push. */ }
    if (state.dialog?.type === 'account') bumpDialog();
  }

  async function enablePush() {
    if (state.pushBusy || !state.settings?.push?.available || !isSecureContext) return;
    state.pushBusy = true;
    state.pushAction = 'push-enable';
    state.pushNotice = null;
    bumpDialog();
    try {
      // iOS requires permission in the direct tap gesture, before any async registration.
      if (await withPushTimeout(Notification.requestPermission(), 30000) !== 'granted') throw new Error('permission');
      const registration = await withPushTimeout(navigator.serviceWorker.register('/app/push-sw.js', { scope: '/app/' }));
      let subscription = await withPushTimeout(registration.pushManager.getSubscription());
      if (subscription && !pushKeyMatches(subscription, state.settings.push.publicKey)) {
        await withPushTimeout(request('/app/api/push/unsubscribe', { endpoint: subscription.endpoint }));
        await withPushTimeout(subscription.unsubscribe());
        subscription = null;
      }
      subscription ??= await withPushTimeout(registration.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: pushKeyBytes(state.settings.push.publicKey),
      }));
      const { status } = await withPushTimeout(request('/app/api/push/subscribe', {
        subscription: subscription.toJSON(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', quiet: state.pushQuiet,
      }));
      if (status !== 200) {
        void subscription.unsubscribe().catch(() => {});
        throw new Error('subscribe');
      }
      state.pushSubscription = subscription;
      try { localStorage.removeItem('otto.push.disabled'); } catch { /* private mode */ }
      pushResult('pushReady');
    } catch {
      pushResult(Notification.permission === 'denied' ? 'pushDenied' : 'pushFailed');
    }
    finally { state.pushBusy = false; state.pushAction = null; bumpDialog(); }
  }

  async function disablePush() {
    if (state.pushBusy || !state.pushSubscription) return;
    state.pushBusy = true;
    state.pushAction = 'push-disable';
    state.pushNotice = null;
    bumpDialog();
    try {
      const subscription = state.pushSubscription;
      const { status } = await withPushTimeout(request('/app/api/push/unsubscribe', { endpoint: subscription.endpoint }));
      if (status !== 200) throw new Error('unsubscribe');
      try { localStorage.setItem('otto.push.disabled', 'true'); } catch { /* private mode */ }
      state.pushSubscription = null;
      // The server has revoked this endpoint and local opt-out blocks auto-renewal.
      // Chrome can stall indefinitely on unsubscribe(); do not start it at all.
      // Re-enabling can reuse the browser subscription without contacting FCM.
      pushResult('pushOff');
    } catch { pushResult('pushFailed'); }
    finally { state.pushBusy = false; state.pushAction = null; bumpDialog(); }
  }

  async function testPush() {
    if (state.pushBusy || !state.pushSubscription) return;
    state.pushBusy = true;
    state.pushAction = 'push-test';
    state.pushNotice = null;
    bumpDialog();
    try {
      const subscription = state.pushSubscription;
      const { status } = await withPushTimeout(request('/app/api/push/test', { endpoint: subscription.endpoint }));
      // "Queued" is all the server can promise: the phone shows it only once its own push
      // service hands the notification over, which may take a retry.
      pushResult(status === 200 ? 'pushTestSent' : 'pushFailed');
    } catch { pushResult('pushFailed'); }
    finally { state.pushBusy = false; state.pushAction = null; bumpDialog(); }
  }

  async function setPushQuiet(quiet) {
    if (state.pushBusy || !state.pushSubscription) return;
    state.pushBusy = true;
    state.pushAction = 'push-quiet';
    state.pushNotice = null;
    bumpDialog();
    try {
      const { status } = await withPushTimeout(request('/app/api/push/subscribe', {
        subscription: state.pushSubscription.toJSON(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', quiet,
      }));
      if (status !== 200) throw new Error('quiet');
      state.pushQuiet = quiet;
      try { localStorage.setItem('otto.push.quiet', String(quiet)); } catch { /* private mode */ }
      pushResult('pushQuietSaved');
    } catch { pushResult('pushFailed'); }
    finally { state.pushBusy = false; state.pushAction = null; bumpDialog(); }
  }

  async function revokeOnSignOut() {
    // Find the browser's subscription even when Settings was never opened in this session.
    let subscription = state.pushSubscription;
    if (!subscription && 'serviceWorker' in navigator) {
      try { subscription = await withPushTimeout((await withPushTimeout(navigator.serviceWorker.getRegistration('/app/')))?.pushManager?.getSubscription()); }
      catch { /* sign-out must still work */ }
    }
    if (subscription) {
      try { localStorage.setItem('otto.push.disabled', 'true'); } catch { /* private mode */ }
      try { await withPushTimeout(request('/app/api/push/unsubscribe', { endpoint: subscription.endpoint })); } catch { /* local unsubscribe still revokes the endpoint */ }
      try { await withPushTimeout(subscription.unsubscribe()); } catch { /* sign-out must not wait forever for the push service */ }
    }
  }

  return { refreshPushSubscription, enablePush, disablePush, testPush, setPushQuiet, revokeOnSignOut };
}
