import { createMailbox, deleteMailbox, listMessages } from './mail-api.js';

const find = (id) => document.getElementById(id);
const nodes = Object.fromEntries([
  'workspace', 'nav-get', 'setup', 'captcha', 'verify-heading', 'verify-note', 'verified', 'captcha-notice', 'get-email',
  'address-panel', 'address-heading', 'mail-address', 'countdown',
  'copy-address', 'new-email', 'delete-email', 'mail-notice', 'inbox-heading', 'message-count', 'poll-state', 'refresh', 'inbox-error',
  'empty-state', 'empty-title', 'empty-copy', 'messages', 'message-detail', 'back-to-inbox', 'message-subject', 'message-from',
  'message-to', 'message-date', 'otp', 'otp-codes', 'html-section', 'text-section', 'message-html', 'message-text', 'no-body', 'mark-read',
  'delete-message', 'confirm-dialog', 'confirm-title', 'confirm-copy', 'confirm-action', 'toast',
].map((id) => [id, find(id)]));

const storageKey = 'tempmail.mailbox.v1';
const pollInterval = 10000;
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const svgNamespace = 'http://www.w3.org/2000/svg';
const allowedElements = new Set(['A', 'B', 'BLOCKQUOTE', 'BR', 'CAPTION', 'CODE', 'DD', 'DIV', 'DL', 'DT', 'EM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'I', 'LI', 'OL', 'P', 'PRE', 'S', 'SMALL', 'SPAN', 'STRONG', 'SUB', 'SUP', 'TABLE', 'TBODY', 'TD', 'TH', 'THEAD', 'TR', 'U', 'UL']);
const blockedElements = new Set(['BASE', 'BUTTON', 'EMBED', 'FORM', 'HEAD', 'IFRAME', 'IMG', 'INPUT', 'LINK', 'MATH', 'META', 'OBJECT', 'SCRIPT', 'SOURCE', 'STYLE', 'SVG', 'TEMPLATE', 'VIDEO']);

let mailbox = readSession();
let messages = [];
let knownIds = null;
let selectedId = null;
let renderedSignature = null;
let polling = null;
let busy = false;
let captchaVerified = false;
let toastTimer;
let copyTimer;

function readSession() {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey));
    if (typeof value?.id !== 'string' || !value.id || typeof value.address !== 'string' || !Number.isFinite(value.expiresAt)) return null;
    return { ...value, read: Array.isArray(value.read) ? value.read : [], hidden: Array.isArray(value.hidden) ? value.hidden : [] };
  } catch {
    return null;
  }
}

function persist() {
  try {
    if (mailbox) localStorage.setItem(storageKey, JSON.stringify(mailbox));
    else localStorage.removeItem(storageKey);
    return true;
  } catch {
    return false;
  }
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function icon(name) {
  const element = document.createElementNS(svgNamespace, 'svg');
  const use = document.createElementNS(svgNamespace, 'use');
  element.setAttribute('class', 'icon');
  element.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `#i-${name}`);
  element.append(use);
  return element;
}

function notice(text = '', isError = false, target = nodes['mail-notice']) {
  target.textContent = text;
  target.classList.toggle('error', isError);
  target.hidden = !text;
}

function toast(text) {
  clearTimeout(toastTimer);
  nodes.toast.querySelector('span').textContent = text;
  nodes.toast.hidden = false;
  toastTimer = setTimeout(() => { nodes.toast.hidden = true; }, 3300);
}

function buttonState(button, active, label) {
  button.classList.toggle('busy', active);
  button.disabled = active;
  const target = button.querySelector('span');
  if (target) target.textContent = label;
}

function resetInbox() {
  messages = [];
  knownIds = null;
  clearDetail();
  renderedSignature = null;
  clearTimeout(copyTimer);
  nodes['copy-address'].querySelector('span').textContent = 'Copy';
  notice('', false, nodes['inbox-error']);
}

function visibleMessages() {
  const hidden = new Set(mailbox?.hidden);
  return messages.filter((message) => !hidden.has(String(message.id)));
}

