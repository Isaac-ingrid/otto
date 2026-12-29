const STRINGS = {
  heading: ['Welcome back.', '欢迎回来。'],
  intro: ['Sign in to your personal agent.', '登录你的个人智能体。'],
  password: ['Deployment password', '部署密码'],
  passwordSignIn: ['Sign in', '登录'],
  signingIn: ['Signing in…', '正在登录…'],
  or: ['or', '或'],
  passkeySignIn: ['Sign in with a passkey', '使用通行密钥登录'],
  failed: ['Couldn’t sign in with that passkey. Try again, or use your password.', '通行密钥登录失败，请重试或使用密码。'],
  cancelled: ['Passkey sign-in was cancelled. Try again, or use your password.', '已取消通行密钥登录，可以重试或使用密码。'],
  unsupported: ['Passkeys aren’t available in this browser. You can sign in with your password.', '当前浏览器无法使用通行密钥，你可以使用密码登录。'],
  ipNoPasskey: ['Passkeys need a domain name, and this deployment is reached by its IP address. Sign in with your password — passkeys work once Otto answers on a domain.', '通行密钥需要域名，而本次部署是通过 IP 地址访问的。请使用密码登录；等 Otto 通过域名访问时通行密钥即可使用。'],
  invalid: ['Incorrect password. Try again.', '密码错误，请重试。'],
  unavailable: ['Password sign-in is unavailable. Set a new LOGIN_PASSWORD for this deployment (steps below); temporary outages clear on retry.', '密码登录暂不可用。请按下方步骤为本次部署重新设置 LOGIN_PASSWORD；临时故障稍后重试即可。'],
  rejected: ['The deployment password does not meet the password requirements. Set LOGIN_PASSWORD to a new, unique password of at least 15 characters and restart or redeploy Otto. Follow the steps below.', '部署密码未通过 Otto 的规则检查。请把 LOGIN_PASSWORD 改为新的独立密码（至少 15 个字符），然后重启或重新部署 Otto，步骤见下方。'],
  notConfigured: ['No deployment password is configured. Set LOGIN_PASSWORD to a new, unique password of at least 15 characters and restart or redeploy Otto. Follow the steps below.', '尚未配置部署密码。请设置 LOGIN_PASSWORD（至少 15 个字符的独立密码），然后重启或重新部署 Otto，步骤见下方。'],
  screeningUnavailable: ['Password safety checks are temporarily unavailable. Try again in a minute, or use a passkey. You do not need to change your password for this error.', '密码安全检查服务暂时不可用。请一分钟后重试，或使用通行密钥。此错误不需要修改密码。'],
  network: ['Couldn’t reach Otto. Check your connection and try again.', '无法连接 Otto，请检查网络后重试。'],
  refused: ['The server refused that sign-in (HTTP {status}). The address you opened usually does not match the one Otto sees — check the URL, and that the reverse proxy forwards the Host header with its port.', '登录被服务器拒绝（HTTP {status}）。通常是你打开的地址和 Otto 看到的地址不一致 —— 检查网址，以及反向代理是否把 Host（含端口）原样传了下去。'],
  retry: ['Too many attempts. Try again in {seconds}s, or use a passkey.', '尝试次数过多，请在 {seconds} 秒后重试，或使用通行密钥。'],
  retryPasskey: ['Too many passkey attempts. Try again in {seconds}s, or use your password.', '通行密钥尝试次数过多，请在 {seconds} 秒后重试，或使用密码。'],
  retryReady: ['You can try again now.', '现在可以重新尝试。'],
  recoveryTitle: ['Forgot your password?', '忘记密码？'],
  recovery: ['Self-hosted: set LOGIN_PASSWORD in /etc/otto/.dev.vars and restart the service. On Cloudflare: open the Worker, then Settings > Variables and Secrets, and deploy. Either way use a new, unique password of at least 15 characters, and every browser is signed out while your data and connected machines are untouched.', '自托管：在 /etc/otto/.dev.vars 里改 LOGIN_PASSWORD 后重启服务。用 Cloudflare：打开 Worker，进 Settings > Variables and Secrets 修改并重新部署。两种方式都用新的独立密码（至少 15 个字符）；所有浏览器会退出登录，数据和已连接的机器不受影响。'],
  reauth: ['Sign in again to change your security settings.', '请重新登录以修改安全设置。'],
  footer: ['Your own agent. Your own workspace.', '你的智能体，你的工作台。'],
};

