// Choose, show, check and encode the files attached to a message.
import { useRef } from 'react';

const ATTACH_LIMIT = 25 * 1024 * 1024, ATTACH_TOTAL = 250 * 1024 * 1024;
const sizeText = (n: number) => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
const base64 = (file: File) => new Promise<string>((ok, fail) => {
  const reader = new FileReader();
  reader.onload = () => { const value = String(reader.result); ok(value.slice(value.indexOf(',') + 1)); };
  reader.onerror = () => fail(reader.error || new Error(`could not read ${file.name}`));
  reader.readAsDataURL(file);
});

export const encodeAttachments = (files: File[]) =>
  Promise.all(files.map(async (file) => ({ name: file.name, data: await base64(file) })));

export function attachmentError(files: File[]) {
  const tooBig = files.find((file) => file.size > ATTACH_LIMIT);
  if (tooBig) return `${tooBig.name} is over 25 MB.`;
  if (files.reduce((total, file) => total + file.size, 0) > ATTACH_TOTAL) return 'Over 250 MB at once: attach fewer files per message.';
}

export function AttachButton({ setFiles, sending, disabled, compact = false }: {
  setFiles: (update: (previous: File[]) => File[]) => void;
  sending: boolean;
  disabled: boolean;
  compact?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <button type="button" className={compact ? 'attach phone-attach' : 'attach'} aria-label={compact ? 'Attach files' : undefined} title="Attach files to your next message: saved into the files/ folder when you send it (25 MB at most each)" disabled={sending || disabled} onClick={() => input.current?.click()}>{compact ? '📎' : '📎 Attach'}</button>
    <input ref={input} type="file" aria-label="Attach files" multiple hidden onChange={(event) => {
      const chosen = Array.from(event.target.files ?? []);
      setFiles((previous) => [...previous, ...chosen]);
      event.target.value = '';
    }} />
  </>;
}

export function AttachmentChips({ files, setFiles, sending }: {
  files: File[];
  setFiles: (update: (previous: File[]) => File[]) => void;
  sending: boolean;
}) {
  return <>
    {files.map((file, index) => <span className="chip" key={index}>{file.name} · {sizeText(file.size)} <button type="button" title="Remove this attachment" aria-label={`Remove ${file.name}`} disabled={sending} onClick={() => setFiles((previous) => previous.filter((_, i) => i !== index))}>✕</button></span>)}
    {sending && files.length > 0 && <span>Saving the attachments…</span>}
  </>;
}

export function AttachmentPicker({ files, setFiles, sending, disabled }: {
  files: File[];
  setFiles: (update: (previous: File[]) => File[]) => void;
  sending: boolean;
  disabled: boolean;
}) {
  return <>
    <AttachButton setFiles={setFiles} sending={sending} disabled={disabled} />
    <AttachmentChips files={files} setFiles={setFiles} sending={sending} />
  </>;
}