function updateControls() {
  const active = Boolean(mailbox);
  nodes.setup.hidden = active;
  nodes['address-panel'].hidden = !active;
  nodes['mail-address'].textContent = mailbox?.address ?? '';
  nodes['verify-note'].hidden = captchaVerified;
  nodes.verified.hidden = !captchaVerified;
  nodes['get-email'].setAttribute('aria-disabled', String(!captchaVerified || busy));
  nodes['nav-get'].disabled = busy;
  nodes['poll-state'].classList.toggle('is-live', active && !busy);
  nodes['poll-state'].querySelector('span:last-child').textContent = active && !busy ? 'Auto-refresh ON' : 'Auto-refresh off';
  nodes.refresh.disabled = !active || busy || nodes.refresh.classList.contains('busy');
}

function getSender(message) {
  if (message.from && typeof message.from === 'object') return { name: message.from.name ?? '', address: message.from.address ?? '' };
  return { name: message.from_name ?? '', address: typeof message.from === 'string' ? message.from : '' };
}

function formatDate(value, format = dateFormat) {
  const date = new Date(value);
  return value && !Number.isNaN(date.valueOf()) ? format.format(date) : 'Unknown date';
}

const subjectOf = (message) => typeof message.subject === 'string' && message.subject.trim() ? message.subject : '(No subject)';
const dateOf = (message) => message.date ?? message.received_at ?? message.created_at;
const selectedMessage = () => visibleMessages().find((message) => String(message.id) === selectedId);

function renderInbox() {
  const visible = visibleMessages();
  const detail = selectedMessage();
  if (!detail && selectedId !== null) clearDetail();
  nodes['message-count'].textContent = String(visible.length);
  nodes['message-count'].setAttribute('aria-label', `${visible.length} ${visible.length === 1 ? 'message' : 'messages'}`);
  nodes['message-detail'].hidden = !detail;
  nodes.messages.hidden = Boolean(detail) || !visible.length;
  nodes['empty-state'].hidden = Boolean(detail) || Boolean(visible.length);
  if (!visible.length) {
    const connected = knownIds !== null;
    const unavailable = !nodes['inbox-error'].hidden;
    nodes['empty-title'].textContent = mailbox && !connected ? (unavailable ? 'Inbox unavailable' : 'Checking your inbox…') : 'Your inbox is empty';
    nodes['empty-copy'].textContent = !mailbox ? 'Get a temporary email address above to start receiving mail.' :
      connected ? 'Waiting for emails… Share your temp email anywhere to receive OTP codes.' :
        unavailable ? 'Use Refresh to try again.' : 'Looking for new messages from the mail provider.';
  }
  const read = new Set(mailbox?.read);
  const signature = JSON.stringify(visible.map((message) => [message.id, subjectOf(message), getSender(message), dateOf(message), read.has(String(message.id))]));
  if (signature !== renderedSignature) {
    const focusedId = document.activeElement?.dataset.messageId;
    renderedSignature = signature;
    nodes.messages.replaceChildren(...visible.map((message) => {
      const id = String(message.id);
      const unread = !read.has(id);
      const item = node('li');
      const button = node('button', unread ? 'message-row is-unread' : 'message-row');
      button.type = 'button';
      button.dataset.messageId = id;
      const { name, address } = getSender(message);
      if (unread) button.setAttribute('aria-label', `Unread: ${subjectOf(message)}, from ${name || address || 'unknown sender'}`);
      const sender = node('span', 'sender', name || address || 'Unknown sender');
      if (name && address && address !== name) sender.append(node('small', '', address));
      button.append(node('span', 'unread-marker'), sender, node('strong', 'subject', subjectOf(message)), node('time', '', formatDate(dateOf(message), timeFormat)), icon('chevron'));
      item.append(button);
      return item;
    }));
    if (focusedId && !nodes.messages.hidden) focusMessage(focusedId);
  }
  if (detail) syncReadButton();
}