function locale() {
  try {
    const saved = localStorage.getItem('pip.locale');
    if (saved === 'en' || saved === 'zh') return saved;
  } catch {}
  return navigator.language?.startsWith('zh') ? 'zh' : 'en';
}

export function safeNextPath(raw, origin = location.origin) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || /[\r\n\\]/.test(raw)) return '/app';
  try {
    const parsed = new URL(raw, origin);
    if (parsed.origin !== origin || !/^\/app(?:\/|$)/.test(parsed.pathname)) return '/app';
    parsed.searchParams.delete('reauth');
    parsed.searchParams.delete('next');
    const search = parsed.searchParams.toString();
    return search ? `${parsed.pathname}?${search}` : parsed.pathname;
  } catch {
    return '/app';
  }
}

function initLoginPage() {
  const passwordForm = document.getElementById('password-form');
  if (!passwordForm) return;
  const language = locale();
  const t = (key) => STRINGS[key][language === 'zh' ? 1 : 0];
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  for (const element of document.querySelectorAll('[data-copy]')) element.textContent = t(element.dataset.copy);
  const query = new URLSearchParams(location.search);
  document.getElementById('reauth-notice').hidden = query.get('reauth') !== '1';
  const requestedNext = query.get('next') ?? (location.pathname.startsWith('/app') ? `${location.pathname}${location.search}` : null);
  const nextPath = safeNextPath(requestedNext);
  const passwordInput = document.getElementById('login-password');
  const passwordButton = document.getElementById('password-signin');
  const passwordStatus = document.getElementById('password-status');
  const passkeyButton = document.getElementById('passkey-signin');
  const passkeyStatus = document.getElementById('passkey-status');
  let retryAt = 0;
  let retryTimer;
  let passkeyRetryAt = 0;
  let passkeyRetryTimer;

function showStatus(element, message) {
  element.textContent = message;
  element.hidden = false;
}

function startCooldown(retryAfter, button = passwordButton, status = passwordStatus, getRetryAt = () => retryAt) {
  const seconds = Number(retryAfter);
  const deadline = Number.isFinite(seconds) && seconds > 0 ? Date.now() + seconds * 1000 : Date.parse(retryAfter);
  const deadlineAt = Number.isFinite(deadline) && deadline > Date.now() ? deadline : Date.now() + 60_000;
  if (button === passwordButton) retryAt = deadlineAt;
  else passkeyRetryAt = deadlineAt;
  const timer = button === passwordButton ? retryTimer : passkeyRetryTimer;
  clearInterval(timer);
  const update = () => {
    const remaining = Math.max(0, Math.ceil((getRetryAt() - Date.now()) / 1000));
    button.disabled = remaining > 0;
    const retryCopy = button === passwordButton ? 'retry' : 'retryPasskey';
    showStatus(status, remaining ? t(retryCopy).replace('{seconds}', String(remaining)) : t('retryReady'));
    if (!remaining) clearInterval(timer);
  };
  update();
  if (button === passwordButton) retryTimer = setInterval(update, 1000);
  else passkeyRetryTimer = setInterval(update, 1000);
}

passwordForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (passwordButton.disabled || Date.now() < retryAt) return;
  passwordButton.disabled = true;
  passwordButton.textContent = t('signingIn');
  passwordStatus.hidden = true;
  try {
    const response = await fetch('/auth/password', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: passwordInput.value }),
    });
    if (response.status === 200) {
      passwordInput.value = '';
      location.assign(nextPath);
    } else if (response.status === 429) {
      startCooldown(response.headers.get('retry-after'));
    } else if (response.status === 503) {
      const body = await response.json().catch(() => null);
      const error = body?.error;
      const copy = error === 'password_rejected' ? 'rejected'
        : error === 'password_not_configured' ? 'notConfigured'
        : error === 'password_screening_unavailable' ? 'screeningUnavailable'
        : 'unavailable';
      showStatus(passwordStatus, t(copy));
      if (error === 'password_rejected' || error === 'password_not_configured') {
        document.querySelector('details.recovery').open = true;
      }
    } else if (response.status === 401) {
      showStatus(passwordStatus, t('invalid'));
    } else {
      // Any other status means the request arrived and was answered — saying "couldn't reach
      // Otto" here sent one owner hunting for a network fault that was a 403 from sameOrigin()
      // (nginx forwarding a Host without its port). Report what actually came back.
      showStatus(passwordStatus, t('refused').replace('{status}', String(response.status)));
    }
  } catch {
    showStatus(passwordStatus, t('network'));
  } finally {
    passwordButton.textContent = t('passwordSignIn');
    passwordButton.disabled = Date.now() < retryAt;
  }
});

