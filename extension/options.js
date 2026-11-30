import { DEFAULT_SETTINGS, KINDS, hostPattern, modeFor, serverOrigin } from './attention.js';

const form = document.querySelector('form');
const address = document.querySelector('#address');
const kinds = document.querySelector('#kinds');
const save = form.querySelector('button');
const status = document.querySelector('#status');
const choices = { sticky: 'Sticky', clearable: 'Clearable', none: 'None' };
const localHosts = ['http://127.0.0.1/*', 'http://localhost/*'];
const { settings = DEFAULT_SETTINGS } = await chrome.storage.local.get('settings');
let grantedHost = hostPattern(settings.address);

address.value = settings.address;
for (const [id, { label }] of Object.entries(KINDS)) {
  const row = document.createElement('label');
  row.textContent = label;
  const select = document.createElement('select');
  select.name = id;
  for (const [value, title] of Object.entries(choices)) select.add(new Option(title, value));
  select.value = modeFor(id, settings.modes);
  row.append(select);
  kinds.append(row);
}
save.disabled = false;

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  status.textContent = '';
  let origin;
  try {
    origin = serverOrigin(address.value);
  } catch {
    status.textContent = 'Enter an HTTP or HTTPS server address, including its port if needed.';
    address.focus();
    return;
  }
  const host = hostPattern(origin);
  const modes = Object.fromEntries([...kinds.querySelectorAll('select')].map(({ name, value }) => [name, value]));
  save.disabled = true;
  try {
    // Request during the submit gesture, before yielding to another Chrome API.
    if (!localHosts.includes(host) && !await chrome.permissions.request({ origins: [host] })) {
      status.textContent = 'Chrome needs access to this host to poll the server.';
      return;
    }
    await chrome.storage.local.set({ settings: { address: origin, modes } });
    const previousHost = grantedHost;
    grantedHost = host;
    address.value = origin;
    status.textContent = 'Settings saved.';
    if (previousHost !== host && !localHosts.includes(previousHost)) {
      await chrome.permissions.remove({ origins: [previousHost] });
    }
  } catch {
    status.textContent = 'Could not finish saving settings.';
  } finally {
    save.disabled = false;
  }
});