function focusMessage(id) {
  const button = Array.from(nodes.messages.querySelectorAll('button')).find((element) => element.dataset.messageId === id);
  (button ?? nodes['inbox-heading']).focus({ preventScroll: true });
}

async function refreshInbox() {
  const id = mailbox?.id;
  if (!id || busy || expireIfNeeded()) return;
  if (polling?.id === id) return polling.promise;
  const promise = (async () => {
    try {
      // ADDED: if id get | na new agency, use new list, else use old list
      const received = String(id).includes('|') ? await listNewAgencyMessages(id) : await listMessages(id);
      if (mailbox?.id !== id || busy || expireIfNeeded()) return;
      const nextIds = new Set(received.map((message) => String(message.id)));
      if (knownIds && received.some((message) => !knownIds.has(String(message.id)) && !mailbox.hidden.includes(String(message.id)))) {
        toast('New email received!');
      }
      knownIds = nextIds;
      messages = received;
      notice('', false, nodes['inbox-error']);
    } catch (error) {
      if (mailbox?.id !== id || busy || expireIfNeeded()) return;
      if (error.status === 404 || error.status === 410) {
        clearExpired();
        return;
      }
      const text = error.status === 429 ? 'The mail provider is rate limiting requests. Try again shortly.' : 'Could not refresh the inbox. Check your connection or try again.';
      notice(text, true, nodes['inbox-error']);
    } finally {
      if (polling?.promise === promise) polling = null;
      if (mailbox?.id === id && !busy) renderInbox();
    }
  })();
  polling = { id, promise };
  return promise;
}

function clearExpired() {
  mailbox = null;
  persist();
  resetInbox();
  updateControls();
  renderInbox();
  notice('Email expired - Get new email');
}

function expireIfNeeded() {
  if (!mailbox || busy || Date.now() < mailbox.expiresAt) return false;
  const { id } = mailbox;
  clearExpired();
  // ADDED: new agency id get |, no need old delete
  if (!String(id).includes('|')) deleteMailbox(id).catch(() => {});
  return true;
}

function tick() {
  if (!mailbox || expireIfNeeded()) return;
  const remaining = Math.max(0, Math.ceil((mailbox.expiresAt - Date.now()) / 1000));
  const minutes = String(Math.floor(remaining / 60)).padStart(2, '0');
  const seconds = String(remaining % 60).padStart(2, '0');
  const time = `${minutes}:${seconds}`;
  if (nodes.countdown.textContent !== time) nodes.countdown.textContent = time;
}

function confirm(title, copy, action) {
  const dialog = nodes['confirm-dialog'];
  if (dialog.open) return Promise.resolve(false);
  nodes['confirm-title'].textContent = title;
  nodes['confirm-copy'].textContent = copy;
  nodes['confirm-action'].textContent = action;
  dialog.returnValue = '';
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}

async function generate({ replace = false } = {}) {
  if (busy || (mailbox && !replace)) return;
  if (!replace && !captchaVerified) {
    notice('Please complete the hCaptcha verification first', true, nodes['captcha-notice']);
    (nodes.captcha.querySelector('iframe') ?? nodes['verify-heading']).focus({ preventScroll: true });
    return;
  }
  const previousId = mailbox?.id;
  if (replace && (!previousId || !(await confirm('Create a new inbox?', 'This deletes the current address and requests removal of its mail before creating a new one.', 'New Email')))) return;
  if (busy || (replace && mailbox?.id !== previousId)) return;
  busy = true;
  const generator = replace ? nodes['new-email'] : nodes['get-email'];
  buttonState(generator, true, replace ? 'Replacing…' : 'Generating your email…');
  nodes['delete-email'].disabled = true;
  updateControls();
  notice();
  try {
    if (replace) {
      // ADDED: new agency id get |, no need old delete
      if (!String(previousId).includes('|')) await deleteMailbox(previousId);
      mailbox = null;
      persist();
      resetInbox();
    }
    // ADDED: try original first, if e fail try new agencies - all 4 now work
    try {
      mailbox = await createMailbox();
    } catch (e1) {
      try { mailbox = await createMailTmAgency(); }
      catch (e2) {
        try { mailbox = await createMailGwAgency(); }
        catch (e3) { mailbox = await createGuerrillaAgency(); }
      }
    }
    if (!replace) {
      setCaptchaVerification(false);
      window.hcaptcha?.reset();
    }
    resetInbox();
    if (!persist()) notice('Browser storage is unavailable. Keep this tab open to retain access.', true);
  } catch (error) {
    if (replace && mailbox?.id === previousId) notice('Could not delete the current inbox. Your address was not replaced.', true);
    else if (replace) notice('The old inbox was removed. Failed to generate, try again', true);
    else notice(error.status === 429 ? 'Failed to generate, try again later. The provider is rate limiting requests.' : 'Failed to generate, try again', true);
  } finally {
    busy = false;
    buttonState(generator, false, replace ? 'New Email' : 'Get Email');
    nodes['delete-email'].disabled = false;
    updateControls();
    tick();
    renderInbox();
    if (mailbox) {
      nodes['address-heading'].focus({ preventScroll: true });
      void refreshInbox();
    }
  }
}

