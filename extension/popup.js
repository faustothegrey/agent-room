import { boardUrl } from './attention.js';

const list = document.querySelector('#items');
const status = document.querySelector('#status');
const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

async function request(message) {
  const { value, error } = await chrome.runtime.sendMessage(message);
  if (error) throw new Error(error);
  return value;
}

function renderItem(item, { address, server }) {
  const row = document.createElement('li');
  const link = document.createElement('a');
  link.className = 'item-link';
  link.href = boardUrl(address, item.board.url);
  link.target = '_blank';
  const location = document.createElement('strong');
  location.textContent = `${item.room.title} · ${item.board.title}`;
  const text = document.createElement('span');
  text.textContent = item.text;
  const time = document.createElement('time');
  time.dateTime = item.at;
  const date = new Date(item.at);
  time.textContent = (item.kind.startsWith('scheduled-') ? 'Started ' : '') + timeFormat.format(date);
  link.append(location, text, time);
  link.addEventListener('click', async (event) => {
    event.preventDefault();
    try {
      await request({ type: 'open', address, path: item.board.url });
      window.close();
    } catch {
      status.textContent = 'Could not open this board.';
    }
  });

  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.textContent = 'Dismiss';
  dismiss.setAttribute('aria-label', `Dismiss ${item.text}`);
  dismiss.addEventListener('click', async () => {
    dismiss.disabled = true;
    try {
      await request({ type: 'dismiss', address, server, id: item.id });
      const next = row.nextElementSibling ?? row.previousElementSibling;
      row.remove();
      if (next) next.querySelector('button').focus();
      else {
        status.textContent = 'Nothing needs your attention.';
        document.querySelector('#settings').focus();
      }
    } catch {
      status.textContent = 'Could not dismiss this item.';
      dismiss.disabled = false;
    }
  });
  row.append(link, dismiss);
  return row;
}

try {
  const snapshot = await request({ type: 'popup' });
  if (!snapshot.available) status.textContent = 'agent-room unavailable';
  else {
    list.replaceChildren(...snapshot.items.map((item) => renderItem(item, snapshot)));
    status.textContent = snapshot.items.length ? '' : 'Nothing needs your attention.';
  }
} catch {
  status.textContent = 'agent-room unavailable';
}