async function signInWithPasskey() {
  if (passkeyButton.disabled || Date.now() < passkeyRetryAt) return;
  passkeyButton.disabled = true;
  passkeyStatus.hidden = true;
  try {
    const optionsResponse = await fetch('/webauthn/login/options', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    if (optionsResponse.status === 429) {
      startCooldown(optionsResponse.headers.get('retry-after'), passkeyButton, passkeyStatus, () => passkeyRetryAt);
      return;
    }
    if (!optionsResponse.ok) throw new Error('options_failed');
    const { challenge, challengeToken, rpId } = await optionsResponse.json();
    let credential;
    try {
      credential = await navigator.credentials.get({
        publicKey: { challenge: b64urlToBuffer(challenge), rpId, userVerification: 'preferred', timeout: 60000 },
      });
    } catch (error) {
      showStatus(passkeyStatus, t(error.name === 'NotAllowedError' || error.name === 'AbortError' ? 'cancelled' : 'failed'));
      return;
    }
    if (!credential) {
      showStatus(passkeyStatus, t('cancelled'));
      return;
    }
    const verify = await fetch('/webauthn/login/verify', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeToken,
        credentialId: bufferToB64url(credential.rawId),
        clientDataJSON: bufferToB64url(credential.response.clientDataJSON),
        authenticatorData: bufferToB64url(credential.response.authenticatorData),
        signature: bufferToB64url(credential.response.signature),
      }),
    });
    if (verify.status === 200) {
      location.assign(nextPath);
      return;
    }
    if (verify.status === 429) {
      startCooldown(verify.headers.get('retry-after'), passkeyButton, passkeyStatus, () => passkeyRetryAt);
      return;
    }
    showStatus(passkeyStatus, t('failed'));
  } catch {
    showStatus(passkeyStatus, t('failed'));
  } finally {
    passkeyButton.disabled = Date.now() < passkeyRetryAt;
  }
}

// WebAuthn's RP ID must be a "valid domain string", and an IP literal is not one
// (w3c/webauthn#1358) — so over https://<ip> the API is present but every ceremony throws
// SecurityError. Say that, rather than offering a button that can only fail, or blaming the
// browser for a limit of the address.
function b64urlToBuffer(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0)).buffer;
}

function bufferToB64url(buffer) {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function isIpLiteralHost() {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(location.hostname) || location.hostname.includes(':');
}

if (isIpLiteralHost()) {
  showStatus(passkeyStatus, t('ipNoPasskey'));
} else if (window.PublicKeyCredential && navigator.credentials?.get) {
  passkeyButton.hidden = false;
  document.getElementById('passkey-divider').hidden = false;
  passkeyButton.addEventListener('click', () => { void signInWithPasskey(); });
} else {
  showStatus(passkeyStatus, t('unsupported'));
}
}

if (typeof document !== 'undefined') initLoginPage();