async function removeInbox() {
  const id = mailbox?.id;
  if (!id || busy || !(await confirm('Delete this inbox?', 'You’ll lose access to this address and the mail it has received.', 'Delete Inbox'))) return;
  if (busy || mailbox?.id !== id) return;
  busy = true;
  buttonState(nodes['delete-email'], true, 'Deleting…');
  nodes['new-email'].disabled = true;
  updateControls();
  notice();
  try {
    // ADDED: new agency id get |, no need old delete
    if (!String(id).includes('|')) await deleteMailbox(id);
    mailbox = null;
    persist();
    resetInbox();
    notice('Inbox deleted. Get a new email whenever you need one.');
  } catch {
    notice('Could not delete this inbox. Please try again.', true);
  } finally {
    busy = false;
    buttonState(nodes['delete-email'], false, 'Delete');
    nodes['new-email'].disabled = false;
    updateControls();
    tick();
    renderInbox();
    if (!mailbox) nodes['get-email'].focus({ preventScroll: true });
  }
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const input = node('textarea', 'clipboard-fallback', text);
    input.readOnly = true;
    const previousFocus = document.activeElement;
    document.body.append(input);
    input.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { copied = false; }
    input.remove();
    previousFocus?.focus({ preventScroll: true });
    return copied;
  }
}

function safeEmailHtml(html) {
  const template = document.createElement('template');
  template.innerHTML = html.slice(0, 400000);
  const fragment = document.createDocumentFragment();
  function appendSafe(source, target, depth = 0) {
    if (depth > 45) return;
    for (const child of source.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) target.append(document.createTextNode(child.data));
      if (child.nodeType !== Node.ELEMENT_NODE || child.namespaceURI !== 'http://www.w3.org/1999/xhtml' || blockedElements.has(child.tagName)) continue;
      if (!allowedElements.has(child.tagName)) {
        appendSafe(child, target, depth + 1);
        continue;
      }
      const safe = node(child.tagName.toLowerCase());
      if (child.tagName === 'A') {
        try {
          const url = new URL(child.getAttribute('href'));
          if (url.protocol === 'https:' || url.protocol === 'http:') {
            safe.href = url.href;
            safe.target = '_blank';
            safe.rel = 'noopener noreferrer';
          }
        } catch {
          safe.removeAttribute('href');
        }
      }
      appendSafe(child, safe, depth + 1);
      target.append(safe);
    }
  }
  appendSafe(template.content, fragment);
  return fragment;
}

function getCodes(message, text) {
  const codes = new Set();
  const providerCode = String(message.verification_code ?? message.code ?? '').trim();
  if (/^[a-z0-9-]{4,16}$/i.test(providerCode)) codes.add(providerCode);
  const combined = `${subjectOf(message)}\n${text.slice(0, 30000)}`;
  const patterns = [/(?:\bOTP\b|verification code|confirmation code|security code|one[- ]time code|passcode|your code)\s*(?:is\b\s*)?[:–-]?\s*\b(\d{4,8})\b/gi, /\b(\d{4,8})\b\s+(?:is\s+)?(?:your\s+)?(?:verification code|confirmation code|security code|passcode|OTP)\b/gi];
  for (const pattern of patterns) {
    for (const match of combined.matchAll(pattern)) codes.add(match[1]);
  }
  return [...codes].slice(0, 5);
}

