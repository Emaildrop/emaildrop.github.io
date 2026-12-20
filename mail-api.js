const base = 'https://temp-mail.agency/api/v1';
const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';

export class MailError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'MailError';
    this.status = status;
  }
}

async function request(path, { method = 'GET', payload } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!response.ok) throw new MailError('The mail provider rejected the request.', response.status);
    if (response.status === 204) return null;
    return await response.json();
  } catch (error) {
    if (error instanceof MailError) throw error;
    throw new MailError('Could not contact the mail provider. Check your connection and try again.');
  } finally {
    clearTimeout(timeout);
  }
}

function randomAlias() {
  let alias = '';
  while (alias.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(12))) {
      if (byte < 252) alias += alphabet[byte % alphabet.length];
      if (alias.length === 8) break;
    }
  }
  return alias;
}

function shuffle(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[j], arr[i]] = [arr[i], arr[j]];
  }
  return arr;
}

async function firstDomain() {
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      const data = await request('/domains');
      // .COM ONLY - no .org.uk, no .edu.pl
      const comOnly = (data?.domains || []).filter((entry) =>
        entry && entry.domain && entry.id && entry.provider &&
        entry.domain.endsWith('.com')
      );
      if (!comOnly.length) throw new MailError('No active domains are available.');
      const shuffled = shuffle(comOnly);
      return shuffled[0];
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 550 * (2 ** attempt)));
    }
  }
}

export async function createMailbox() {
  const domain = await firstDomain();
  const data = await request('/inboxes', {
    method: 'POST',
    payload: { provider: domain.provider, domain_id: domain.id, alias: randomAlias(), ttl: '1h' },
  });
  const expiresAt = Date.parse(data?.expires_at);
  if (typeof data?.inbox_id !== 'string' || typeof data?.address !== 'string' || !data.address.includes('@') || !Number.isFinite(expiresAt)) {
    throw new MailError('The provider did not return a usable inbox.');
  }
  return { id: data.inbox_id, address: data.address, expiresAt, read: [], hidden: [] };
}

function mailboxPath(id) {
  return `/inboxes/${encodeURIComponent(id)}`;
}

export async function deleteMailbox(id) {
  try {
    const data = await request(mailboxPath(id), { method: 'DELETE' });
    if (data !== null && data?.deleted !== true) throw new MailError('The mail provider did not confirm deletion.');
  } catch (error) {
    if (error.status !== 404 && error.status !== 410) throw error;
  }
}

export async function listMessages(id) {
  const data = await request(`${mailboxPath(id)}/messages`);
  if (!Array.isArray(data?.messages)) throw new MailError('The mail provider did not return a message list.');
  return data.messages.filter((message) => message && ['string', 'number'].includes(typeof message.id));
}