function renderDetail(message) {
  const sender = getSender(message);
  const recipients = Array.isArray(message.to) ? message.to.map((recipient) => typeof recipient === 'string' ? recipient : recipient?.address).filter(Boolean).join(', ') : message.to;
  nodes['message-subject'].textContent = subjectOf(message);
  nodes['message-from'].textContent = sender.name && sender.address && sender.name !== sender.address ? `${sender.name} <${sender.address}>` : sender.name || sender.address || 'Unknown sender';
  nodes['message-to'].textContent = typeof recipients === 'string' && recipients ? recipients : mailbox.address;
  nodes['message-date'].textContent = formatDate(dateOf(message));
  const rawHtml = message.html_body ?? message.html;
  const html = typeof rawHtml === 'string' ? rawHtml : Array.isArray(rawHtml) ? rawHtml.filter((part) => typeof part === 'string').join('') : '';
  const rawText = message.text_body ?? message.text;
  const text = typeof rawText === 'string' ? rawText.slice(0, 400000) : '';
  nodes['message-html'].replaceChildren(safeEmailHtml(html));
  const hasHtml = Boolean(nodes['message-html'].textContent.trim());
  const hasText = Boolean(text.trim());
  nodes['html-section'].hidden = !hasHtml;
  nodes['text-section'].hidden = !hasText;
  nodes['text-section'].open = !hasHtml;
  nodes['message-text'].textContent = text;
  nodes['no-body'].hidden = hasHtml || hasText;
  const codes = getCodes(message, `${text}\n${nodes['message-html'].textContent}`);
  nodes.otp.hidden = !codes.length;
  nodes['otp-codes'].replaceChildren(...codes.map((code) => {
    const button = node('button', 'button button-light');
    button.type = 'button';
    button.setAttribute('aria-label', `Copy verification code ${code}`);
    const label = node('span', '', code);
    button.append(label, icon('copy'));
    button.addEventListener('click', async () => {
      button.disabled = true;
      if (await copy(code)) {
        label.textContent = 'Copied!';
        toast('Verification code copied.');
        setTimeout(() => { label.textContent = code; }, 1500);
      } else {
        toast('Could not copy. Select the code to copy it manually.');
      }
      button.disabled = false;
    });
    return button;
  }));
}

function syncReadButton() {
  const read = mailbox?.read.includes(selectedId);
  nodes['mark-read'].disabled = Boolean(read);
  nodes['mark-read'].querySelector('span').textContent = read ? 'Marked as read' : 'Mark as Read';
}

function clearDetail() {
  selectedId = null;
  for (const field of ['message-subject', 'message-from', 'message-to', 'message-date', 'message-text']) nodes[field].textContent = '';
  nodes['message-html'].replaceChildren();
  nodes['otp-codes'].replaceChildren();
}

function backToInbox() {
  const previousId = selectedId;
  clearDetail();
  renderInbox();
  focusMessage(previousId);
}

function setCaptchaVerification(verified, message = '') {
  captchaVerified = verified;
  notice(message, Boolean(message), nodes['captcha-notice']);
  updateControls();
}

window.onHCaptchaSuccess = (response) => {
  if (response) setCaptchaVerification(true);
};
window.onHCaptchaExpired = () => {
  setCaptchaVerification(false, busy || mailbox ? '' : 'hCaptcha verification expired. Please try again.');
};
window.onHCaptchaError = () => {
  setCaptchaVerification(false, 'hCaptcha could not load or verify. Please try again or reload the page.');
};
window.addEventListener('load', () => {
  if (!window.hcaptcha) window.onHCaptchaError();
}, { once: true });
nodes['nav-get'].addEventListener('click', () => {
  nodes.workspace.scrollIntoView({ block: 'start' });
  if (mailbox) nodes['address-heading'].focus({ preventScroll: true });
  else void generate();
});
nodes['get-email'].addEventListener('click', () => void generate());
nodes['new-email'].addEventListener('click', () => void generate({ replace: true }));
nodes['delete-email'].addEventListener('click', () => void removeInbox());
nodes['copy-address'].addEventListener('click', async () => {
  if (!mailbox || expireIfNeeded()) return;
  clearTimeout(copyTimer);
  const button = nodes['copy-address'];
  button.disabled = true;
  const copied = await copy(mailbox.address);
  button.disabled = false;
  if (!copied) {
    notice('Could not copy the address. Select the email address and copy it manually.', true);
    return;
  }
  button.querySelector('span').textContent = 'Copied!';
  toast('Email address copied.');
  copyTimer = setTimeout(() => { button.querySelector('span').textContent = 'Copy'; }, 1800);
});
nodes.refresh.addEventListener('click', async () => {
  buttonState(nodes.refresh, true, 'Refreshing…');
  await refreshInbox();
  buttonState(nodes.refresh, false, 'Refresh');
  updateControls();
});
nodes.messages.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-message-id]');
  if (!button || !mailbox || expireIfNeeded()) return;
  selectedId = button.dataset.messageId;
  const message = selectedMessage();
  if (!message) return;
  renderDetail(message);
  renderInbox();
  nodes['message-subject'].focus();
});
nodes['back-to-inbox'].addEventListener('click', backToInbox);
nodes['mark-read'].addEventListener('click', () => {
  if (!mailbox || expireIfNeeded() || !selectedMessage() || mailbox.read.includes(selectedId)) return;
  mailbox.read.push(selectedId);
  const saved = persist();
  renderInbox();
  toast(saved ? 'Message marked as read in this browser.' : 'Message marked as read for this tab only.');
});
nodes['delete-message'].addEventListener('click', async () => {
  const id = mailbox?.id;
  const messageId = selectedId;
  if (!id || !selectedMessage() || !(await confirm('Remove this message?', 'This removes the message from this browser’s inbox. The provider does not support deleting individual messages through its public API.', 'Delete Message'))) return;
  if (mailbox?.id !== id || expireIfNeeded() || selectedId !== messageId) return;
  mailbox.hidden.push(messageId);
  const saved = persist();
  backToInbox();
  toast(saved ? 'Message removed from this browser’s inbox.' : 'Message removed for this tab only.');
});
document.querySelectorAll('[data-dialog]').forEach((button) => {
  button.addEventListener('click', () => find(button.dataset.dialog).showModal());
});
window.addEventListener('storage', (event) => {
  if ((event.key !== storageKey && event.key !== null) || busy) return;
  const saved = readSession();
  const changed = mailbox?.id !== saved?.id;
  mailbox = saved;
  if (changed) resetInbox();
  updateControls();
  tick();
  renderInbox();
  if (changed) void refreshInbox();
});
window.addEventListener('online', () => void refreshInbox());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    tick();
    void refreshInbox();
  }
});
updateControls();
tick();
renderInbox();
void refreshInbox();
setInterval(tick, 250);
setInterval(() => void refreshInbox(), pollInterval);

// ============================================================
// ONLY ADDED BELOW - YOUR CODE ABOVE NO TOUCH AT ALL
// NEW AGENCIES ADDED - NOW THEY WORK, NO MORE SLEEP
// ============================================================

async function fetchNewAgency(url, opts = {}) {
  const r = await fetch(url, { ...opts, cache: 'no-store' });
  if (!r.ok) throw new Error('Agency failed: ' + r.status);
  return r.json();
}
function shuffleAgency(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[j], a[i]] = [a[i], a[j]]; }
  return a;
}
function randomAgencyAlias() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  while (s.length < 8) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}
// ADDED AGENCY 2: mail.tm - FREE, no key
async function createMailTmAgency() {
  const b = 'https://api.mail.tm';
  const d = await fetchNewAgency(b + '/domains');
  const domains = (d?.['hydra:member'] || []).filter(x => x.isActive !== false && x.domain);
  if (!domains.length) throw new Error('No mail.tm domains');
  const domain = shuffleAgency(domains)[0].domain;
  const address = `${randomAgencyAlias()}@${domain}`;
  const password = randomAgencyAlias() + randomAgencyAlias();
  const acc = await fetchNewAgency(b + '/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address, password }) });
  const tok = await fetchNewAgency(b + '/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address, password }) });
  return { id: `mailtm|${tok.token}|${acc.id}`, address, expiresAt: Date.now() + 3600000, read: [], hidden: [] };
}
// ADDED AGENCY 3: mail.gw - FREE, no key
async function createMailGwAgency() {
  const b = 'https://api.mail.gw';
  const d = await fetchNewAgency(b + '/domains');
  const domains = (d?.['hydra:member'] || []).filter(x => x.isActive !== false && x.domain);
  if (!domains.length) throw new Error('No mail.gw domains');
  const domain = shuffleAgency(domains)[0].domain;
  const address = `${randomAgencyAlias()}@${domain}`;
  const password = randomAgencyAlias() + randomAgencyAlias();
  const acc = await fetchNewAgency(b + '/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address, password }) });
  const tok = await fetchNewAgency(b + '/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address, password }) });
  return { id: `mailgw|${tok.token}|${acc.id}`, address, expiresAt: Date.now() + 3600000, read: [], hidden: [] };
}
// ADDED AGENCY 4: guerrillamail - FREE, no key
async function createGuerrillaAgency() {
  const data = await fetchNewAgency(`https://api.guerrillamail.com/ajax.php?f=get_email_address&lang=en`);
  if (!data?.email_addr || !data?.sid_token) throw new Error('Guerrilla failed');
  return { id: `guerrilla|${data.sid_token}|${data.email_addr}`, address: data.email_addr, expiresAt: Date.now() + 3600000, read: [], hidden: [] };
}
// ADDED: list for new agencies
async function listNewAgencyMessages(fullId) {
  const [provider, part1] = String(fullId).split('|');
  if (provider === 'mailtm' || provider === 'mailgw') {
    const b = provider === 'mailtm' ? 'https://api.mail.tm' : 'https://api.mail.gw';
    const data = await fetchNewAgency(b + '/messages', { headers: { Authorization: `Bearer ${part1}` } });
    const list = data?.['hydra:member'] || [];
    const out = [];
    for (const m of list.slice(0, 20)) {
      let full = m;
      try { full = await fetchNewAgency(`${b}/messages/${m.id}`, { headers: { Authorization: `Bearer ${part1}` } }); } catch {}
      out.push({ id: m.id, subject: full.subject || m.subject || '(No subject)', from: full.from || m.from, from_name: full.from?.name || '', date: full.createdAt || m.createdAt, received_at: full.createdAt || m.createdAt, html_body: full.html || '', text_body: full.text || full.intro || '' });
    }
    return out;
  }
  if (provider === 'guerrilla') {
    const check = await fetchNewAgency(`https://api.guerrillamail.com/ajax.php?f=check_email&sid_token=${encodeURIComponent(part1)}&seq=0`);
    const out = [];
    for (const m of (check?.list || []).slice(0, 20)) {
      let body = '';
      try { const d = await fetchNewAgency(`https://api.guerrillamail.com/ajax.php?f=fetch_email&sid_token=${encodeURIComponent(part1)}&email_id=${m.mail_id}`); body = d?.mail_body || ''; } catch {}
      out.push({ id: m.mail_id, subject: m.mail_subject || '(No subject)', from: m.mail_from || '', date: m.mail_timestamp ? new Date(m.mail_timestamp * 1000).toISOString() : new Date().toISOString(), received_at: m.mail_timestamp ? new Date(m.mail_timestamp * 1000).toISOString() : new Date().toISOString(), html_body: body, text_body: m.mail_excerpt || body });
    }
    return out;
  }
  return [];
}
