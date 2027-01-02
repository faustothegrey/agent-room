/// <reference types="vite/client" />
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import './legacy.css';
import './layout.css';
import { ChatList, type ChatMemory } from './ChatList';
import { WorkerInfoLine, shownWorkerInfo } from './WorkerInfoLine';
import { RoomZones } from './RoomZones';
import { FailedAgents, SettingsPanel } from './Settings';
import { TerminalPane } from './Terminal';
import { InstructionsPanel, ProvidersPanel, SchedulePanel } from './Services';
import { providerHealth } from './RoomZones';
import { Notes, NOTES_DRAFT_KEY, type NoteDraft, type NotesApi } from './Notes';
import { Office, computePassedAgents } from './Office';
import { createVoiceAnnouncer, isSpeechSupported, VOICE_ENABLED_KEY, type VoiceAnnouncer } from './voiceAnnouncements';
import { BoardList, boardCreationTooltip, removeFromBoardOrder } from './BoardList';
import { boardRowStatus, boardRowStatusInput, type RowState } from './boardRowStatus';
import { BoardQueue } from './BoardQueue';
import { AttachButton, AttachmentChips, AttachmentPicker, attachmentError, encodeAttachments } from './Attachments';
import { VoiceInputButton, insertTranscript } from './VoiceInputButton';
import type { BoardKind, BoardTrail, CancelReturnRequest, ContinuedFromInfo, FinderRequest, PrimaryRoomRequest, PromptTestRequest, QueueData, QueuedBoard, QueueRequest, ScheduleRequest, NoteRequest, AgentEnabledRequest, SettingsSaveRequest, Gauge, Monitor, NewRoomRequest, PairRequest, QuotaAt, ReceivedLine, Replica, TrailEntry, ViewedLine, ViewReply, ViewRequest, WaitingReturnInfo, AgentSettings, BoardActionRequest, CliSession, CatchUpReply, DiscardPreview, DiscardReply, FileDetailsResponse, FilesResponse, HighlightMessage, MergePreview, MergeReply, MessageView, Peek, PointMessage, RetryRequest, Room, SayRequest, ScreenEvent, SettingsReply, ShowRequest, StopWorkerRequest, VisibilityMessage, VisibilityQueryMessage, WorkerInfo, WorkerInfoRequest, WorkerMessage, WorkRequest } from '../../src/contract';

type Props = { version: string | undefined; refresh: () => void; navigate?: (url: string) => void };
const SNAP_SIZE = 80;
const BOARD_CREATION_ACTIONS: readonly [kind: BoardKind, command: string, label: string][] = [
  ['sprint', '/new', 'New sprint'],
  ['workbench', '/workbench', 'New workbench'],
  ['analysis', '/analysis', 'New analysis'],
  ['research', '/research', 'New research'],
  ['brainstorm', '/brainstorm', 'New brainstorm'],
];
const AUTO_DEV_FINISHED_MS = 10_000;
const HEADER_BOARD_STATES: ReadonlySet<RowState> = new Set(['finished', 'work ready', 'ready for auto dev', 'waiting for input']);
const WORKER_TARGET_KEY = 'agent-room:worker-target';
const HEADER_COLLAPSED_KEY = 'agent-room:header-collapsed';
function isPhoneViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') return window.matchMedia('(max-width: 600px)').matches;
  return window.innerWidth <= 600;
}
function initialHeaderCollapsed(): boolean {
  try {
    const saved = localStorage.getItem(HEADER_COLLAPSED_KEY);
    if (saved === '1') return true;
    if (saved === '0') return false;
  } catch {}
  return isPhoneViewport();
}
function Splitter({ id, label, horizontal = false, dividerRef, onStart, onMove, onEnd, onKeyDown }: {
  id: string; label: string; horizontal?: boolean; dividerRef?: React.Ref<HTMLDivElement>;
  onStart: () => void; onMove: (x: number, y: number) => void; onEnd: (x: number, y: number) => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
}) {
  const [dragging, setDragging] = useState(false);
  return <div ref={dividerRef} id={id} className={'next-divider' + (dragging ? ' dragging' : '')} role="separator" tabIndex={0} aria-label={label} aria-orientation={horizontal ? 'horizontal' : 'vertical'} title="Drag to resize"
    onKeyDown={onKeyDown}
    onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); setDragging(true); onStart(); }}
    onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) onMove(event.clientX, event.clientY); }}
    onPointerUp={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; onEnd(event.clientX, event.clientY); event.currentTarget.releasePointerCapture(event.pointerId); setDragging(false); }}
    onPointerCancel={(event) => { onEnd(event.clientX, event.clientY); setDragging(false); }}><span aria-hidden="true">⋮</span></div>;
}
type StatusLine = { id: number; text: string; error: boolean };
type Failure = { agent: string; error: string; time: string; earlier: number };
type Layout = { stacked: boolean; sideClosed: boolean; left: number | null; top: number | null };
type BoardDialog = { kind: 'merge'; keepOpen?: boolean; name: string; preview: MergePreview; changed: boolean; error?: string } | { kind: 'discard'; name: string; preview: DiscardPreview; changed: boolean; error?: string } | { kind: 'catchup'; name: string; target: string; behind: number; message: string; changed: boolean; error?: string };
type Service = 'providers' | 'instructions' | 'schedule' | 'notes' | 'terminal' | 'office';
const SERVICES: Record<Service, string> = { providers: 'Providers', instructions: 'Instructions', schedule: 'Schedule', notes: 'My notes', terminal: 'Terminal', office: 'Office' };
const BOARD_ICONS = new Map<string, { icon: string; label: string }>([
  ['sprint', { icon: '🏃', label: 'Sprint' }],
  ['workbench', { icon: '🔧', label: 'Workbench' }],
  ['analysis', { icon: '📊', label: 'Analysis' }],
  ['research', { icon: '🔬', label: 'Research' }],
  ['brainstorm', { icon: '💡', label: 'Brainstorm' }],
  ['porch', { icon: '🪑', label: 'The Porch' }],
]);
const layoutKey = (folder: string, board: string) => 'agent-room:board-layout:' + JSON.stringify([folder, board]);
const boardName = (path: string | null | undefined) => path?.replace(/\/+$/, '').split('/').at(-1) || null;
function initialLayout(): Layout {
  try { return { stacked: localStorage.getItem('agent-room:split-orient') === 'stacked', sideClosed: localStorage.getItem('agent-room:side-closed') === '1', left: Number(localStorage.getItem('agent-room:left')) || null, top: Number(localStorage.getItem('agent-room:top')) || null }; }
  catch { return { stacked: false, sideClosed: false, left: null, top: null }; }
}
function readLayout(folder: string, board: string): Layout | null {
  try {
    const value = JSON.parse(localStorage.getItem(layoutKey(folder, board)) || 'null');
    if (!value || typeof value !== 'object') return null;
    const size = (v: unknown) => typeof v === 'number' && v > 0 ? Math.round(v) : null;
    return { stacked: !!value.stacked, sideClosed: !!value.sideClosed, left: size(value.left), top: size(value.top) };
  } catch { return null; }
}
// Focus mode floating panel: position/size, moved by the header bar and resized by a corner
// handle, kept inside the viewport and remembered in localStorage (focus mode only).
const FOCUS_PANEL_KEY = 'agent-room:focus-panel';
const FOCUS_PANEL_MIN_W = 260, FOCUS_PANEL_MIN_H = 180;
const FOCUS_PANEL_DEFAULT_W = 440, FOCUS_PANEL_DEFAULT_H = 560;
const FOCUS_PANEL_MARGIN = 16, FOCUS_PANEL_TOP = 50; // 34px focus bar + margin, so the panel sits below it
type FocusPanel = { x: number; y: number; w: number; h: number };
function clampFocusPanel(fp: FocusPanel): FocusPanel {
  const vw = window.innerWidth, vh = window.innerHeight;
  const maxW = Math.max(FOCUS_PANEL_MARGIN, vw - 2 * FOCUS_PANEL_MARGIN);
  const maxH = Math.max(FOCUS_PANEL_MARGIN, vh - FOCUS_PANEL_TOP - FOCUS_PANEL_MARGIN);
  const w = Math.round(Math.min(maxW, Math.max(Math.min(FOCUS_PANEL_MIN_W, maxW), fp.w)));
  const h = Math.round(Math.min(maxH, Math.max(Math.min(FOCUS_PANEL_MIN_H, maxH), fp.h)));
  const maxX = Math.max(FOCUS_PANEL_MARGIN, vw - w - FOCUS_PANEL_MARGIN), minX = Math.min(FOCUS_PANEL_MARGIN, maxX);
  const maxY = Math.max(FOCUS_PANEL_TOP, vh - h - FOCUS_PANEL_MARGIN), minY = Math.min(FOCUS_PANEL_TOP, maxY);
  return { x: Math.round(Math.min(Math.max(minX, fp.x), maxX)), y: Math.round(Math.min(Math.max(minY, fp.y), maxY)), w, h };
}
// Resize from the top-right handle: keep the bottom-left corner (left, bottom) fixed while the
// right/top edges follow the pointer, and clamp the size so the anchored corner never moves.
function clampFocusResize(start: FocusPanel, dx: number, dy: number): FocusPanel {
  const vw = window.innerWidth;
  const left = start.x, bottom = start.y + start.h;
  const maxW = vw - FOCUS_PANEL_MARGIN - left, minW = Math.min(FOCUS_PANEL_MIN_W, maxW);
  const w = Math.round(Math.min(maxW, Math.max(minW, start.w + dx)));
  const maxH = bottom - FOCUS_PANEL_TOP, minH = Math.min(FOCUS_PANEL_MIN_H, maxH);
  const h = Math.round(Math.min(maxH, Math.max(minH, start.h - dy)));
  return { x: left, y: bottom - h, w, h };
}
function focusPanelDefaults(): FocusPanel {
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
  return clampFocusPanel({ x: FOCUS_PANEL_MARGIN, y: vh - FOCUS_PANEL_DEFAULT_H - FOCUS_PANEL_MARGIN, w: FOCUS_PANEL_DEFAULT_W, h: FOCUS_PANEL_DEFAULT_H });
}
function readFocusPanel(): FocusPanel {
  try {
    const v = JSON.parse(localStorage.getItem(FOCUS_PANEL_KEY) || 'null') as Record<string, unknown> | null;
    if (v && typeof v === 'object' && [v.x, v.y, v.w, v.h].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return clampFocusPanel({ x: v.x as number, y: v.y as number, w: v.w as number, h: v.h as number });
    }
  } catch {}
  return focusPanelDefaults();
}
type PreviewTarget = { url: string; origin: string; host: string; initialRoute: string };
type BrowserCaptureTrack = MediaStreamTrack & { cropTo?: (target: unknown) => Promise<void> };
type CropTargetApi = { fromElement: (element: Element) => Promise<unknown> };
type ImageCaptureCtor = new (track: MediaStreamTrack) => { grabFrame: () => Promise<ImageBitmap> };
export function computePreviewCrop(
  rect: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
  frameWidth: number,
  frameHeight: number,
) {
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const scaleX = frameWidth / vw;
  const scaleY = frameHeight / vh;
  const elemX = Math.max(0, Math.min(frameWidth, rect.x * scaleX));
  const elemY = Math.max(0, Math.min(frameHeight, rect.y * scaleY));
  const elemR = Math.max(elemX, Math.min(frameWidth, (rect.x + rect.width) * scaleX));
  const elemB = Math.max(elemY, Math.min(frameHeight, (rect.y + rect.height) * scaleY));
  const elemW = Math.max(1, elemR - elemX);
  const elemH = Math.max(1, elemB - elemY);

  const padX = Math.round(80 * scaleX);
  const padY = Math.round(80 * scaleY);
  const minW = Math.min(frameWidth, Math.round(320 * scaleX));
  const minH = Math.min(frameHeight, Math.round(200 * scaleY));

  let cropX = Math.max(0, Math.floor(elemX - padX));
  let cropY = Math.max(0, Math.floor(elemY - padY));
  let cropR = Math.min(frameWidth, Math.ceil(elemR + padX));
  let cropB = Math.min(frameHeight, Math.ceil(elemB + padY));

  if (cropR - cropX < minW) {
    const center = (elemX + elemR) / 2;
    cropX = Math.max(0, Math.min(frameWidth - minW, Math.floor(center - minW / 2)));
    cropR = Math.min(frameWidth, cropX + minW);
  }
  if (cropB - cropY < minH) {
    const center = (elemY + elemB) / 2;
    cropY = Math.max(0, Math.min(frameHeight - minH, Math.floor(center - minH / 2)));
    cropB = Math.min(frameHeight, cropY + minH);
  }

  return {
    cropX,
    cropY,
    cropW: Math.max(1, cropR - cropX),
    cropH: Math.max(1, cropB - cropY),
    highlightX: elemX - cropX,
    highlightY: elemY - cropY,
    highlightW: elemW,
    highlightH: elemH,
    lineWidth: Math.max(2, Math.round(2.5 * Math.max(scaleX, scaleY))),
  };
}
function normalizePreviewUrl(raw: string): PreviewTarget | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: 'Enter a local app address, such as http://localhost:3000.' };
  const hasExplicitScheme = /^https?:\/\//i.test(trimmed) || trimmed.includes('://') || /^(?:javascript|data|vbscript|about|blob|file):/i.test(trimmed);
  const candidate = hasExplicitScheme ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { error: 'Only http:// and https:// addresses can be previewed.' };
    return { url: parsed.href, origin: parsed.origin, host: parsed.host, initialRoute: (parsed.pathname || '/') + parsed.search + parsed.hash };
  } catch {
    return { error: 'That does not look like a valid address.' };
  }
}
const previewUrlKey = (folder: string) => 'agent-room:preview-url:' + folder;

// Match the legacy page's file linking rules without modifying existing links or preformatted code.
function linkFiles(html: string, files: string[], active: string | null) {
  const container = document.createElement('div'); container.innerHTML = html;
  const nodes: Text[] = [], found: string[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => node.parentElement?.closest('a, pre, .who') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const parts = (node.textContent ?? '').split(/([\w~+-][\w~+./-]*\.[A-Za-z0-9]{1,6})/);
    if (parts.length < 2) continue;
    const fragment = document.createDocumentFragment(); let changed = false;
    parts.forEach((part, index) => {
      const word = part.replace(/^\.\//, '');
      const file = index % 2 ? (files.includes(word) ? word : active && files.includes(`${active}/${word}`) ? `${active}/${word}` : null) : null;
      if (!file) { fragment.append(part); return; }
      const link = document.createElement('a'); link.href = '#'; link.className = 'mention'; link.textContent = part;
      link.title = `Show ${file} in Document`; link.dataset.file = file; fragment.append(link);
      if (!found.includes(file)) found.push(file); changed = true;
    });
    if (changed) node.replaceWith(fragment);
  }
  return { html: container.innerHTML, found };
}
function autoOfferHtml(html: string, offer: { text?: string; error?: string }, max: number) {
  const container = document.createElement('div'); container.innerHTML = html;
  const box = document.createElement('div'); box.className = 'autodev-offer';
  if (offer.text) {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Start auto dev'; button.dataset.autoDev = 'start';
    box.append(button, document.createTextNode(`Sends this instruction as cycle 1 of up to ${max}.`));
  } else { const text = document.createElement('span'); text.textContent = `Auto dev can’t send this instruction: ${offer.error}.`; box.append(text); }
  const after = [...container.children].find((child) => /^(Later|Outcome:)/.test(child.textContent?.trim() ?? ''));
  container.insertBefore(box, after ?? null); return container.innerHTML;
}
const displayTitle = (name: string | undefined, title: string | undefined) => {
  const saved = typeof title === 'string' ? title.trim() : '';
  return saved && saved !== name ? saved : (name ?? '').replace(/^[0-9]{4}-[0-9]{2}-[0-9]{2}-/, '').replace(/-/g, ' ');
};
const binary = /\.(icns|ico|bmp|tiff?|heic|avif|zip|tar|gz|tgz|bz2|xz|7z|rar|zst|dmg|pkg|iso|bin|exe|dll|so|dylib|a|o|wasm|woff2?|ttf|otf|eot|mp3|wav|ogg|flac|m4a|aac|mp4|mov|webm|avi|mkv|sqlite3?|db|pyc|class|jar)$/i;
const inBoard = (file: string) => { const p = file.split('/'); return (p[0] === 'porch' && p.length > 1) || (p[0] === 'discussions' || p[0] === 'brainstorms') && (/^\d{4}-\d{2}-\d{2}-/.test(p[1] || '') || p[1] === 'archive' || p[1] === 'deferred'); };
function FileTree({ files, prefix, doc, unviewable, expanded, toggle, choose, openFolder }: { files: string[]; prefix: string; doc: string | null; unviewable: string[]; expanded: Set<string>; toggle: (path: string, open: boolean) => void; choose: (path: string) => void; openFolder?: (path: string) => void }) {
  const folders = [...new Set(files.filter((f) => f.includes('/')).map((f) => f.split('/')[0]))].sort();
  const entries = files.filter((f) => !f.includes('/')).sort();
  const buttons = entries.map((name) => {
    const file = prefix ? `${prefix}/${name}` : name, disabled = unviewable.includes(file) || binary.test(file);
    return <button key={file} className={'entry file' + (disabled ? ' unviewable' : file === doc ? ' shown' : '')} aria-current={!disabled && file === doc ? 'true' : undefined} disabled={disabled} title={disabled ? "can't be shown here" : undefined} onClick={() => choose(file)}>{name}{disabled ? " · can't be shown here" : ''}</button>;
  });
  return <>{folders.map((folder) => { const path = prefix ? `${prefix}/${folder}` : folder; return <details key={path} className="inline-folder" open={expanded.has(path)} onToggle={(event) => toggle(path, event.currentTarget.open)}><summary>{folder}/{openFolder && <button type="button" className="folder-finder" aria-label={`Open ${folder} in Finder`} title={`Open ${folder}/ in Finder`} onClick={(event) => { event.preventDefault(); event.stopPropagation(); openFolder(path); }}><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5L7 9M12.5 9.5v4h-10v-10h4" /></svg></button>}</summary><FileTree files={files.filter((f) => f.startsWith(folder + '/')).map((f) => f.slice(folder.length + 1))} prefix={path} doc={doc} unviewable={unviewable} expanded={expanded} toggle={toggle} choose={choose} openFolder={openFolder} /></details>; })}{entries.length > 10 ? <div className="file-columns">{buttons}</div> : buttons}{!folders.length && !entries.length && <span>No files yet.</span>}</>;
}

function captureClues(element: Element): string {
  const parts: string[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const parent = walker.currentNode.parentElement;
    if (!parent || parent.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) continue;
    let visible = true;
    for (let node: Element | null = parent; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') { visible = false; break; }
    }
    if (visible) parts.push(walker.currentNode.textContent ?? '');
  }
  const text = parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  const describe = (el: Element) => el.tagName.toLowerCase() + [...el.classList].map((c) => '.' + c).join('');
  const path: string[] = [];
  for (let node: Element | null = element.parentElement; node && path.length < 4; node = node.parentElement) path.push(describe(node));
  const rect = element.getBoundingClientRect();
  return `Element: ${describe(element)}\nText: ${text || '(none)'}\naria-label: ${element.getAttribute('aria-label') ?? '(none)'}\nTitle: ${element.getAttribute('title') ?? '(none)'}\nPosition: x=${Math.round(rect.x)}, y=${Math.round(rect.y)}; size: ${Math.round(rect.width)} × ${Math.round(rect.height)} px\nAncestors: ${path.join(' ← ') || '(none)'}`;
}

const navigatePage = (url: string) => window.location.assign(url);
export function App({ version, refresh, navigate = navigatePage }: Props) {
  const [capturing, setCapturing] = useState(false);
  const [captures, setCaptures] = useState<{ id: number; clue: string }[]>([]);
  const nextCaptureId = useRef(0);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const [outline, setOutline] = useState<DOMRect | null>(null);
  const focusWorker = useRef(false);
  const [room, setRoom] = useState<Room | null>(null);
  const [workerInfo, setWorkerInfo] = useState<WorkerInfo | null>(null);
  const [autoDevFinishedNotice, setAutoDevFinishedNotice] = useState(false);
  const autoDevFinishedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [boardDialog, setBoardDialog] = useState<BoardDialog | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const dialogElement = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogElement.current;
    if (!boardDialog || !dialog || dialog.open) return;
    if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
  }, [!!boardDialog]);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [workerMessages, setWorkerMessages] = useState<WorkerMessage[]>([]);
  const [workInput, setWorkInput] = useState(false);
  // The Worker box's draft is kept across a refresh too, as refreshPage keeps both boxes on /__room.
  const [workText, setWorkText] = useState(() => { try { const saved = sessionStorage.getItem('next-work-draft') ?? ''; sessionStorage.removeItem('next-work-draft'); return saved; } catch { return ''; } });
  const pendingWorkerTarget = useRef<{ path: string; replyId: string | null } | null>(null);
  if (pendingWorkerTarget.current === null) {
    try {
      const raw = sessionStorage.getItem(WORKER_TARGET_KEY);
      if (raw) {
        sessionStorage.removeItem(WORKER_TARGET_KEY);
        const parsed = JSON.parse(raw) as { path?: unknown; replyId?: unknown };
        if (typeof parsed?.path === 'string' && parsed.path) {
          pendingWorkerTarget.current = { path: parsed.path, replyId: typeof parsed.replyId === 'string' && parsed.replyId ? parsed.replyId : null };
        }
      }
    } catch {}
  }
  const workDraft = useRef(workText); workDraft.current = workText;
  const [workerHint, setWorkerHint] = useState(true);
  const [chatReset, setChatReset] = useState(0);
  const [working, setWorking] = useState<string | null>(null);
  const [stopArmed, setStopArmed] = useState<{ after: boolean; now: boolean }>({ after: false, now: false });
  const stopTimers = useRef<Partial<Record<'after' | 'now', ReturnType<typeof setTimeout>>>>({});
  useEffect(() => () => { for (const timer of Object.values(stopTimers.current)) clearTimeout(timer); }, []);
  const [retryBusy, setRetryBusy] = useState<string | null>(null);
  const [retryDialog, setRetryDialog] = useState<{ id: string; models: SettingsReply['models']; worker: AgentSettings; custom: boolean; error: string; busy: boolean } | null>(null);
  const retryDialogElement = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => { const element = retryDialogElement.current; if (retryDialog && element && !element.open) { if (typeof element.showModal === 'function') element.showModal(); else element.setAttribute('open', ''); } }, [!!retryDialog]);
  const [tab, setTab] = useState<'discussion' | 'worker'>('discussion');
  const tabRef = useRef(tab); tabRef.current = tab;
  const [workerNews, setWorkerNews] = useState(false);
  const [thinking, setThinking] = useState<string | null>(null);
  const [yourTurn, setYourTurn] = useState(false);
  const [passedAgents, setPassedAgents] = useState<string[]>([]);
  const [peek, setPeek] = useState<Peek | null>(null);
  const [filePeek, setFilePeek] = useState<{ path: string; name: string; title: string; readonly: boolean } | null>(null);
  const peekRef = useRef<Peek | null>(null);
  const roomRef = useRef<Room | null>(null);
  const liveMessages = useRef<MessageView[]>([]);
  const [knownFiles, setKnownFiles] = useState<string[]>([]);
  const knownFilesRef = useRef<string[]>([]);
  const fileLoad = useRef<Promise<FilesResponse> | null>(null);
  const preservePeekDoc = useRef(false);
  const [fileDetails, setFileDetails] = useState<FileDetailsResponse | null>(null);
  const [listWidth, setListWidth] = useState(() => { try { return Number(localStorage.getItem('agent-room:list-width')) || 240; } catch { return 240; } });
  const listPanel = useRef<HTMLElement>(null);
  const listDragStart = useRef(0);
  const [boardsClosed, setBoardsClosed] = useState(() => { try { return localStorage.getItem('agent-room:list-collapsed') === '1'; } catch { return false; } });
  // Services (openService on /__room): a panel beside the board; opening one folds the Boards list
  // (unsaved) and closing it restores the list. While one is open, divider drags aren't saved.
  // The Terminal is offered only on a page opened on this computer, as the server serves it only
  // there; My notes is offered on every page (the server serves it to the room's own addresses).
  const isLocalPage = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  const [notesKept] = useState<NoteDraft | null>(() => { try { const kept = JSON.parse(sessionStorage.getItem(NOTES_DRAFT_KEY) ?? 'null') as NoteDraft | null; sessionStorage.removeItem(NOTES_DRAFT_KEY); return kept; } catch { return null; } });
  const [notesHidden] = useState(() => { try { const hidden = sessionStorage.getItem('next-notes-hidden') === '1'; sessionStorage.removeItem('next-notes-hidden'); return hidden; } catch { return false; } });
  const [service, setService] = useState<Service | null>(() => notesKept && !notesHidden ? 'notes' : null);
  const serviceRef = useRef(service); serviceRef.current = service;
  const listBeforeService = useRef<boolean | null>(notesKept && !notesHidden ? (() => { try { return localStorage.getItem('agent-room:list-collapsed') === '1'; } catch { return false; } })() : null);
  const notesApi = useRef<NotesApi | null>(null);
  const [shellAlive, setShellAlive] = useState(false);
  const [serverSlot, setServerSlot] = useState<HTMLElement | null>(null); // RoomZones puts the Server menu here
  const [voiceOn, setVoiceOn] = useState(() => { try { return localStorage.getItem(VOICE_ENABLED_KEY) === '1'; } catch { return false; } });
  const [voiceSupported] = useState(() => isSpeechSupported());
  const voiceAnnouncerRef = useRef<VoiceAnnouncer | null>(null);
  useEffect(() => {
    const announcer = createVoiceAnnouncer({ onEnabledChange: setVoiceOn });
    voiceAnnouncerRef.current = announcer;
    setVoiceOn(announcer.isEnabled());
    return () => {
      voiceAnnouncerRef.current = null;
      announcer.dispose();
    };
  }, []);
  const [healthOpen, setHealthOpen] = useState(false);
  const [scheduleReload, setScheduleReload] = useState(0);
  const [isPhone, setIsPhone] = useState(isPhoneViewport);
  const isPhoneRef = useRef(isPhone);
  isPhoneRef.current = isPhone;
  const [phoneMenuOpen, setPhoneMenuOpen] = useState(false);
  const [phonePane, setPhonePane] = useState<'chat' | 'side' | 'boards'>('chat');
  const [serverState, setServerState] = useState<'up' | 'down' | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => setIsPhone(isPhoneViewport());
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 600px)') : null;
    mq?.addEventListener?.('change', update);
    window.addEventListener('resize', update);
    return () => {
      mq?.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);
  const wasPhoneRef = useRef(isPhone);
  useEffect(() => {
    if (wasPhoneRef.current === isPhone) return;
    wasPhoneRef.current = isPhone;
    setPhoneMenuOpen(false);
    if (isPhone) setPhonePane('chat');
  }, [isPhone]);
  const returnToPhoneChat = () => {
    if (!phoneLayoutRef.current) return;
    setPhoneMenuOpen(false);
    setPhonePane('chat');
  };
  const openService = (name: Service | null) => {
    if (phoneLayoutRef.current) {
      setPhoneMenuOpen(false);
      serviceRef.current = name;
      setService(name);
      if (name === null) {
        setPhonePane('chat');
        if (listBeforeService.current !== null) { setBoardsClosed(listBeforeService.current); listBeforeService.current = null; }
      }
      return;
    }
    if (name) { if (serviceRef.current === null) { listBeforeService.current = boardsClosed; setBoardsClosed(true); } serviceRef.current = name; setService(name); return; }
    if (serviceRef.current === null) return;
    serviceRef.current = null; setService(null);
    if (listBeforeService.current !== null) { setBoardsClosed(listBeforeService.current); listBeforeService.current = null; }
  };
  useEffect(() => { if (serviceRef.current) setBoardsClosed(true); }, []); // a note kept across a refresh reopens My notes
  const keepNoteDraft = () => { try { const kept = notesApi.current?.draft(); if (kept) sessionStorage.setItem(NOTES_DRAFT_KEY, JSON.stringify(kept)); return true; } catch { return false; } };
  const [armedCreation, setArmedCreation] = useState<Record<string, boolean>>({});
  const creationTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  useEffect(() => () => { for (const timer of Object.values(creationTimers.current)) clearTimeout(timer); }, []);
  const [armedActions, setArmedActions] = useState<Record<string, boolean>>({});
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  const [pendingArchives, setPendingArchives] = useState<Set<string>>(() => new Set());
  const pendingArchivesRef = useRef(pendingArchives); pendingArchivesRef.current = pendingArchives;
  const rowMenuRef = useRef<string | null>(null); rowMenuRef.current = rowMenu;
  const actionTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const actionsMenu = useRef<HTMLDetailsElement>(null);
  const trailMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (event.target instanceof Node && !actionsMenu.current?.contains(event.target) && actionsMenu.current) actionsMenu.current.open = false;
      if (event.target instanceof Node && !trailMenu.current?.contains(event.target) && trailMenu.current) trailMenu.current.open = false;
      if (event.target instanceof Element && !event.target.closest('.row-menu')) setRowMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (actionsMenu.current) actionsMenu.current.open = false;
        if (trailMenu.current) trailMenu.current.open = false;
        setRowMenu(null);
      }
    };
    document.addEventListener('click', close); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('click', close); document.removeEventListener('keydown', escape); for (const timer of Object.values(actionTimers.current)) clearTimeout(timer); };
  }, []);
  const [boardSections, setBoardSections] = useState(() => new Set(['sprints', 'analysis', 'research', 'brainstorms', 'queue']));
  const [queuedBoards, setQueuedBoards] = useState<QueuedBoard[]>([]);
  const [orderSync, setOrderSync] = useState(0);
  const [subtab, setSubtab] = useState<'explorer' | 'document' | 'preview'>('explorer');
  const [previewInput, setPreviewInput] = useState('');
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewRoute, setPreviewRoute] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<'preview' | 'document' | null>(null);
  const focusMode = focusTarget !== null;
  const phoneLayout = isPhone && !focusMode;
  const phoneLayoutRef = useRef(phoneLayout);
  phoneLayoutRef.current = phoneLayout;
  const [focusCollapsed, setFocusCollapsed] = useState(false);
  const [focusUnread, setFocusUnread] = useState(0);
  const [scriptCopied, setScriptCopied] = useState(false);
  const [commandCopy, setCommandCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [pointingMode, setPointingMode] = useState(false);
  const [capturingPick, setCapturingPick] = useState(false);
  const [pointNotice, setPointNotice] = useState<string | null>(null);
  const previewFrame = useRef<HTMLIFrameElement>(null);
  const focusEdgeTab = useRef<HTMLButtonElement>(null);
  const previewCaptureRef = useRef<{ stream: MediaStream; track: BrowserCaptureTrack; video: HTMLVideoElement; element: HTMLIFrameElement } | null>(null);
  const previewCaptureNoteRef = useRef<string | null>(null);
  const focusTargetRef = useRef(focusTarget); focusTargetRef.current = focusTarget;
  const focusModeRef = useRef(focusMode); focusModeRef.current = focusMode;
  const focusCollapsedRef = useRef(focusCollapsed); focusCollapsedRef.current = focusCollapsed;
  const [focusPanel, setFocusPanelState] = useState<FocusPanel>(() => readFocusPanel());
  const focusPanelRef = useRef(focusPanel); focusPanelRef.current = focusPanel;
  const focusDragRef = useRef<{ kind: 'move' | 'resize'; id: number; startX: number; startY: number; start: FocusPanel } | null>(null);
  const [panelDragging, setPanelDragging] = useState(false);
  const previewTargetRef = useRef(previewTarget); previewTargetRef.current = previewTarget;
  const previewRouteRef = useRef<string | null>(previewRoute); previewRouteRef.current = previewRoute;
  const pointingModeRef = useRef(pointingMode); pointingModeRef.current = pointingMode;
  const scriptSnippet = `<script src="${window.location.origin}/__preview-picker.js"></script>`;
  const [explorerMode, setExplorerMode] = useState<'board' | 'root'>('board');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const explorer = useRef<HTMLElement>(null);
  const [offers, setOffers] = useState<string[]>([]);
  const [doc, setDoc] = useState<string | null>(null);
  const docRef = useRef<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [pointed, setPointed] = useState<Pick<PointMessage, 'label' | 'text'>[]>([]);
  const viewing = useRef<unknown>(null);
  const [viewLayout, setViewLayout] = useState<{ name?: string; board?: string } | null>(null);
  // Replication: the room's replica status, and the received line this browser views (View chat,
  // a leased pin renewed every 30 s) or peeks at (Peek files: its received files in Explorer).
  const [replica, setReplica] = useState<Replica | null>(null);
  const [replicaOff, setReplicaOff] = useState<string | null>(null);
  const [newRoom, setNewRoom] = useState(false);
  const [remote, setRemote] = useState<{ line: ViewedLine; expired: boolean } | null>(null);
  const remoteRef = useRef<ViewedLine | null>(null);
  const [receivedPeek, setReceivedPeek] = useState<{ board: string; node: string; commit: string; round: number; name: string; title: string | null } | null>(null);
  const [receivedFiles, setReceivedFiles] = useState<string[]>([]);
  const [layout, setLayout] = useState<Layout>(initialLayout);
  const layoutRef = useRef(layout); layoutRef.current = layout;
  const phoneActivePane: 'menu' | 'service' | 'boards' | 'side' | 'chat' =
    phoneMenuOpen ? 'menu'
    : service !== null ? 'service'
    : phonePane;
  const docShown = focusTarget === 'document' ? !!doc : focusTarget === 'preview' ? false : subtab === 'document' && (phoneLayout ? phoneActivePane === 'side' : !layout.sideClosed);
  const docShownRef = useRef(docShown); docShownRef.current = docShown;
  const postDocVisibility = (shown: boolean) => {
    const message: VisibilityMessage = { type: 'agent-room:visibility', shown };
    frame.current?.contentWindow?.postMessage?.(message, location.origin);
  };
  const layoutContext = useRef<{ id: string; readonly: boolean; folder: string; board: string | null } | null>(null);
  const beforeReadOnly = useRef<Layout | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const divider = useRef<HTMLDivElement>(null);
  const sideDragStart = useRef<Layout | null>(null);
  const applyLayout = (next: Layout, save = true, key?: string) => {
    layoutRef.current = next; setLayout(next);
    const context = layoutContext.current;
    if (!save || context?.readonly) return;
    try {
      if (key) localStorage.setItem('agent-room:' + key, key === 'split-orient' ? (next.stacked ? 'stacked' : 'side') : key === 'side-closed' ? (next.sideClosed ? '1' : '0') : String(key === 'left' ? next.left : next.top));
      if (context?.folder && context.board) localStorage.setItem(layoutKey(context.folder, context.board), JSON.stringify(next));
    } catch {}
  };
  useLayoutEffect(() => {
    const folder = room?.folder;
    if (!folder) return;
    const readonly = !!peek || !!viewLayout;
    const board = boardName(viewLayout ? viewLayout.name || viewLayout.board : peek ? peek.path || peek.name : room?.active);
    const id = JSON.stringify([readonly, folder, board || '']);
    const previous = layoutContext.current;
    if (previous?.id === id) return;
    if (readonly && !previous?.readonly) beforeReadOnly.current = { ...layoutRef.current };
    layoutContext.current = { id, readonly, folder, board };
    const saved = board ? readLayout(folder, board) : null;
    if (readonly) { if (saved) applyLayout(saved, false); return; }
    if (previous?.readonly) {
      const restore = saved || beforeReadOnly.current;
      beforeReadOnly.current = null;
      if (restore) applyLayout(restore, false);
      if (board && !saved) applyLayout(layoutRef.current);
    } else if (board) {
      if (saved) applyLayout(saved, false); else applyLayout(layoutRef.current);
    }
  }, [room?.folder, room?.active, peek, viewLayout]);
  const openDocument = () => {
    if (focusTargetRef.current === 'preview') { setFocusTarget(null); setFocusCollapsed(false); }
    if (phoneLayoutRef.current) {
      setPhoneMenuOpen(false);
      setPhonePane('side');
      return;
    }
    if (layoutRef.current.sideClosed) applyLayout({ ...layoutRef.current, sideClosed: false }, true, 'side-closed');
  };
  useEffect(() => {
    const folder = room?.folder;
    if (!folder) return;
    try {
      const saved = localStorage.getItem(previewUrlKey(folder));
      if (saved) setPreviewInput((current) => current || saved);
    } catch {}
  }, [room?.folder]);
  useEffect(() => {
    if (!focusMode || !focusCollapsed) setFocusUnread(0);
  }, [focusMode, focusCollapsed]);
  useEffect(() => {
    if (focusTarget === 'document' && !doc) { setFocusTarget(null); setFocusCollapsed(false); }
  }, [focusTarget, doc]);
  const stopPreviewCapture = () => {
    const current = previewCaptureRef.current;
    previewCaptureRef.current = null;
    if (!current) return;
    for (const track of current.stream.getTracks()) { try { track.stop(); } catch {} }
    try { current.video.pause(); current.video.srcObject = null; } catch {}
  };
  useEffect(() => () => stopPreviewCapture(), []);
  const ensurePreviewCapture = async (): Promise<boolean> => {
    const iframeEl = previewFrame.current;
    const existing = previewCaptureRef.current;
    if (existing && existing.track.readyState === 'live' && existing.element === iframeEl) {
      previewCaptureNoteRef.current = null;
      return true;
    }
    stopPreviewCapture();
    const media = navigator.mediaDevices;
    if (!media || typeof media.getDisplayMedia !== 'function') {
      previewCaptureNoteRef.current = 'Tab capture is unsupported in this browser.';
      return false;
    }
    let stream: MediaStream;
    try {
      stream = await media.getDisplayMedia({
        video: { displaySurface: 'browser' } as MediaTrackConstraints,
        audio: false,
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
        surfaceSwitching: 'exclude',
      } as DisplayMediaStreamOptions);
    } catch {
      previewCaptureNoteRef.current = 'Tab capture was declined.';
      return false;
    }
    const stopAll = () => { for (const t of stream.getTracks()) { try { t.stop(); } catch {} } };
    const track = stream.getVideoTracks()[0] as BrowserCaptureTrack | undefined;
    const CropTargetCtor = (window as unknown as { CropTarget?: CropTargetApi }).CropTarget;
    if (!track || !iframeEl || !CropTargetCtor?.fromElement || typeof track.cropTo !== 'function') {
      stopAll();
      previewCaptureNoteRef.current = 'Self-tab capture could not be verified in this browser.';
      return false;
    }
    try {
      const cropTarget = await CropTargetCtor.fromElement(iframeEl);
      await track.cropTo(cropTarget);
    } catch {
      stopAll();
      previewCaptureNoteRef.current = 'Another tab or screen was selected (sharing stopped).';
      return false;
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    try { await video.play(); } catch {}
    track.addEventListener('ended', () => {
      if (previewCaptureRef.current?.track === track) previewCaptureRef.current = null;
    });
    previewCaptureRef.current = { stream, track, video, element: iframeEl };
    previewCaptureNoteRef.current = null;
    return true;
  };
  const capturePreviewCrop = async (
    rect: { x: number; y: number; width: number; height: number },
    viewport: { width: number; height: number },
    filename: string,
  ): Promise<File | null> => {
    const session = previewCaptureRef.current;
    if (!session || session.track.readyState !== 'live') return null;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    if (session.track.readyState !== 'live') return null;
    let bitmap: ImageBitmap | null = null;
    try {
      let source: CanvasImageSource | null = null;
      let frameW = 0, frameH = 0;
      const ImageCaptureImpl = (window as unknown as { ImageCapture?: ImageCaptureCtor }).ImageCapture;
      if (ImageCaptureImpl) {
        try {
          bitmap = await new ImageCaptureImpl(session.track).grabFrame();
          source = bitmap;
          frameW = bitmap.width;
          frameH = bitmap.height;
        } catch {}
      }
      if (!source && session.video.videoWidth > 0 && session.video.videoHeight > 0) {
        source = session.video;
        frameW = session.video.videoWidth;
        frameH = session.video.videoHeight;
      }
      if (!source || frameW <= 0 || frameH <= 0) {
        previewCaptureNoteRef.current = 'Could not read a frame from tab capture.';
        return null;
      }
      const crop = computePreviewCrop(rect, viewport, frameW, frameH);
      const canvas = document.createElement('canvas');
      canvas.width = crop.cropW;
      canvas.height = crop.cropH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(source, crop.cropX, crop.cropY, crop.cropW, crop.cropH, 0, 0, crop.cropW, crop.cropH);
      ctx.fillStyle = 'rgba(232, 67, 31, 0.12)';
      ctx.fillRect(crop.highlightX, crop.highlightY, crop.highlightW, crop.highlightH);
      ctx.strokeStyle = '#e8431f';
      ctx.lineWidth = crop.lineWidth;
      ctx.strokeRect(crop.highlightX, crop.highlightY, crop.highlightW, crop.highlightH);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return null;
      return new File([blob], filename, { type: 'image/png' });
    } catch {
      previewCaptureNoteRef.current = 'Could not capture a cropped image.';
      return null;
    } finally {
      try { bitmap?.close(); } catch {}
    }
  };
  const cancelPreviewPoint = (notifyFrame = true) => {
    const target = previewTargetRef.current;
    if (notifyFrame && target && previewFrame.current?.contentWindow) {
      try { previewFrame.current.contentWindow.postMessage({ type: 'agent-room:preview-point-cancel' }, target.origin); } catch {}
    }
    pointingModeRef.current = false;
    setPointingMode(false);
    if (focusModeRef.current) setFocusCollapsed(false);
  };
  const togglePreviewPoint = async () => {
    if (pointingModeRef.current) { cancelPreviewPoint(true); return; }
    const target = previewTargetRef.current;
    if (!target || !previewFrame.current?.contentWindow) return;
    setPointNotice(null);
    await ensurePreviewCapture();
    if (!previewTargetRef.current || !previewFrame.current?.contentWindow) return;
    if (focusModeRef.current) setFocusCollapsed(true);
    pointingModeRef.current = true;
    setPointingMode(true);
    try { previewFrame.current.contentWindow.postMessage({ type: 'agent-room:preview-point-start' }, target.origin); } catch {}
  };
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const target = previewTargetRef.current;
      if (!target) return;
      if (event.origin !== target.origin) return;
      if (!previewFrame.current?.contentWindow || event.source !== previewFrame.current.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data.type !== 'string') return;
      // The Chrome extension asks (from the app frame) before adding the picker: only the active
      // preview frame, already checked above, gets an answer.
      if (data.type === 'agent-room:preview-ready' && typeof data.nonce === 'string') {
        try { previewFrame.current.contentWindow.postMessage({ type: 'agent-room:preview-ready-ok', nonce: data.nonce.slice(0, 100) }, target.origin); } catch {}
        return;
      }
      if (data.type === 'agent-room:preview-route' && typeof data.route === 'string') {
        const nextRoute = data.route.slice(0, 500);
        previewRouteRef.current = nextRoute;
        setPreviewRoute(nextRoute);
        return;
      }
      if (data.type === 'agent-room:preview-point-cancelled') {
        if (pointingModeRef.current) cancelPreviewPoint(false);
        return;
      }
      if (data.type === 'agent-room:preview-picked' && pointingModeRef.current) {
        pointingModeRef.current = false;
        setPointingMode(false);
        setCapturingPick(true);
        const tag = typeof data.tag === 'string' && data.tag.trim() ? data.tag.trim().toLowerCase().slice(0, 40) : 'element';
        const cleanText = typeof data.text === 'string' ? data.text.replace(/\s+/g, ' ').replace(/"/g, "'").trim().slice(0, 60) : '';
        const selector = typeof data.selector === 'string' && data.selector.trim() ? data.selector.trim().slice(0, 160) : tag;
        const route = typeof data.route === 'string' && data.route.trim() ? data.route.trim().slice(0, 500) : (previewRouteRef.current ?? target.initialRoute);
        previewRouteRef.current = route;
        setPreviewRoute(route);
        const rawRect = (data.rect && typeof data.rect === 'object' ? data.rect : {}) as Record<string, unknown>;
        const rawViewport = (data.viewport && typeof data.viewport === 'object' ? data.viewport : {}) as Record<string, unknown>;
        const rect = {
          x: Number(rawRect.x) || 0,
          y: Number(rawRect.y) || 0,
          width: Math.max(1, Number(rawRect.width) || 1),
          height: Math.max(1, Number(rawRect.height) || 1),
        };
        const viewport = {
          width: Math.max(1, Number(rawViewport.width) || previewFrame.current?.clientWidth || 1),
          height: Math.max(1, Number(rawViewport.height) || previewFrame.current?.clientHeight || 1),
        };
        const slug = (cleanText || tag).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'point';
        const pointText = `element ${tag}${cleanText ? ` "${cleanText}"` : ''} (${selector}) at ${route}`;
        const pointLabel = `◎ ${cleanText || tag}`;
        void (async () => {
          try {
            const cropped = await capturePreviewCrop(rect, viewport, `preview-${slug}.png`);
            if (cropped) {
              setFiles((previous) => [...previous, cropped]);
              setPointNotice(null);
            } else {
              const reason = previewCaptureNoteRef.current || 'Tab capture is not active.';
              const notice = `No image attached: ${reason}`;
              setPointNotice(notice);
              addStatus(notice);
            }
            setPointed((previous) => [...previous, { label: pointLabel, text: pointText }]);
            if (tabRef.current === 'worker' && !roomRef.current?.workbench) { tabRef.current = 'discussion'; setTab('discussion'); }
          } finally {
            setCapturingPick(false);
            if (focusModeRef.current) setFocusCollapsed(false);
          }
        })();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  useEffect(() => {
    if (!focusMode && !pointingMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || boardDialog || retryDialog || capturing) return;
      if (pointingModeRef.current) {
        event.preventDefault();
        cancelPreviewPoint(true);
      } else if (focusMode && focusCollapsed) {
        event.preventDefault();
        setFocusCollapsed(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [focusMode, focusCollapsed, pointingMode, boardDialog, retryDialog, capturing]);
  const loadPreview = (raw = previewInput): PreviewTarget | null => {
    const parsed = normalizePreviewUrl(raw);
    if ('error' in parsed) { setPreviewError(parsed.error); return null; }
    if (pointingModeRef.current) cancelPreviewPoint(true);
    setPreviewError(null);
    setPreviewInput(parsed.url);
    const sameUrl = previewTargetRef.current?.url === parsed.url;
    previewRouteRef.current = null;
    setPreviewRoute(null);
    setPreviewTarget(parsed);
    if (sameUrl && previewFrame.current) previewFrame.current.src = parsed.url;
    if (room?.folder) { try { localStorage.setItem(previewUrlKey(room.folder), parsed.url); } catch {} }
    return parsed;
  };
  const enterFocus = () => {
    const active = previewTarget ?? (previewInput.trim() ? loadPreview(previewInput) : null);
    if (!active) return;
    setSubtab('preview');
    setFocusCollapsed(false);
    setFocusTarget('preview');
  };
  const enterDocFocus = () => {
    if (!docRef.current) return;
    setSubtab('document');
    setFocusCollapsed(false);
    setFocusTarget('document');
  };
  const collapseFocusPanel = () => {
    setFocusCollapsed(true);
    requestAnimationFrame(() => focusEdgeTab.current?.focus());
  };
  const applyFocusPanel = (fp: FocusPanel) => {
    focusPanelRef.current = fp;
    setFocusPanelState(fp);
    try { localStorage.setItem(FOCUS_PANEL_KEY, JSON.stringify(fp)); } catch {}
  };
  useEffect(() => {
    if (!focusMode) return;
    applyFocusPanel(clampFocusPanel(focusPanelRef.current));
    const onResize = () => applyFocusPanel(clampFocusPanel(focusPanelRef.current));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [focusMode]);
  const startFocusDrag = (kind: 'move' | 'resize', event: React.PointerEvent<HTMLElement>) => {
    event.preventDefault();
    focusDragRef.current = { kind, id: event.pointerId, startX: event.clientX, startY: event.clientY, start: focusPanelRef.current };
    try { conversation.current?.setPointerCapture(event.pointerId); } catch {}
    setPanelDragging(true);
  };
  const moveFocusDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = focusDragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.startX, dy = event.clientY - drag.startY;
    applyFocusPanel(drag.kind === 'move'
      ? clampFocusPanel({ ...drag.start, x: drag.start.x + dx, y: drag.start.y + dy })
      : clampFocusResize(drag.start, dx, dy));
  };
  const endFocusDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = focusDragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    focusDragRef.current = null;
    setPanelDragging(false);
    try { if (conversation.current?.hasPointerCapture(event.pointerId)) conversation.current.releasePointerCapture(event.pointerId); } catch {}
  };
  const copyScriptSnippet = async () => {
    try {
      await navigator.clipboard?.writeText(scriptSnippet);
      setScriptCopied(true);
      setTimeout(() => setScriptCopied(false), 1500);
    } catch {}
  };
  // Copied only after the clipboard accepted the write; otherwise ask the User to copy it by hand.
  const copyPreviewCommand = async (command: string) => {
    try {
      if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('no clipboard');
      await navigator.clipboard.writeText(command);
      setCommandCopy('copied');
      setTimeout(() => setCommandCopy((state) => (state === 'copied' ? 'idle' : state)), 1500);
    } catch {
      setCommandCopy('failed');
    }
  };
  const resize = (position: number, stacked: boolean, save: boolean) => {
    const bounds = panel.current?.getBoundingClientRect();
    if (!bounds) return;
    const available = (stacked ? bounds.height - (divider.current?.offsetHeight || 7) : bounds.width - (divider.current?.offsetWidth || 7));
    const minimum = stacked ? 140 : available > 0 && available < 520 ? Math.max(120, Math.floor(available / 2)) : 260;
    const size = Math.round(Math.max(minimum, Math.min(Math.max(minimum, available - minimum), position)));
    const next = { ...layoutRef.current, [stacked ? 'top' : 'left']: size };
    applyLayout(next, save && serviceRef.current === null, stacked ? 'top' : 'left');
  };
  const sidePosition = (x: number, y: number) => {
    const bounds = panel.current?.getBoundingClientRect();
    return bounds ? (layoutRef.current.stacked ? y - bounds.top : x - bounds.left) - 3 : null;
  };
  const finishSideDrag = (x: number, y: number) => {
    const bounds = panel.current?.getBoundingClientRect(), position = sidePosition(x, y), start = sideDragStart.current;
    if (!bounds || position === null || !start) return;
    const stacked = start.stacked;
    const available = stacked ? bounds.height - (divider.current?.offsetHeight || 7) : bounds.width - (divider.current?.offsetWidth || 7);
    if (available - position < SNAP_SIZE) applyLayout({ ...start, sideClosed: true }, serviceRef.current === null, 'side-closed');
    else resize(position, stacked, true);
    sideDragStart.current = null;
  };
  const listPosition = (x: number) => x - (listPanel.current?.getBoundingClientRect().left ?? x) - 3;
  const resizeList = (x: number, save: boolean) => {
    const bounds = listPanel.current?.getBoundingClientRect();
    if (!bounds) return;
    const max = Math.max(160, window.innerWidth - bounds.left - 280);
    const width = Math.round(Math.max(160, Math.min(max, listPosition(x))));
    setListWidth(width);
    if (save && serviceRef.current === null) try { localStorage.setItem('agent-room:list-width', String(width)); } catch {}
  };
  const finishListDrag = (x: number) => {
    if (listPosition(x) < SNAP_SIZE) {
      setListWidth(listDragStart.current); setBoardsClosed(true);
      if (serviceRef.current === null) try { localStorage.setItem('agent-room:list-collapsed', '1'); } catch {}
    } else resizeList(x, true);
  };
  const offerEpoch = useRef(0);
  const [follow, setFollow] = useState(() => { try { return localStorage.getItem('agent-room.followMentions') === '1'; } catch { return false; } });
  const followRef = useRef(follow); followRef.current = follow;
  const [status, setStatus] = useState<StatusLine[]>([]);
  const statusSeq = useRef(0);
  const [headerCollapsed, setHeaderCollapsed] = useState(initialHeaderCollapsed);
  const [headerSeenStatusId, setHeaderSeenStatusId] = useState(0);
  const [peerWarning, setPeerWarning] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState<'on' | 'failed' | null>(null);
  const [input, setInput] = useState(false);
  const [ended, setEnded] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [quota, setQuota] = useState<{ gauges: Gauge[] | null | undefined; at: QuotaAt | null | undefined }>({ gauges: undefined, at: null });
  const [monitor, setMonitor] = useState<Monitor>({});
  const [monitorTick, setMonitorTick] = useState(0);
  const workChatMemory = useRef<ChatMemory | null>(null);
  // Settings saves from both panels run one after another; Retry with… waits for them.
  const settingsQueue = useRef<Promise<unknown>>(Promise.resolve());
  const membersOpen = useRef(false), wasFresh = useRef(false);
  const [text, setText] = useState(() => { try { const saved = sessionStorage.getItem('next-composer-draft') ?? ''; sessionStorage.removeItem('next-composer-draft'); return saved; } catch { return ''; } });
  const draft = useRef(text); draft.current = text;
  const boxRef = useRef<HTMLTextAreaElement | null>(null);
  const wboxRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingCursor = useRef<{ el: HTMLTextAreaElement; pos: number } | null>(null);
  useLayoutEffect(() => {
    const pending = pendingCursor.current;
    if (!pending) return;
    pendingCursor.current = null;
    if (document.contains(pending.el)) {
      try { pending.el.setSelectionRange(pending.pos, pending.pos); } catch {}
    }
  }, [text, workText]);
  const insertIntoBox = (
    el: HTMLTextAreaElement | null,
    setDraft: (updater: (current: string) => string) => void,
    spoken: string,
  ) => {
    setDraft((current) => {
      const pos = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : current.length;
      const { value, cursor } = insertTranscript(current, pos, spoken);
      if (el) pendingCursor.current = { el, pos: cursor };
      return value;
    });
  };
  const [files, setFiles] = useState<File[]>([]);
  // A new research board's kind, chosen with the Deep / Theoretical toggles before its first message.
  const [researchKind, setResearchKind] = useState({ deep: false, theoretical: false });
  const [sending, setSending] = useState(false);
  const inFlight = useRef(new Set<string>());
  const [workFiles, setWorkFiles] = useState<File[]>([]);
  const [sendingWorkFiles, setSendingWorkFiles] = useState(false);
  const client = useRef(globalThis.crypto.randomUUID?.() ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));
  const busyState = useRef({ command: false, posting: 0, ended: 0, show: undefined as ReturnType<typeof setTimeout> | undefined, fail: undefined as ReturnType<typeof setTimeout> | undefined });

  const updateBusy = () => {
    const state = busyState.current, on = state.command || state.posting > 0;
    if (on) {
      if (!state.show) state.show = setTimeout(() => { state.show = undefined; if (!state.fail && (state.command || state.posting > 0)) setBusy('on'); }, 300);
    } else {
      state.ended = Date.now(); clearTimeout(state.show); state.show = undefined;
      if (!state.fail) setBusy(null);
    }
  };
  // The Activity area's moving status: its last two lines; a Worker error doesn't flash the busy bar.
  const addStatus = (text: string, error = false, source?: 'Worker') => {
    if (!text) return;
    setStatus((lines) => [...lines, { id: ++statusSeq.current, text: (source ? source + ' · ' : '') + text, error }].slice(-2));
    const state = busyState.current;
    if (error && source !== 'Worker' && (state.command || state.posting > 0 || Date.now() - state.ended <= 1500)) {
      setBusy('failed'); clearTimeout(state.fail);
      state.fail = setTimeout(() => { state.fail = undefined; setBusy(state.command || state.posting > 0 ? 'on' : null); }, 1500);
    }
  };
  useEffect(() => {
    if (!headerCollapsed) setHeaderSeenStatusId(statusSeq.current);
  }, [headerCollapsed, status]);
  const toggleHeader = () => {
    setHeaderCollapsed((previous) => {
      const next = !previous;
      if (!next) setHeaderSeenStatusId(statusSeq.current);
      try { localStorage.setItem(HEADER_COLLAPSED_KEY, next ? '1' : '0'); } catch {}
      return next;
    });
  };
  const post = async (path: '__finder' | '__schedule' | '__queue' | '__provider-health' | '__prompt-test' | '__capability-test' | '__notes/new' | '__notes/save' | '__notes/remove' | '__settings' | '__agent-enabled' | '__view' | '__pair' | '__newroom' | '__primary' | '/__shutdown' | '/__shutdown?confirmed=yes' | '__say' | '__work' | '__retry' | '__stopworker' | '__show' | '__workerinfo' | '__merge' | '__discard' | '__catchup' | '__cancelclose' | '__cancelreturn', body: Record<string, never> | FinderRequest | PrimaryRoomRequest | ScheduleRequest | QueueRequest | PromptTestRequest | NoteRequest | SettingsSaveRequest | AgentEnabledRequest | ViewRequest | PairRequest | NewRoomRequest | SayRequest | WorkRequest | RetryRequest | StopWorkerRequest | ShowRequest | WorkerInfoRequest | BoardActionRequest | CancelReturnRequest) => {
    const state = busyState.current; state.posting++; updateBusy();
    try {
      return await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-view-client': client.current }, body: JSON.stringify(body) });
    } finally { state.posting--; updateBusy(); }
  };

  const openInFinder = async (path: string) => {
    try {
      const res = await post('__finder', { path });
      if (!res.ok) addStatus((await res.text()).trim() || 'Could not open in Finder.', true);
    } catch { addStatus('Could not open in Finder.', true); }
  };
  const workerError = (error: unknown) => addStatus(error instanceof Error ? error.message : String(error), true, 'Worker');
  useEffect(() => {
    const remember = (event: MouseEvent) => { pointer.current = { x: event.clientX, y: event.clientY }; };
    document.addEventListener('mousemove', remember, true);
    return () => document.removeEventListener('mousemove', remember, true);
  }, []);
  useEffect(() => {
    if (!capturing) { setOutline(null); return; }
    let frame = 0;
    const target = () => pointer.current ? document.elementFromPoint(pointer.current.x, pointer.current.y) : null;
    const refreshOutline = () => setOutline(target()?.getBoundingClientRect() ?? null);
    const afterChange = () => { refreshOutline(); cancelAnimationFrame(frame); frame = requestAnimationFrame(refreshOutline); };
    const click = (event: MouseEvent) => { pointer.current = { x: event.clientX, y: event.clientY }; afterChange(); };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setCapturing(false); }
      else if (event.altKey && event.code === 'KeyP') {
        event.preventDefault(); event.stopPropagation();
        const element = target();
        if (element) {
          const clue = captureClues(element);
          setCaptures((previous) => [...previous, { id: nextCaptureId.current++, clue }]);
          focusWorker.current = true; tabRef.current = 'worker'; setTab('worker'); setWorkerNews(false);
        }
        setCapturing(false);
      }
    };
    document.addEventListener('mousemove', refreshOutline, true); document.addEventListener('click', click, true);
    document.addEventListener('scroll', afterChange, true); document.addEventListener('keydown', key, true);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('mousemove', refreshOutline, true); document.removeEventListener('click', click, true); document.removeEventListener('scroll', afterChange, true); document.removeEventListener('keydown', key, true); };
  }, [capturing]);
  const shownBoard = JSON.stringify([room?.folder, room?.active, room?.workbench, room?.brainstorm, room?.research, room?.analysis, room?.boardPolicy?.current.kind === 'porch', peek?.path, viewLayout?.name, viewLayout?.board]);
  const previousBoard = useRef(shownBoard);
  // Keep the same voice-input board identity when a new unnamed board receives its first name in place
  // (room event with active: null -> path, no reset); any other board change bumps the key and discards.
  const voiceBoardRef = useRef({
    id: 0,
    shownBoard,
    chatReset,
    folder: room?.folder ?? null,
    active: room?.active ?? null,
    workbench: !!room?.workbench,
    brainstorm: !!room?.brainstorm,
    research: !!room?.research,
    analysis: !!room?.analysis,
    peekPath: peek?.path ?? null,
    viewName: viewLayout?.name ?? null,
    viewBoard: viewLayout?.board ?? null,
  });
  if (voiceBoardRef.current.shownBoard !== shownBoard) {
    const prev = voiceBoardRef.current;
    const nextFolder = room?.folder ?? null;
    const nextActive = room?.active ?? null;
    const nextWorkbench = !!room?.workbench;
    const nextBrainstorm = !!room?.brainstorm;
    const nextResearch = !!room?.research;
    const nextAnalysis = !!room?.analysis;
    const nextPeekPath = peek?.path ?? null;
    const nextViewName = viewLayout?.name ?? null;
    const nextViewBoard = viewLayout?.board ?? null;
    const isFirstNaming =
      prev.chatReset === chatReset &&
      !prev.active &&
      !!nextActive &&
      prev.folder === nextFolder &&
      prev.workbench === nextWorkbench &&
      prev.brainstorm === nextBrainstorm &&
      prev.research === nextResearch &&
      prev.analysis === nextAnalysis &&
      prev.peekPath === nextPeekPath &&
      prev.viewName === nextViewName &&
      prev.viewBoard === nextViewBoard;
    voiceBoardRef.current = {
      id: isFirstNaming ? prev.id : prev.id + 1,
      shownBoard,
      chatReset,
      folder: nextFolder,
      active: nextActive,
      workbench: nextWorkbench,
      brainstorm: nextBrainstorm,
      research: nextResearch,
      analysis: nextAnalysis,
      peekPath: nextPeekPath,
      viewName: nextViewName,
      viewBoard: nextViewBoard,
    };
  } else if (voiceBoardRef.current.chatReset !== chatReset) {
    voiceBoardRef.current.id += 1;
    voiceBoardRef.current.chatReset = chatReset;
  }
  const voiceBoardKey = String(voiceBoardRef.current.id);
  // The Deep / Theoretical toggles: only on a research board not created yet (before its first message).
  const choosingKind = !!(room?.research && !room.active && !peek && !viewLayout && !remote);
  useLayoutEffect(() => {
    if (previousBoard.current !== shownBoard) { setCaptures([]); setCapturing(false); setResearchKind({ deep: false, theoretical: false }); previousBoard.current = shownBoard; }
  }, [shownBoard]);
  useEffect(() => { if (focusWorker.current) { document.getElementById('wbox')?.focus(); focusWorker.current = false; } });
  const workerInputDisabled = ended || !!peek || !!viewLayout || !room?.boardPolicy?.current.hasWorker || !!workerInfo?.disabled;
  const sendWork = async () => {
    const message = workText.trim();
    const attachments = room?.workbench ? workFiles : [];
    const hasFiles = attachments.length > 0;
    if (workerInputDisabled || sendingWorkFiles || (!message && !hasFiles)) return;
    const invalid = attachmentError(attachments);
    if (invalid) { workerError(`✗ ${invalid} Nothing was sent.`); return; }
    const included = captures;
    const instruction = [...included.map((capture) => capture.clue), message].filter(Boolean).join('\n\n');
    if (hasFiles) setSendingWorkFiles(true);
    else setWorkText('');
    try {
      const body: WorkRequest = { text: instruction };
      if (hasFiles) body.files = await encodeAttachments(attachments);
      const response = await post('__work', body);
      if (!response.ok) { workerError(await response.text()); return; }
      if (hasFiles) {
        setWorkText((current) => current === workText ? '' : current);
        setWorkFiles([]);
      }
      const sent = new Set(included.map((capture) => capture.id));
      setCaptures((previous) => previous.filter((capture) => !sent.has(capture.id)));
    } catch (error) {
      workerError(hasFiles ? `✗ Couldn't send the attachments: ${error instanceof Error ? error.message : String(error)}. Nothing was sent.` : error);
    } finally { if (hasFiles) setSendingWorkFiles(false); }
  };
  const stopWorker = async (mode: 'after' | 'now') => {
    if (!stopArmed[mode]) {
      setStopArmed((previous) => ({ ...previous, [mode]: true }));
      stopTimers.current[mode] = setTimeout(() => { setStopArmed((previous) => ({ ...previous, [mode]: false })); delete stopTimers.current[mode]; }, 4000);
      return;
    }
    try { const response = await post('__stopworker', { mode }); if (!response.ok) throw new Error(await response.text()); }
    catch (error) { workerError(error); }
  };
  const readSettings = async (): Promise<SettingsReply> => {
    const response = await fetch('__settings'); if (!response.ok) throw new Error(await response.text());
    return await response.json() as SettingsReply;
  };
  const retry = async (id: string) => {
    setRetryBusy(id);
    try { const response = await post('__retry', { id }); if (!response.ok) throw new Error(await response.text()); }
    catch (error) { workerError(error); setRetryBusy(null); }
  };
  const chooseRetry = async (id: string) => {
    try {
      await settingsQueue.current;
      const data = await readSettings(), worker = data.settings.worker;
      const custom = !!worker.model && !(data.models[worker.provider] ?? []).some((model) => model.id === worker.model);
      setRetryDialog({ id, models: data.models, worker: { ...worker }, custom, error: '', busy: false });
    } catch (error) { workerError(error); }
  };
  const submitRetry = async () => {
    if (!retryDialog || retryDialog.busy) return;
    const dialog = retryDialog;
    if (dialog.custom && !dialog.worker.model.trim()) { setRetryDialog({ ...dialog, error: 'Enter a custom model ID.' }); return; }
    setRetryDialog({ ...dialog, busy: true, error: '' });
    try {
      const data = await readSettings();
      const current = data.started ? data.launchDefaults ?? data.defaults ?? data.settings : data.settings;
      const response = await post('__retry', { id: dialog.id, settings: { ...current, worker: { ...dialog.worker, name: dialog.worker.name.trim(), model: dialog.worker.model.trim() }, scope: 'work' } });
      if (!response.ok) throw new Error(await response.text());
      setRetryDialog(null);
    } catch (error) { setRetryDialog({ ...dialog, busy: false, error: error instanceof Error ? error.message : String(error) }); }
  };
  // Shutdown server: the server's own address (as the Dock app's Quit uses), not this room's.
  const shutdownServer = async () => {
    try {
      const response = await post('/__shutdown', {});
      if (response.status === 409) {
        if (window.confirm(await response.text())) { const retry = await post('/__shutdown?confirmed=yes', {}); if (!retry.ok) addStatus(await retry.text(), true); }
      } else if (!response.ok) addStatus(await response.text(), true);
    } catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); }
  };
  const serverChanged = () => { try { sessionStorage.setItem('next-composer-draft', draft.current); sessionStorage.setItem('next-work-draft', workDraft.current); } catch {} keepNoteDraft(); refresh(); };
  // View chat: pins a received line for this browser and shows its chat read-only; null goes back.
  const viewRemote = async (line: ReceivedLine | ViewedLine | null) => {
    try {
      const response = await post('__view', line ? { board: line.board, node: line.node } : { back: true });
      if (!response.ok) { addStatus(await response.text(), true); return; }
      const next = (await response.json() as ViewReply).viewing;
      const shown = next && next !== true ? next : null;
      remoteRef.current = shown; viewing.current = shown;
      setRemote(shown ? { line: shown, expired: false } : null);
      setViewLayout(shown ? { name: shown.name ?? undefined, board: shown.board } : null);
      setReceivedPeek(null); setFilePeek(null); setRowMenu(null);
      docRef.current = null; setDoc(null); setSubtab('explorer');
      offerEpoch.current++; setOffers([]);
      setMessages(shown ? shown.messages.filter((m) => !m.pass && !m.hidden) : liveMessages.current);
      if (shown) setExplorerMode('board');
    } catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); }
  };
  useEffect(() => {
    const timer = setInterval(async () => {
      if (!remoteRef.current) return;
      try { const response = await post('__view', { renew: true }); if (!response.ok) setRemote((r) => r && { ...r, expired: true }); } catch {}
    }, 30000);
    return () => clearInterval(timer);
  }, []);
  const received = remote ? remote.line : receivedPeek;
  useEffect(() => {
    if (!received) { setReceivedFiles([]); return; }
    let live = true;
    fetch('__rfiles?d=' + encodeURIComponent(received.board) + '&n=' + encodeURIComponent(received.node) + '&c=' + encodeURIComponent(received.commit || ''))
      .then((r) => r.json() as Promise<string[]>).then((files) => { if (live) setReceivedFiles(Array.isArray(files) ? files : []); }, () => { if (live) setReceivedFiles([]); });
    return () => { live = false; };
  }, [received?.board, received?.node, received?.commit]);
  // One menu open at a time, as on /__room: opening the room or server menu, Actions ▾ or a row ⋯ closes the others.
  useEffect(() => {
    const opened = (event: Event) => {
      const menu = event.target;
      if (!(menu instanceof HTMLDetailsElement) || !menu.open || !menu.matches('details.menu, details.actions-menu, details.row-menu')) return;
      for (const other of document.querySelectorAll<HTMLDetailsElement>('details.menu, details.actions-menu')) if (other !== menu) other.open = false;
      if (!menu.matches('details.row-menu')) setRowMenu(null);
    };
    document.addEventListener('toggle', opened, true);
    return () => document.removeEventListener('toggle', opened, true);
  }, []);
  // Unsaved notes are never dropped without asking: switching board or room waits for the answer.
  const notesGuard = (act: () => void, cancel?: () => void) => { if (notesApi.current) notesApi.current.guard(act, cancel); else act(); };
  useEffect(() => {
    const leave = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('.next-boards a[href]') : null;
      if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || !notesApi.current?.dirty()) return;
      event.preventDefault(); const url = link.href; notesApi.current.guard(() => navigate(url));
    };
    document.addEventListener('click', leave); return () => document.removeEventListener('click', leave);
  }, [navigate]);
  // The file name's ▾ menu: the shown file's siblings (files in its folder), to switch without
  // Explorer; a received snapshot's siblings come from that snapshot.
  const [siblings, setSiblings] = useState<{ path: string; label: string; cantShow: boolean; shown: boolean; received: boolean }[] | null>(null);
  const loadSiblings = async () => {
    const shown = docRef.current; setSiblings(null); if (!shown) return;
    const isReceived = shown.startsWith('__received/'), parts = shown.split('/');
    const prefix = isReceived ? parts.slice(0, 4).join('/') + '/' : '';
    const rel = shown.slice(prefix.length), folder = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : '';
    let files: string[] = [], unviewable = new Set<string>();
    try {
      if (isReceived) files = await (await fetch('__rfiles?d=' + encodeURIComponent(parts[1]) + '&n=' + encodeURIComponent(parts[2]) + '&c=' + encodeURIComponent(parts[3]))).json() as string[];
      else { const raw = await (await fetch('__files?detail=1')).json() as FileDetailsResponse | string[]; files = Array.isArray(raw) ? raw : raw.files; unviewable = new Set(Array.isArray(raw) ? [] : raw.unviewable); }
    } catch {}
    const binary = /\.(icns|ico|bmp|tiff?|heic|avif|zip|tar|gz|tgz|bz2|xz|7z|rar|zst|dmg|pkg|iso|bin|exe|dll|so|dylib|a|o|wasm|woff2?|ttf|otf|eot|mp3|wav|ogg|flac|m4a|aac|mp4|mov|webm|avi|mkv|sqlite3?|db|pyc|class|jar)$/i;
    setSiblings(files.filter((f) => f.startsWith(folder) && !f.slice(folder.length).includes('/')).sort().map((f) => {
      const cantShow = !isReceived && (unviewable.has(f) || binary.test(f)) || (isReceived && binary.test(f));
      return { path: prefix + f, label: f.slice(folder.length) + (cantShow ? " · can't be shown here" : ''), cantShow, shown: prefix + f === shown, received: isReceived };
    }));
  };
  const refreshWorker = () => { void post('__workerinfo', {}).catch(() => {}); };
  const actionReply = async <T,>(path: '__merge' | '__discard' | '__catchup', body: BoardActionRequest): Promise<T> => {
    const response = await post(path, body); if (!response.ok) throw new Error(await response.text()); return await response.json() as T;
  };
  const mergeResult = (name: string, result: MergeReply, changed: boolean, keepOpen = false) => {
    if ('catchUp' in result && result.catchUp) setBoardDialog({ kind: 'catchup', name, target: result.targetBranch, behind: result.behind, message: result.message, changed });
    else if ('preview' in result) setBoardDialog({ kind: 'merge', keepOpen, name, preview: result.preview, changed });
    else setBoardDialog(null);
  };
  const catchUp = async (name: string) => {
    try { const result = await actionReply<CatchUpReply>('__catchup', { name }); addStatus(`Queued catch-up with ${result.targetBranch} for ${name}. Review the report, then click Merge or Merge and Close again.`); }
    catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); refreshWorker(); }
  };
  const startBoardAction = async (kind: 'merge' | 'merge-only' | 'discard', name: string) => {
    if (actionsMenu.current) actionsMenu.current.open = false; setRowMenu(null);
    if ((kind === 'merge' || kind === 'merge-only') && workerInfo?.mergeable?.[name]?.catchUp) { await catchUp(name); return; }
    try {
      if (kind === 'merge') mergeResult(name, await actionReply<MergeReply>('__merge', { name }), false, false);
      else if (kind === 'merge-only') mergeResult(name, await actionReply<MergeReply>('__merge', { name, keepOpen: true }), false, true);
      else { const result = await actionReply<DiscardReply>('__discard', { name }); if ('preview' in result) setBoardDialog({ kind, name, preview: result.preview, changed: false }); }
    } catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); refreshWorker(); }
  };
  const confirmBoardAction = async () => {
    const dialog = boardDialog; if (!dialog || dialogBusy) return;
    setDialogBusy(true);
    try {
      if (dialog.kind === 'catchup') {
        setBoardDialog(null); await catchUp(dialog.name);
      } else if (dialog.kind === 'merge') {
        const body: BoardActionRequest = dialog.keepOpen ? { name: dialog.name, snapshot: dialog.preview.snapshot, keepOpen: true } : { name: dialog.name, snapshot: dialog.preview.snapshot };
        const result = await actionReply<MergeReply>('__merge', body);
        mergeResult(dialog.name, result, true, !!dialog.keepOpen);
      } else {
        const result = await actionReply<DiscardReply>('__discard', { name: dialog.name, snapshot: dialog.preview.snapshot });
        if ('preview' in result && result.changed) setBoardDialog({ kind: 'discard', name: dialog.name, preview: result.preview, changed: true }); else setBoardDialog(null);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (dialog.kind === 'catchup') { setBoardDialog(null); addStatus(message, true); }
      else setBoardDialog({ ...dialog, error: message });
      refreshWorker();
    }
    finally { setDialogBusy(false); }
  };
  const cancelClose = async (name: string) => {
    try { const response = await post('__cancelclose', { name }); if (!response.ok) throw new Error(await response.text()); }
    catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); }
  };
  const cancelBoardReturn = async (id: string) => {
    try { const response = await post('__cancelreturn', { id }); if (!response.ok) throw new Error(await response.text()); }
    catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); }
  };
  useEffect(() => {
    let last = -Infinity;
    const refresh = () => { if (document.visibilityState === 'hidden' || Date.now() - last < 5000) return; last = Date.now(); refreshWorker(); };
    window.addEventListener('focus', refresh); document.addEventListener('visibilitychange', refresh);
    return () => { window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, []);
  const send = async () => {
    let prepared = text;
    if (pointed.length && !text.trim().startsWith('/')) {
      prepared = text.trimEnd() + (text.trim() ? '\n' : '') + '[pointing at: ' + pointed.map((point) => point.text).join('; ') + ']';
      setPointed([]);
      // The legacy composer consumes the line immediately without attachments;
      // with attachments it remains editable until the request succeeds.
      setText(files.length ? prepared : '');
    }
    const value = prepared.trim();
    // As on /__room, a message without attachments doesn't wait for an earlier one: a second Enter
    // starts another request. The draft stays until its request succeeds, so the same text already
    // on its way isn't sent twice. A message with attachments waits for the one being saved.
    const plain = !files.length;
    if ((plain ? inFlight.current.has(value) : sending) || ended || (!value && !files.length) || (peek && (!value.startsWith('/') || files.length > 0))) return;
    const fail = (reason: string) => addStatus(`✗ ${reason} Nothing was sent.`, true);
    if (value === '/docs' && !files.length) { setSubtab('explorer'); openDocument(); void loadDetails(); setText(''); return; }
    if (files.length && value.startsWith('/')) return fail('Attachments go with a message, not a command.');
    const invalid = attachmentError(files);
    if (invalid) return fail(invalid);
    if (plain) inFlight.current.add(value); else setSending(true);
    try {
      const body: SayRequest = { text: value };
      if (choosingKind && !value.startsWith('/')) body.researchKind = researchKind;
      if (files.length) body.files = await encodeAttachments(files);
      let response = await post('__say', body);
      if (response.status === 409 && !files.length && (value === '/restart' || value === '/shutdown')) {
        if (!window.confirm(await response.text())) return;
        response = await post('__say', { text: value, confirmed: true });
      }
      if (!response.ok) { const error = await response.text(); addStatus(files.length ? `✗ ${error}` : error, true); return; }
      setText((current) => current === text || current === prepared ? '' : current); setFiles([]); setPointNotice(null);
    } catch (error) {
      fail(`Couldn't send${files.length ? ' the attachments' : ' the message'}: ${error instanceof Error ? error.message : String(error)}.`);
    } finally { if (plain) inFlight.current.delete(value); else setSending(false); }
  };

  useEffect(() => {
    const point = (event: MessageEvent<unknown>) => {
      if (event.origin !== location.origin || !frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data as Partial<PointMessage | VisibilityQueryMessage> | null;
      if (data?.type === 'agent-room:visibility?') {
        postDocVisibility(docShownRef.current);
        return;
      }
      if (data?.type !== 'agent-room:point' || typeof data.label !== 'string' || typeof data.text !== 'string') return;
      const label = data.label, text = data.text;
      if (data.kind === 'passage') {
        if (text.length > 4000) return;
        setPointed((previous) => [...previous.filter((item) => item.text !== text), { label: label.slice(0, 80), text }]);
        return;
      }
      setPointed((previous) => [...previous.filter((item) => item.label !== label), { label: label.slice(0, 80), text: text.slice(0, 300) }]);
    };
    const reference = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const ref = target.closest<HTMLElement>('.ref[data-ref]');
      if (!ref || !frame.current?.contentWindow) return;
      if (event.type === 'click') { openDocument(); setSubtab('document'); }
      const message: HighlightMessage = { type: 'agent-room:highlight', ref: ref.dataset.ref ?? '', on: event.type !== 'mouseout' };
      frame.current.contentWindow.postMessage(message, location.origin);
    };
    window.addEventListener('message', point);
    document.addEventListener('mouseover', reference); document.addEventListener('mouseout', reference); document.addEventListener('click', reference);
    return () => {
      window.removeEventListener('message', point);
      document.removeEventListener('mouseover', reference); document.removeEventListener('mouseout', reference); document.removeEventListener('click', reference);
    };
  }, []);

  useEffect(() => { postDocVisibility(docShown); }, [docShown]);

  const showFile = async (file: string, explicit = true) => {
    if (explicit && focusTargetRef.current === 'preview') { setFocusTarget(null); setFocusCollapsed(false); }
    if (explicit && phoneLayoutRef.current) { setPhoneMenuOpen(false); setPhonePane('side'); }
    setOffers([]); offerEpoch.current++;
    try { await post('__show', { file }); } catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); }
  };
  // As the legacy send: Restart and Shutdown warn about rooms still running a round or a worker
  // instruction (409), and go ahead only once the User confirms.
  const boardCommand = async (text: string) => {
    try {
      let response = await post('__say', { text });
      if (response.status === 409 && (text === '/restart' || text === '/shutdown')) {
        if (!window.confirm(await response.text())) return;
        response = await post('__say', { text, confirmed: true });
      }
      if (!response.ok) addStatus(await response.text(), true);
    }
    catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); }
  };
  const removeUnstartedBoard = async (url: string) => {
    const sayUrl = new URL('__say', new URL(url, location.href)).pathname;
    const state = busyState.current; state.posting++; updateBusy();
    try {
      const response = await fetch(sayUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-view-client': client.current }, body: JSON.stringify({ text: '/cancel' }) });
      if (!response.ok) addStatus((await response.text()).trim() || 'Could not remove board.', true);
    } catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); }
    finally { state.posting--; updateBusy(); }
  };
  const archiveBoard = async (path: string, ref: string) => {
    if (ended || pendingArchives.has(path)) return;
    setPendingArchives((previous) => new Set(previous).add(path));
    try {
      const response = await post('__say', { text: '/move ' + ref + ' archive' });
      if (response.ok) return;
      addStatus(await response.text(), true);
    } catch (error) { addStatus(error instanceof Error ? error.message : String(error), true); }
    setPendingArchives((previous) => { const next = new Set(previous); next.delete(path); return next; });
    void loadDetails();
  };
  const noteBrainstorm = useRef<string | null>(null);
  const createBoard = (command: string, noteText?: string) => {
    if (!room?.multi && room?.started && !armedCreation[command]) {
      setArmedCreation((previous) => ({ ...previous, [command]: true }));
      creationTimers.current[command] = setTimeout(() => { setArmedCreation((previous) => ({ ...previous, [command]: false })); delete creationTimers.current[command]; }, 4000);
      return;
    }
    if (noteText === undefined) { void boardCommand(command); return; }
    noteBrainstorm.current = noteText;
    void post('__say', { text: command }).then(async (response) => {
      if (!response.ok) { noteBrainstorm.current = null; addStatus(await response.text(), true); return; }
    }).catch((error) => { noteBrainstorm.current = null; addStatus(error instanceof Error ? error.message : String(error), true); });
  };
  const runAction = (key: string, command: string, confirm: boolean) => {
    if (confirm && !armedActions[key]) {
      setArmedActions((previous) => ({ ...previous, [key]: true }));
      actionTimers.current[key] = setTimeout(() => { setArmedActions((previous) => ({ ...previous, [key]: false })); delete actionTimers.current[key]; }, 4000);
      return;
    }
    if (actionsMenu.current) actionsMenu.current.open = false;
    void boardCommand(command);
  };
  const loadFiles = (): Promise<FilesResponse> => {
    if (fileLoad.current) return fileLoad.current;
    fileLoad.current = (async () => {
      try {
        const value: unknown = await (await fetch('__files')).json();
        const next = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
        knownFilesRef.current = next; setKnownFiles(next); return next;
      } catch { return knownFilesRef.current; }
      finally { fileLoad.current = null; }
    })();
    return fileLoad.current;
  };
  const loadDetails = async () => {
    try {
      const response = await fetch('__files?detail=1');
      if (!response.ok) return;
      const raw: FileDetailsResponse | string[] = await response.json();
      const value = Array.isArray(raw) ? { files: raw, unviewable: [], branch: null } : raw;
      if (Array.isArray(value?.files)) setFileDetails(value);
    } catch {}
  };
  const backToCurrent = async () => {
    preservePeekDoc.current = true;
    try {
      const response = await post('__say', { text: '/peek' });
      if (!response.ok) { preservePeekDoc.current = false; addStatus(await response.text(), true); return; }
      // Reset normally arrives first; retain the live transcript if the HTTP reply wins the race.
      if (peekRef.current) { peekRef.current = null; setPeek(null); setMessages(liveMessages.current); }
    } catch (error) { preservePeekDoc.current = false; addStatus(error instanceof Error ? error.message : String(error), true); }
  };

  useEffect(() => {
    let stamp: { file: string; time: string } | null = null;
    let mounted = true;
    const timer = setInterval(async () => {
      const shown = docRef.current;
      if (!shown || viewing.current || shown.startsWith('__received/') || /\.md$/i.test(shown)) return;
      let time: string;
      try { time = await (await fetch('__mtime?f=' + encodeURIComponent(shown), { cache: 'no-store' })).text(); } catch { return; }
      if (!mounted || shown !== docRef.current || time === 'false') return;
      if (stamp?.file === shown && stamp.time !== time) frame.current?.contentWindow?.location.reload();
      stamp = { file: shown, time };
    }, 2000);
    return () => { mounted = false; clearInterval(timer); };
  }, []);

  useEffect(() => {
    const state = busyState.current;
    const pin = (agent: string, error: string) => {
      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      setFailure((previous) => ({ agent, error, time, earlier: previous ? previous.earlier + 1 : 0 }));
    };
    const clearAutoDevFinishedNotice = () => {
      clearTimeout(autoDevFinishedTimer.current);
      autoDevFinishedTimer.current = undefined;
      setAutoDevFinishedNotice(false);
    };
    const events = new EventSource('__events');
    events.onmessage = ({ data }) => {
      const event = JSON.parse(data) as ScreenEvent;
      if ('webVersion' in event && event.webVersion && version && event.webVersion !== version) {
        try { sessionStorage.setItem('next-composer-draft', draft.current); sessionStorage.setItem('next-work-draft', workDraft.current); } catch {}
        keepNoteDraft(); refresh(); return;
      }
      if ((event.type === 'reset' || event.type === 'room') && event.room?.brainstorm && !event.room.active && noteBrainstorm.current !== null) {
        setText(noteBrainstorm.current); openService(null); noteBrainstorm.current = null;
      }
      const loadQueue = async () => {
        try {
          const response = await fetch('__queue');
          if (!response?.ok) return;
          const data = await response.json() as Partial<QueueData>;
          if (Array.isArray(data?.queuedBoards)) setQueuedBoards(data.queuedBoards);
        } catch {}
      };
      if (event.type === 'reset') {
        clearAutoDevFinishedNotice();
        setWorkerInfo(event.workerInfo ?? null);
        setMonitor(event.monitor ?? {}); setQuota({ gauges: event.quota, at: event.quotaAt });
        setWorkInput(!!event.workInput); setWorking(event.working ?? null); setRetryBusy(null);
        setWorkerMessages((event.worker ?? []).filter((m) => !('note' in m))); setWorkerHint(!event.worker?.length); setChatReset((n) => n + 1);
        for (const m of event.worker ?? []) if ('note' in m) addStatus(m.note, !!m.error, 'Worker');
        // The startup checks' summary, kept by the server for pages that connect after it was sent.
        const startup = event.startup;
        if (startup) setStatus((lines) => lines.some((l) => l.text === startup) ? lines : [...lines, { id: ++statusSeq.current, text: startup, error: true }].slice(-2));
        const nextPolicy = event.room?.boardPolicy;
        const nextKindPolicy = event.peek ? nextPolicy?.kinds[event.peek.kind] : nextPolicy?.current;
        const prevNoAgents = roomRef.current?.boardPolicy ? !roomRef.current.boardPolicy.current.hasAgents : false;
        if (nextKindPolicy && !nextKindPolicy.hasAgents) { tabRef.current = 'worker'; setTab('worker'); setWorkerNews(false); }
        else if (((nextKindPolicy && !nextKindPolicy.hasWorkerTab) || prevNoAgents) && tabRef.current === 'worker') { tabRef.current = 'discussion'; setTab('discussion'); }
        viewing.current = remoteRef.current ?? event.viewing;
        setViewLayout(remoteRef.current ? { name: remoteRef.current.name ?? undefined, board: remoteRef.current.board } : event.viewing && typeof event.viewing === 'object' ? event.viewing as { name?: string; board?: string } : null);
        setReplica(event.replica ?? null); setReplicaOff(event.replicaOff ?? null); setNewRoom(!!event.newRoom);
        roomRef.current = event.room; peekRef.current = event.peek ?? null;
        setRoom(event.room); setPeek(event.peek ?? null); setInput(event.input);
        if (event.peek) { setFilePeek(null); setExplorerMode('board'); void loadDetails(); }
        else if (event.room?.folder) { void loadDetails(); void loadQueue(); }
        if (!preservePeekDoc.current || event.peek) { docRef.current = event.doc ?? null; setDoc(event.doc ?? null); setSubtab(event.doc ? 'document' : 'explorer'); }
        if (!event.peek) preservePeekDoc.current = false;
        offerEpoch.current++; setOffers([]);
        const visible = event.messages.filter((m) => !m.pass && !m.hidden);
        if (!remoteRef.current) setMessages(visible);
        setPassedAgents(computePassedAgents(event.messages));
        if (!event.peek) { liveMessages.current = visible; if (visible.length || event.worker?.length) void loadFiles(); }
        setThinking(event.thinking ?? null); setYourTurn(!event.thinking);
        if (event.status) addStatus(event.status);
        state.command = !!event.busy; updateBusy();
      } else if (event.type === 'message') {
        if (event.message.speaker === 'User') { setYourTurn(false); setPassedAgents([]); offerEpoch.current++; setOffers([]); }
        else if (event.message.speaker) {
          const who = event.message.speaker, passed = !!event.message.pass;
          setPassedAgents((previous) => passed ? (previous.includes(who) ? previous : [...previous, who]) : previous.filter((n) => n !== who));
        }
        if (event.message.error) pin(event.message.speaker, event.message.errorText ?? '');
        if (!event.message.pass && !event.message.hidden) {
          const message = event.message;
          liveMessages.current = [...liveMessages.current, message];
          if (!peekRef.current && !remoteRef.current) {
            setMessages(liveMessages.current);
            if (message.speaker !== 'User' && focusModeRef.current && focusCollapsedRef.current) setFocusUnread((n) => n + 1);
            const eligible = message.speaker !== 'User' && message.speaker !== 'Relayed from discussion' && !message.error;
            const epoch = ++offerEpoch.current, active = roomRef.current?.active ?? null;
            void loadFiles().then((paths) => {
              if (!eligible || epoch !== offerEpoch.current || peekRef.current) return;
              const found = linkFiles(message.html, paths, active).found.filter((file) => file !== docRef.current).slice(0, 3);
              if (found.length && followRef.current && !focusModeRef.current) void showFile(found[0], false);
              else if (found.length) setOffers(found);
            });
          }
        }
      } else if (event.type === 'work') {
        if ('note' in event.message) addStatus(event.message.note, !!event.message.error, 'Worker'); // a marker or an error, as on /__room
        else if (!peekRef.current) {
          const message = event.message;
          setWorkerMessages((previous) => [...previous, message]);
          if (message.speaker !== 'User' && tabRef.current !== 'worker') setWorkerNews(true);
          if (message.speaker !== 'User' && focusModeRef.current && focusCollapsedRef.current) setFocusUnread((n) => n + 1);
          if (message.speaker === 'User') { offerEpoch.current++; setOffers([]); }
          const eligible = message.speaker !== 'User' && message.speaker !== 'Relayed from discussion' && !message.error;
          if (eligible) {
            const epoch = ++offerEpoch.current, active = roomRef.current?.active ?? null;
            void loadFiles().then((paths) => {
              if (epoch !== offerEpoch.current || peekRef.current) return;
              const found = linkFiles(message.html, paths, active).found.filter((file) => file !== docRef.current).slice(0, 3);
              if (found.length && followRef.current && !focusModeRef.current) void showFile(found[0], false); else if (found.length) setOffers(found);
            });
          } else void loadFiles();
        }
      } else if (event.type === 'agent-failure') {
        pin(event.agent, event.error);
      } else if (event.type === 'checkpoint') {
        voiceAnnouncerRef.current?.announce(event);
      } else if (event.type === 'thinking') {
        setThinking(event.name); if (event.name) { setYourTurn(false); clearAutoDevFinishedNotice(); }
      } else if (event.type === 'turn') {
        setThinking(null); setYourTurn(true); addStatus(event.text);
      } else if (event.type === 'note') {
        addStatus(event.text, !!event.error);
        if (event.error && pendingArchivesRef.current.size) { setPendingArchives(new Set()); void loadDetails(); }
      } else if (event.type === 'busy') {
        state.command = event.on; updateBusy();
      } else if (event.type === 'working') {
        setWorking(event.name);
      } else if (event.type === 'schedule') {
        if (serviceRef.current === 'schedule') setScheduleReload((n) => n + 1); // only while it is shown
      } else if (event.type === 'queue') {
        void loadQueue();
      } else if (event.type === 'replica') {
        setReplica(event.replica);
      } else if (event.type === 'quota') {
        setQuota({ gauges: event.gauges, at: event.at });
      } else if (event.type === 'monitor') {
        setMonitor(event.monitor ?? {}); setMonitorTick((n) => n + 1);
      } else if (event.type === 'workerinfo') {
        setWorkerInfo(event.info);
      } else if (event.type === 'doc') {
        docRef.current = event.file; setDoc(event.file);
        if (focusTargetRef.current === 'document') {
          if (event.file) setSubtab('document');
          else { setFocusTarget(null); setFocusCollapsed(false); setSubtab('explorer'); }
        } else if (!focusTargetRef.current) {
          setSubtab(event.file ? 'document' : 'explorer'); if (event.file && !event.background) openDocument();
        }
      } else if (event.type === 'room') {
        const prevRoom = roomRef.current;
        const changed = !!prevRoom && prevRoom.active !== event.room.active;
        const prevAutoDevStatus = prevRoom?.autoDev?.status ?? null;
        const nextAutoDevStatus = event.room.autoDev?.status ?? null;
        if (changed || nextAutoDevStatus !== 'finished') {
          clearAutoDevFinishedNotice();
        } else if (prevRoom && prevAutoDevStatus !== 'finished') {
          clearTimeout(autoDevFinishedTimer.current);
          setAutoDevFinishedNotice(true);
          autoDevFinishedTimer.current = setTimeout(() => {
            autoDevFinishedTimer.current = undefined;
            setAutoDevFinishedNotice(false);
          }, AUTO_DEV_FINISHED_MS);
        }
        const wasNoAgents = prevRoom?.boardPolicy ? !prevRoom.boardPolicy.current.hasAgents : false;
        if (changed && peekRef.current) {
          peekRef.current = null; setPeek(null); setMessages([]); liveMessages.current = []; offerEpoch.current++; setOffers([]);
        }
        if (changed) { setFilePeek(null); setPassedAgents([]); }
        roomRef.current = event.room; setRoom(event.room); setRetryBusy(null); if (event.room.folder) void loadDetails();
        const nextCur = event.room.boardPolicy?.current;
        if (nextCur && !nextCur.hasAgents && !peekRef.current) { tabRef.current = 'worker'; setTab('worker'); setWorkerNews(false); }
        else if (nextCur && (!nextCur.hasWorkerTab || (wasNoAgents && nextCur.hasAgents)) && tabRef.current === 'worker' && !peekRef.current) { tabRef.current = 'discussion'; setTab('discussion'); }
      } else if (event.type === 'files') {
        setSubtab('explorer'); void loadDetails();
      } else if (event.type === 'moved') {
        setPendingArchives((previous) => { const next = new Set(previous); next.delete(event.from); return next; });
        const folder = roomRef.current?.folder;
        if (folder && event.from) {
          removeFromBoardOrder(folder, event.from);
          setOrderSync((n) => n + 1);
        }
        void loadDetails();
      } else if (event.type === 'goto') {
        if (noteBrainstorm.current !== null) {
          const kept = keepNoteDraft();
          try { sessionStorage.setItem('next-notes-hidden', '1'); sessionStorage.setItem('next-composer-draft', noteBrainstorm.current); } catch {}
          if (kept) notesApi.current?.allowLeave(); noteBrainstorm.current = null;
        }
        navigate(event.url);
      } else if (event.type === 'ended') {
        setEnded(true); addStatus('This room has ended. You can close this window.'); events.close();
      } else if (event.type === 'restarting') {
        setEnded(true); setRestarting(true); state.command = true; updateBusy(); addStatus('Restarting the server: this page reloads when the new one answers.'); events.close();
      }
    };
    return () => { events.close(); clearTimeout(state.show); clearTimeout(state.fail); state.show = undefined; state.fail = undefined; clearTimeout(autoDevFinishedTimer.current); autoDevFinishedTimer.current = undefined; };
  }, [version, refresh, navigate]);

  const isDataAnalysis = room?.roomType === 'data-analysis';
  const policy = room?.boardPolicy ?? null;
  const onPorch = policy?.current.kind === 'porch';
  const canCreate = (kind: BoardKind) => !!policy?.creatable.includes(kind);
  const title = (remote ? displayTitle(remote.line.name ?? undefined, remote.line.title ?? undefined) : displayTitle(peek?.name ?? room?.active?.split('/').at(-1), peek?.title ?? room?.board)) || 'agent-room';
  const titleKind = title === 'agent-room' ? null : remote ? remote.line.kind ?? null : peek ? peek.kind ?? null : policy?.current.kind ?? null;
  const titleIcon = titleKind ? BOARD_ICONS.get(titleKind) ?? null : null;
  const receivedTime = (at: string | null | undefined) => at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'time unavailable';
  const ownLine = remote && replica ? Object.values(replica.own).find((line) => line.board === remote.line.board) : undefined;
  const newerLine = remote && replica?.received.find((line) => line.board === remote.line.board && line.node === remote.line.node && line.commit !== remote.line.commit);
  const busyWorkers = (room?.open ?? []).filter((entry) => entry.working);
  // A board that becomes fresh opens its members panel, also when that happened during a Peek (the
  // panel isn't shown then): the request waits for the panel (setRoom's fresh on /__room).
  if (room?.fresh && !wasFresh.current && !room.workbench) membersOpen.current = true;
  wasFresh.current = !!room?.fresh;
  const turnVisible = !!room?.started && yourTurn && !thinking && !peek && !remote && room.autoDev?.status !== 'running';
  const base = filePeek?.path ?? peek?.path ?? room?.active ?? null;
  const rootMode = explorerMode === 'root' || !base;
  const canOpenInFinder = isLocalPage && !!room && !(received && explorerMode !== 'root');
  const treeFiles = rootMode ? (fileDetails?.files ?? []).filter((file) => !inBoard(file)) : (fileDetails?.files ?? []).filter((file) => file.startsWith(base + '/')).map((file) => file.slice(base!.length + 1));
  const namesUnder = (prefix: string) => [...new Set((fileDetails?.files ?? []).filter((f) => f.startsWith(prefix + '/')).map((f) => f.slice(prefix.length + 1).split('/')).filter((parts) => parts.length > 1 && /^\d{4}-\d{2}-\d{2}-/.test(parts[0])).map((parts) => parts[0]))].sort((a, b) => b.localeCompare(a));
  // The ⚙ Providers tooltip: this board's CLI sessions at a glance (full IDs are in the settings panels).
  const sessionLabel = (s: CliSession) => `${s.name} · ${s.provider} · ${s.id ? s.id.slice(0, 8) + '…' : 'No session yet'}`;
  const sessionList = room?.cliSessions ? [...room.cliSessions.agents.map(sessionLabel), ...(room.cliSessions.worker?.id ? [sessionLabel(room.cliSessions.worker)] : [])] : [];
  const sessionLines = sessionList.length ? sessionList : null;
  const boardTitle = (name: string, path: string, brainstorm: boolean) => displayTitle(name, room?.open?.find((entry) => entry.active === path)?.title ?? (room?.active === path ? room.board : undefined) ?? room?.checkpoints?.find((entry) => entry.name === (brainstorm ? 'brainstorms/' + name : name))?.title);
  // Document's path line (docLabel): the discussion (current, peeked or received) or "Room checkout",
  // plus the file's path inside it; the browser tab is named after it, or after the board.
  const docLabel = (file: string | null) => {
    if (!file) return 'No document shown.';
    if (file.startsWith('__received/')) {
      const [, d, node, , ...rest] = file.split('/');
      const rec = replica?.received.find((l) => l.board === d && l.node === node), mine = received?.board === d ? received : null;
      return displayTitle((mine?.name || rec?.local || rec?.name || d) ?? undefined, (mine?.title || rec?.title) ?? undefined) + ' · ' + rest.join('/');
    }
    if (file.startsWith('porch/')) return 'The Porch · ' + file.slice('porch/'.length);
    const p = file.split('/'), dated = (n: string | undefined) => /^\d{4}-\d{2}-\d{2}-/.test(n ?? '');
    if ((p[0] === 'discussions' || p[0] === 'brainstorms') && p.length >= 3 && dated(p[1])) return boardTitle(p[1], p[0] + '/' + p[1], p[0] === 'brainstorms') + ' · ' + p.slice(2).join('/');
    if ((p[0] === 'discussions' || p[0] === 'brainstorms') && p.length >= 4 && (p[1] === 'archive' || p[1] === 'deferred') && dated(p[2])) return boardTitle(p[2], p.slice(0, 3).join('/'), p[0] === 'brainstorms') + ' · ' + p.slice(3).join('/');
    return 'Room checkout · ' + file;
  };
  const tabTitle = doc ? docLabel(doc) + ' · agent-room' : title !== 'agent-room' && (remote || peek || room?.active || room?.brainstorm || room?.workbench || onPorch) ? title + ' · agent-room' : 'agent-room';
  useEffect(() => { document.title = tabTitle; }, [tabTitle]);
  // Send to agents, on a transcript of an earlier session (not this one): a normal message asking
  // the agents to read it as background; its old sessions are not resumed.
  const docParts = doc ? doc.split('/') : [];
  const transcriptDoc = !!doc && docParts.length >= 3 && docParts.length <= 5 && (docParts[0] === 'discussions' || docParts[0] === 'brainstorms' || docParts[0] === 'porch') && docParts.at(-2) === 'transcripts' && docParts.at(-1)!.endsWith('.md')
    && !!room && !room.workbench && doc !== room.transcript && !remote && input;
  const mergeControls = (name: string) => {
    const info = workerInfo?.mergeable?.[name], discardable = workerInfo?.discardable?.includes(name);
    const target = info?.targetBranch;
    const catchUpTip = `Ask the worker to merge ${target} into worker/${name} and run tests; nothing merges into ${target} automatically.`;
    const mergeOnlyTip = info?.canMerge ? `Merge worker/${name} into ${target}, keeping the board, worktree, branch and worker session open (nothing is pushed).` : info?.disabledReason || 'Cannot Merge yet.';
    const closeMergeTip = info?.canMerge ? `Merge worker/${name} into ${target}, remove the worktree and branch, close, and push ${target}.` : info?.disabledReason || 'Cannot Merge and Close yet.';
    return <>{info && (info.catchUp
      ? <button type="button" title={catchUpTip} onClick={() => void startBoardAction('merge', name)}>{'Catch up with ' + target}</button>
      : <><button type="button" disabled={!info.canMerge} title={mergeOnlyTip} onClick={() => void startBoardAction('merge-only', name)}>Merge</button><button type="button" disabled={!info.canMerge} title={closeMergeTip} onClick={() => void startBoardAction('merge', name)}>Merge and Close</button></>
    )}{discardable && <button type="button" title="Close this sprint and discard its worker worktree and branch (asks to confirm with a list of what will be lost)." onClick={() => void startBoardAction('discard', name)}>Close and Discard</button>}</>;
  };
  const scrollToWorkerReply = (replyId?: string | null) => {
    if (!replyId) return;
    const match = Array.from(document.querySelectorAll('#wchat [data-reply-id]')).find((el) => el.getAttribute('data-reply-id') === replyId);
    match?.scrollIntoView?.({ block: 'center' });
  };
  useEffect(() => {
    const target = pendingWorkerTarget.current;
    if (!target) return;
    const activePath = peek ? peek.path : room?.active;
    if (activePath !== target.path) return;
    const canShowWorker = peek
      ? Array.isArray(peek.worker) && !!policy?.kinds[peek.kind]?.hasWorkerTab
      : !!policy?.current.hasWorkerTab;
    if (!canShowWorker) {
      if (peek && tab === 'worker' && policy?.kinds[peek.kind]?.hasAgents) {
        tabRef.current = 'discussion'; setTab('discussion');
      }
      pendingWorkerTarget.current = null;
      return;
    }
    if (tab !== 'worker') {
      tabRef.current = 'worker'; setTab('worker'); setWorkerNews(false); refreshWorker();
      return;
    }
    scrollToWorkerReply(target.replyId);
    pendingWorkerTarget.current = null;
  }, [room?.active, peek, tab, workerMessages, policy]);
  const activateBoard = ({ path, name, label, brainstorm, archived, ref, openUrl }: {
    path: string; name: string; label: string; brainstorm: boolean; archived: boolean; ref: string; openUrl?: string | null;
  }) => {
    const current = room?.active === path;
    if (current) { if (peekRef.current) void backToCurrent(); else setFilePeek(null); return; }
    if (openUrl) { notesGuard(() => navigate(openUrl)); return; }
    const closed = brainstorm ? true : !!room?.closedBoards?.includes(name);
    if (closed || brainstorm) { setExplorerMode('board'); setSubtab('explorer'); void boardCommand('/peek ' + ref); }
    else if (!archived && input && !viewing.current) void boardCommand('/resume ' + ref);
    else { setFilePeek({ path, name, title: label, readonly: archived }); setExplorerMode('board'); setSubtab('explorer'); }
  };
  const openBoardWorker = (target: { path: string; name: string; label: string; brainstorm: boolean; archived: boolean; ref: string; openUrl?: string | null }, replyId?: string | null) => {
    const cleanReplyId = replyId?.trim() || null;
    if (peekRef.current && peekRef.current.path === target.path) {
      const canShowPeekWorker = Array.isArray(peekRef.current.worker) && !!policy?.kinds[peekRef.current.kind]?.hasWorkerTab;
      if (!canShowPeekWorker) {
        pendingWorkerTarget.current = null;
        if (tabRef.current === 'worker' && policy?.kinds[peekRef.current.kind]?.hasAgents) {
          tabRef.current = 'discussion'; setTab('discussion');
        }
        return;
      }
      if (tabRef.current === 'worker') {
        pendingWorkerTarget.current = null;
        scrollToWorkerReply(cleanReplyId);
      } else {
        pendingWorkerTarget.current = { path: target.path, replyId: cleanReplyId };
        tabRef.current = 'worker'; setTab('worker'); setWorkerNews(false); refreshWorker();
      }
      return;
    }
    const activePath = peekRef.current ? peekRef.current.path : room?.active;
    if (activePath === target.path && !peekRef.current) {
      setFilePeek(null);
      if (!policy?.current.hasWorkerTab) {
        pendingWorkerTarget.current = null;
        return;
      }
      if (tabRef.current === 'worker') {
        pendingWorkerTarget.current = null;
        scrollToWorkerReply(cleanReplyId);
      } else {
        pendingWorkerTarget.current = { path: target.path, replyId: cleanReplyId };
        tabRef.current = 'worker'; setTab('worker'); setWorkerNews(false); refreshWorker();
      }
      return;
    }
    if (target.openUrl) {
      try { sessionStorage.setItem(WORKER_TARGET_KEY, JSON.stringify({ path: target.path, replyId: cleanReplyId })); } catch {}
      activateBoard(target);
      return;
    }
    const closed = target.brainstorm ? true : !!room?.closedBoards?.includes(target.name);
    const willFilePeek = !closed && !target.brainstorm && (target.archived || !input || !!viewing.current);
    pendingWorkerTarget.current = willFilePeek ? null : { path: target.path, replyId: cleanReplyId };
    activateBoard(target);
  };
  const showPorch = () => { if (!onPorch) void boardCommand('/porch'); else if (peekRef.current) void backToCurrent(); else setFilePeek(null); };
  const describeSourceBoard = (src: Extract<ContinuedFromInfo, { status: 'available' }>) => {
    if (src.kind === 'porch') {
      const url = onPorch ? null : room?.open?.find((entry) => entry.kind === 'porch')?.url ?? src.url;
      return { openUrl: url, tip: onPorch ? 'The Porch is the current board' : 'Open the Porch', open: url ? () => notesGuard(() => navigate(url)) : showPorch };
    }
    const parts = src.ref.split('/');
    const name = parts.at(-1) ?? src.ref;
    const brainstorm = src.kind === 'brainstorm';
    const archived = parts.length === 3 && (parts[1] === 'archive' || parts[1] === 'deferred');
    const isCurrent = room?.active === src.ref;
    const openEntry = room?.open?.find((entry) => entry.active === src.ref && !entry.current);
    const openUrl = isCurrent ? null : (openEntry?.url ?? (room?.closedBoards?.includes(name) ? null : src.url ?? null));
    const closed = brainstorm ? !openUrl : !!room?.closedBoards?.includes(name);
    const tip = isCurrent ? `Current board (${src.ref})` : openUrl ? `Open ${src.ref}` : closed || brainstorm ? `Peek at ${src.ref} (read-only)` : `Continue ${src.ref}`;
    const open = () => activateBoard({ path: src.ref, name, label: src.title, brainstorm, archived, ref: src.peekRef, openUrl });
    return { openUrl, tip, open };
  };
  const boards = namesUnder('discussions'), brainstorms = namesUnder('brainstorms');
  const research = boards.filter((name) => room?.researches?.includes(name));
  const analysis = boards.filter((name) => room?.analyses?.includes(name) && !room?.researches?.includes(name));
  const foundSprints = boards.filter((name) => !room?.researches?.includes(name) && !room?.analyses?.includes(name));
  const remoteOnly = replica ? replica.received.filter((line) => !line.local && !foundSprints.some((name) => replica.own[name]?.board === line.board)) : [];
  const canAddBoards = !!(room && input && !ended && !peek && !viewLayout); // canAct, defined further down
  const inactive = ['archive', 'deferred'].flatMap((section) => ['discussions', 'brainstorms'].flatMap((kind) => namesUnder(`${kind}/${section}`).map((name) => ({ name, path: `${kind}/${section}/${name}`, brainstorm: kind === 'brainstorms' }))));
  const sectionToggle = (key: string, open: boolean) => setBoardSections((previous) => { if (previous.has(key) === open) return previous; const next = new Set(previous); if (open) next.add(key); else next.delete(key); return next; });
  const resolveScheduledBoard = (boardRef: string): { path: string; open: () => void; openWorker: (replyId?: string | null) => void } | null => {
    const normalized = boardRef.trim().replace(/\/+$/, '');
    if (!normalized) return null;
    type Candidate = { name: string; path: string; brainstorm: boolean; archived: boolean };
    const known = new Map<string, Candidate>();
    const add = (c: Candidate) => { if (!known.has(c.path)) known.set(c.path, c); };
    for (const name of boards) add({ name, path: 'discussions/' + name, brainstorm: false, archived: false });
    for (const name of brainstorms) add({ name, path: 'brainstorms/' + name, brainstorm: true, archived: false });
    for (const item of inactive) add({ name: item.name, path: item.path, brainstorm: item.brainstorm, archived: true });
    const addFromPath = (p?: string | null) => {
      if (!p) return;
      const parts = p.split('/');
      if ((parts[0] !== 'discussions' && parts[0] !== 'brainstorms') || parts.length < 2) return;
      const brainstorm = parts[0] === 'brainstorms';
      const archived = parts.length === 3 && (parts[1] === 'archive' || parts[1] === 'deferred');
      add({ name: parts.at(-1)!, path: p, brainstorm, archived });
    };
    addFromPath(room?.active);
    for (const entry of room?.open ?? []) addFromPath(entry.active);

    const all = [...known.values()];
    let target: Candidate | null = known.get(normalized) ?? null;
    if (!target) {
      const parts = normalized.split('/');
      const root = parts[0] === 'discussions' || parts[0] === 'brainstorms' ? parts[0] : null;
      const name = parts.at(-1)!;
      if (root) {
        const sameRoot = all.filter((c) => (c.brainstorm ? 'brainstorms' : 'discussions') === root && c.name === name);
        if (sameRoot.length === 1) target = sameRoot[0];
      }
      if (!target) {
        const byName = all.filter((c) => c.name === name);
        if (byName.length === 1) target = byName[0];
      }
    }
    if (!target) return null;

    const { name, path, brainstorm, archived } = target;
    const openEntry = room?.open?.find((entry) => entry.active === path && !entry.current);
    const ref = brainstorm ? path : archived ? path.slice('discussions/'.length) : name;
    const label = boardTitle(name, path, brainstorm);
    const sectionKey = archived
      ? 'archived-deferred'
      : brainstorm
        ? 'brainstorms'
        : room?.researches?.includes(name)
          ? 'research'
          : room?.analyses?.includes(name)
            ? 'analysis'
            : 'sprints';
    return {
      path,
      open: () => {
        openService(null);
        setBoardsClosed(false);
        refreshWorker();
        try { localStorage.setItem('agent-room:list-collapsed', '0'); } catch {}
        sectionToggle(sectionKey, true);
        activateBoard({ path, name, label, brainstorm, archived, ref, openUrl: openEntry?.url ?? null });
      },
      openWorker: (replyId?: string | null) => {
        openService(null);
        setBoardsClosed(false);
        refreshWorker();
        try { localStorage.setItem('agent-room:list-collapsed', '0'); } catch {}
        sectionToggle(sectionKey, true);
        openBoardWorker({ path, name, label, brainstorm, archived, ref, openUrl: openEntry?.url ?? null }, replyId);
      },
    };
  };
  const canAct = !!(room && input && !peek && !viewLayout);
  const autoDev = canAct && policy?.current.hasAgents ? room?.autoDev : null;
  const summaryIndex = messages.findLastIndex((message) => message.outcome === 'agreed');
  const canSummary = !!(room && !peek && !viewLayout && policy?.current.canSummarize);
  const canClose = !!(canAct && policy?.current.canClose);
  const canCancel = !!(canAct && policy?.current.canCancel);
  const currentConversions = canAct ? (policy?.current.conversions ?? []) : [];
  const startAnew = canAct ? policy?.current.startAnew ?? null : null;
  const messageHint = `Message to the agents… (Enter sends, Shift+Enter for a new line). @name for one agent; /docs, ${onPorch ? '' : '/summary, '}/usage, /reload, /quit, /shutdown`;
  const hasBoardActions = canSummary || !!startAnew || (!!room?.active && currentConversions.length > 0) || canClose;
  const creationActions = canAct ? BOARD_CREATION_ACTIONS.filter(([kind]) => canCreate(kind)) : [];
  const hasCreationActions = creationActions.length > 0;
  const showTalkTab = peek ? !!policy?.kinds[peek.kind]?.hasAgents : !!policy?.current.hasAgents;
  const showWorkTab = peek ? !!policy?.kinds[peek.kind]?.hasWorkerTab : !!policy?.current.hasWorkerTab;
  // The status line under the title, for the selected tab (talkStatus on /__room): the closing
  // phase, a closed-board peek, the worker's state on the Worker tab, a peer view, who is thinking, or your turn.
  const peeking = !!(peek || filePeek || (receivedPeek && !remote));
  const leavePeek = () => {
    if (receivedPeek && !remote) setReceivedPeek(null);
    else if (peek) void backToCurrent();
    else setFilePeek(null);
  };
  const closingNow = !peek && !remote && room && !room.brainstorm && room.active?.startsWith('discussions/') ? room.closingBoards?.[room.active.slice('discussions/'.length)] ?? null : null;
  const waitingForFirstMessage = !!(room && !peek && !remote && !viewLayout && !room.active && !thinking);
  const discussionKind = room?.brainstorm ? 'brainstorm' : room?.research ? 'research board' : room?.analysis ? 'analysis board' : 'sprint';
  const showAutoDevFinished = autoDev?.status === 'finished' && autoDevFinishedNotice;
  const activeBoardStatus = room?.active
    ? boardRowStatus(boardRowStatusInput(room, workerInfo, {
        name: room.active.split('/').at(-1)!,
        path: room.active,
        brainstorm: !!room.brainstorm || room.active.startsWith('brainstorms/'),
        archived: false,
      }))
    : null;
  const headerBoardStatus = autoDev?.status !== 'paused' && activeBoardStatus && HEADER_BOARD_STATES.has(activeBoardStatus.state)
    ? activeBoardStatus
    : null;
  const showHeaderBoardStatus = !closingNow && !peek && !waitingForFirstMessage && tab !== 'worker' && !!room
    && !(remote || viewLayout) && !thinking && room.autoDev?.status !== 'running' && !showAutoDevFinished
    && turnVisible && !!headerBoardStatus;
  const discStatus = closingNow === 'waiting' ? 'closing · waiting for worker' : closingNow === 'writing' ? 'closing · writing statement'
    : peek ? 'Peeking · read-only'
    : waitingForFirstMessage ? `New · waiting for first ${room.workbench ? 'instruction' : 'message'}`
    : tab === 'worker' ? (working ? working + ' is working' : 'idle') : !room ? ''
    : remote || viewLayout ? 'read-only' : thinking ? thinking + ' is thinking'
    : room.autoDev?.status === 'running' || showAutoDevFinished ? ''
    : turnVisible ? (headerBoardStatus ? headerBoardStatus.text : 'your turn') : '';
  const discStatusTooltip = showHeaderBoardStatus ? headerBoardStatus?.tooltip : undefined;
  const lane = policy?.current.hasWorker && room?.active?.startsWith('discussions/') ? room.active.slice('discussions/'.length) : null;
  const closeLabel = room?.brainstorm ? 'Close brainstorm' : (room?.research || room?.analysis) ? 'Close' : lane && workerInfo?.pending?.some((item) => item.lane === lane) ? 'Close with pending work' : 'Close';
  const reveal = async () => {
    openDocument(); setSubtab('explorer');
    const file = docRef.current, prefix = rootMode ? '' : base;
    if (file && !file.startsWith('__received/') && !viewing.current && (rootMode ? !inBoard(file) : !!prefix && file.startsWith(prefix + '/'))) {
      const parts = file.split('/'); setExpanded((previous) => { const next = new Set(previous); for (let i = 1; i < parts.length; i++) next.add(parts.slice(0, i).join('/')); return next; });
    }
    await loadDetails();
    requestAnimationFrame(() => explorer.current?.querySelector<HTMLElement>('.shown')?.scrollIntoView?.({ block: 'center' }));
  };
  const roomName = room?.folder?.replace(/[/]+$/, '').split('/').pop() || room?.folder || 'agent-room';
  const focusDocPath = doc ? (doc.startsWith('__received/') ? doc.split('/').slice(4).join('/') : doc) : null;
  const providerWarning = Object.keys(monitor).some((p) => providerHealth(monitor, p)?.level);
  const hasUnseenError = status.some((line) => line.error && line.id > headerSeenStatusId);
  const headerAlerts: string[] = [];
  if (failure) headerAlerts.push(`${failure.agent} failed`);
  if (hasUnseenError) headerAlerts.push('error message');
  if (providerWarning) headerAlerts.push('provider health warning');
  if (peerWarning) headerAlerts.push(peerWarning);
  const headerWarning = headerCollapsed && headerAlerts.length > 0;
  const headerToggleLabel = !headerCollapsed
    ? 'Collapse header'
    : headerWarning
      ? `Expand header (${headerAlerts.join(', ')})`
      : 'Expand header';
  const activityEmpty = !failure && status.length === 0 && busyWorkers.length === 0;
  const busyBar = busy && <div id="busy" className={headerCollapsed ? 'header-collapsed-busy' : undefined} aria-label="Busy" data-state={busy}><span hidden>{busy === 'on' ? 'Working…' : 'Action failed'}</span></div>;
  const discValue = text.trim();
  const discSendDisabled = ended || sending || (!discValue && !files.length && !pointed.length) || (!!peek && (!discValue.startsWith('/') || files.length > 0));
  const workSendDisabled = workerInputDisabled || sendingWorkFiles || (!workText.trim() && !(room?.workbench && workFiles.length > 0));
  const continuedFrom = !peek && !remote ? room?.continuedFrom ?? null : null;
  const waitingReturns: WaitingReturnInfo[] = !peek && !remote ? (room?.waitingReturns ?? []) : [];
  const renderWaitingReturns = (inMenu: boolean) => {
    if (!waitingReturns.length) return null;
    const closeActions = () => { if (inMenu && actionsMenu.current) actionsMenu.current.open = false; };
    return (
      <span id={inMenu ? undefined : 'disc-waiting-returns'} className="waiting-returns">
        {waitingReturns.map((item) => {
          const openUrl = item.url;
          const label = `Waiting for ${item.childTitle}`;
          const link = openUrl ? (
            <a
              href={openUrl}
              className="waiting-return-link"
              title={`Open ${item.childTitle} (${item.childRef})`}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                closeActions();
                returnToPhoneChat();
                notesGuard(() => navigate(openUrl));
              }}
            >
              {label}
            </a>
          ) : (
            <button
              type="button"
              className="waiting-return-link"
              title={`Open ${item.childTitle} (${item.childRef})`}
              onClick={() => {
                closeActions();
                returnToPhoneChat();
                void boardCommand('/resume ' + (item.childRef.startsWith('discussions/') ? item.childRef.slice('discussions/'.length) : item.childRef));
              }}
            >
              {label}
            </button>
          );
          return (
            <span key={item.id} className="waiting-return-pill">
              {link}
              {canAct && (
                <button
                  type="button"
                  className="waiting-return-cancel"
                  aria-label={`Cancel waiting for ${item.childTitle}`}
                  title="Stop waiting for this board's result (keeps the board)"
                  onClick={() => { closeActions(); void cancelBoardReturn(item.id); }}
                >
                  Cancel
                </button>
              )}
            </span>
          );
        })}
      </span>
    );
  };
  const rawTrail: BoardTrail | null = remote ? null : peek ? (peek.trail ?? null) : (room?.trail ?? null);
  const visibleTrail: BoardTrail | null = (() => {
    if (!rawTrail || (rawTrail.earlier.length === 0 && rawTrail.later.length === 0)) return null;
    if (!peek && continuedFrom && rawTrail.later.length === 0 && rawTrail.earlier.length === 1 && rawTrail.earlier[0].verb === 'continued from') {
      return null;
    }
    return rawTrail;
  })();
  const renderContinuedFrom = (inMenu = false) => {
    if (!continuedFrom) return null;
    if (continuedFrom.status === 'unavailable') {
      return <span id="disc-continued-from" className="continued-from unavailable" title={`Source unavailable (${continuedFrom.from})`}>Source unavailable</span>;
    }
    const { openUrl, tip, open } = describeSourceBoard(continuedFrom);
    const closeActions = () => { if (inMenu && actionsMenu.current) actionsMenu.current.open = false; };
    if (openUrl) {
      return <a id="disc-continued-from" className="continued-from" href={openUrl} title={tip} onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        closeActions();
        open();
      }}>Continued from {continuedFrom.title}</a>;
    }
    return <button type="button" id="disc-continued-from" className="continued-from" title={tip} onClick={() => { closeActions(); open(); }}>Continued from {continuedFrom.title}</button>;
  };
  const renderTrail = (inMenu = false) => {
    if (!visibleTrail) return null;
    const earlierCount = visibleTrail.earlier.length;
    const laterCount = visibleTrail.later.length;
    const laterChanges = visibleTrail.later.filter((entry) => entry.verb === 'changes').length;
    const parts: string[] = [];
    if (earlierCount > 0) parts.push(`${earlierCount} earlier`);
    if (laterCount > 0) {
      if (laterChanges > 0) {
        parts.push(laterChanges === laterCount ? `⚠ changed by ${laterChanges} later` : `⚠ changed by ${laterChanges} of ${laterCount} later`);
      } else {
        parts.push(`${laterCount} later`);
      }
    }
    const summaryLabel = `Trail: ${parts.join(' · ')}`;
    const laterSorted = [...visibleTrail.later].sort((a, b) => (a.verb === 'changes' ? 0 : 1) - (b.verb === 'changes' ? 0 : 1));
    const groups: { key: 'earlier' | 'later'; label: string; items: TrailEntry[] }[] = laterChanges > 0
      ? [
          ...(laterSorted.length ? [{ key: 'later' as const, label: 'Later', items: laterSorted }] : []),
          ...(visibleTrail.earlier.length ? [{ key: 'earlier' as const, label: 'Earlier', items: visibleTrail.earlier }] : []),
        ]
      : [
          ...(visibleTrail.earlier.length ? [{ key: 'earlier' as const, label: 'Earlier', items: visibleTrail.earlier }] : []),
          ...(laterSorted.length ? [{ key: 'later' as const, label: 'Later', items: laterSorted }] : []),
        ];
    const closeMenu = () => {
      if (inMenu) { if (actionsMenu.current) actionsMenu.current.open = false; }
      else if (trailMenu.current) trailMenu.current.open = false;
    };
    const renderEntry = (entry: TrailEntry, groupKey: 'earlier' | 'later', index: number) => {
      const isLaterChange = groupKey === 'later' && entry.verb === 'changes';
      const verbLabel = groupKey === 'later' && entry.verb === 'continued from' ? 'continues this board' : entry.verb;
      const itemKey = `${groupKey}:${entry.status}:${entry.from}:${entry.verb}:${index}`;
      if (entry.status === 'unavailable') {
        return (
          <span key={itemKey} className={'trail-item unavailable' + (isLaterChange ? ' changed' : '')} title={entry.from}>
            <span className="trail-title">Board unavailable</span>
            <span className="trail-meta"><span className="trail-verb">{verbLabel}</span>{entry.reason ? ` — ${entry.reason}` : ''}</span>
          </span>
        );
      }
      const { openUrl, tip, open } = describeSourceBoard(entry);
      const body = (
        <>
          <span className="trail-title">{isLaterChange && <span className="trail-warn" aria-hidden="true">⚠ </span>}{entry.title}</span>
          <span className="trail-meta"><span className="trail-verb">{verbLabel}</span>{entry.reason ? ` — ${entry.reason}` : ''}</span>
        </>
      );
      const cls = 'trail-item' + (isLaterChange ? ' changed' : '');
      if (openUrl) {
        return (
          <a key={itemKey} className={cls} href={openUrl} title={tip} onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            event.preventDefault();
            closeMenu();
            open();
          }}>{body}</a>
        );
      }
      return (
        <button key={itemKey} type="button" className={cls} title={tip} onClick={() => { closeMenu(); open(); }}>{body}</button>
      );
    };
    const listContent = groups.map((group) => (
      <div key={group.key} className="trail-group" data-trail-group={group.key}>
        <div className="trail-group-label">{group.label}</div>
        {group.items.map((entry, index) => renderEntry(entry, group.key, index))}
      </div>
    ));
    if (inMenu) {
      return (
        <div id="disc-trail" className={'trail-in-menu' + (laterChanges > 0 ? ' has-changes' : '')}>
          <div className="trail-menu-heading">{summaryLabel}</div>
          {listContent}
        </div>
      );
    }
    return (
      <details ref={trailMenu} id="disc-trail" className={'menu trail-menu' + (laterChanges > 0 ? ' has-changes' : '')}>
        <summary aria-label={summaryLabel} title="Board breadcrumb trail">{summaryLabel}</summary>
        <div className="menu-items trail-items">{listContent}</div>
      </details>
    );
  };
  const autoDevNode = autoDev?.status === 'running'
    ? <span id="disc-autodev">Auto dev running · cycle {autoDev.cycle} of {autoDev.max} · {autoDev.waiting ? 'worker is working' : 'discussion is reviewing'}</span>
    : autoDev?.status === 'paused'
      ? <span id="disc-autodev" className="paused">Auto dev paused · {autoDev.reason}</span>
      : showAutoDevFinished
        ? <span id="disc-autodev">Auto dev finished</span>
        : null;
  return <main className={'app' + (phoneLayout ? ` phone phone-${phoneActivePane}` : '') + (boardsClosed ? ' list-collapsed' : '') + (headerCollapsed ? ' header-collapsed' : '') + (service ? ' service-open' : '') + (focusMode ? ' focus-mode' : '') + (focusTarget === 'preview' ? ' focus-preview' : '') + (focusTarget === 'document' ? ' focus-document' : '') + (focusMode && focusCollapsed ? ' focus-collapsed' : '') + (panelDragging ? ' panel-dragging' : '')} style={{ '--list': listWidth + 'px' } as React.CSSProperties}>
    {((focusTarget === 'preview' && previewTarget) || (focusTarget === 'document' && doc)) && <div id="focus-bar" role="region" aria-label="Focus room bar">
      <span className="focus-brand">agent-room</span>
      <span className="focus-room" title={room?.folder ?? undefined}>{roomName} · {title}</span>
      {focusTarget === 'preview' && previewTarget
        ? <span id="focus-route" className="focus-route" title={previewRoute !== null ? `${previewTarget.origin}${previewRoute}` : `${previewTarget.url} (add the picker script to follow SPA route changes)`}>{previewTarget.host} · {previewRoute ?? previewTarget.initialRoute}</span>
        : <span id="focus-route" className="focus-route" title={doc ?? undefined}>{focusDocPath}</span>}
      <button type="button" id="focus-toggle" aria-pressed="true" title="Return to normal layout" onClick={() => { if (pointingModeRef.current) cancelPreviewPoint(true); setFocusTarget(null); setFocusCollapsed(false); }}>◱ Focus (on)</button>
      {focusTarget === 'preview' && <button type="button" id="focus-point" className={'point-btn' + (pointingMode ? ' active' : '')} aria-pressed={pointingMode} title={pointingMode ? 'Cancel pointing (Esc in the app also cancels)' : 'Point at an element in the preview to add it and a cropped screenshot to your draft'} onClick={() => void togglePreviewPoint()}>{pointingMode ? '◎ Point (on)' : '◎ Point'}</button>}
    </div>}
    {focusMode && focusCollapsed && !capturingPick && <button ref={focusEdgeTab} type="button" id="focus-edge-tab" aria-label={focusUnread ? `Reopen room panel (${focusUnread} new)` : 'Reopen room panel'} title={pointingMode ? 'Click to cancel pointing and reopen the room panel' : 'Click to reopen the room panel (Esc also reopens when focus is in the room)'} onClick={() => { if (pointingModeRef.current) cancelPreviewPoint(true); else setFocusCollapsed(false); }}>
      <span className="focus-edge-ico" aria-hidden="true">💬</span>
      {focusUnread > 0 && <span className="focus-edge-unread">{focusUnread} new</span>}
      <span className="focus-edge-hint">Esc</span>
    </button>}
    {capturing && outline && <div aria-hidden="true" className="capture-outline" style={{ left: outline.left, top: outline.top, width: outline.width, height: outline.height }} />}
    <header id="header" hidden={headerCollapsed}>
    <RoomZones openHealth={() => { setHealthOpen(true); openService('providers'); }} folder={room?.folder ?? null} active={room?.active ?? null} primary={!!room?.primary} canSetPrimary={input && !peek && !viewLayout} onPrimaryChange={(next) => setRoom((cur) => (cur ? { ...cur, primary: next } : cur))} replica={replica} replicaOff={replicaOff} viewing={remote?.line ?? null} newRoom={newRoom} readOnly={!!peek || !!viewLayout}
      post={(path, body) => post(path, body)} status={(text, error) => addStatus(text, error)} navigate={(url) => notesGuard(() => navigate(url))}
      roomName={roomName} code={room?.code} gauges={quota.gauges} at={quota.at} monitor={monitor}
      ended={ended} restarting={restarting} command={(text) => void boardCommand(text)} shutdown={() => void shutdownServer()} serverChanged={serverChanged} serverSlot={serverSlot}
      voiceOn={voiceOn} voiceSupported={voiceSupported} onVoiceToggle={(next) => voiceAnnouncerRef.current?.setEnabled(next)} onPeerWarning={setPeerWarning} onServerState={setServerState}>
    <div id="disc-zone" className={'zone disc-zone' + (activityEmpty ? ' disc-zone-empty' : '')} aria-label="Activity">
      <section id="system-messages" aria-label="System messages" role="log" aria-live="polite" aria-relevant="additions">
        {failure && <div id="pinned-error" className="pinned-error"><span title={failure.error}>✗ {failure.agent} failed {failure.time}: {failure.error.split(/\r?\n/)[0]}{failure.earlier ? ` (+${failure.earlier} earlier)` : ''}</span> <button type="button" title="Dismiss" aria-label="Dismiss pinned error" onClick={() => setFailure(null)}>✕</button></div>}
        {status.map((line, index) => <p key={index} className={line.error ? 'status error' : 'status'} title={line.text}>{line.text}</p>)}
      </section>
      {busyWorkers.length > 0 && <div id="disc-workers" className="disc-workers" aria-live="polite">{busyWorkers.map((entry) => <span key={entry.url}><span className="busy-dot">● </span>{displayTitle(entry.active?.split('/').at(-1), entry.title)} · Worker is working</span>)}</div>}
    </div>
    </RoomZones>
    {!headerCollapsed && busyBar}
    </header>
    {headerCollapsed && busyBar}
    {boardDialog && (() => {
      const dialogTitle = boardDialog.kind === 'merge'
        ? (boardDialog.keepOpen ? boardDialog.preview.title : `Merge and Close: merge ${boardDialog.preview.branch} into ${boardDialog.preview.targetBranch}`)
        : boardDialog.kind === 'discard' ? `Close and Discard ${boardDialog.name}?` : `Catch up with ${boardDialog.target}?`;
      const confirmLabel = boardDialog.kind === 'merge'
        ? (boardDialog.keepOpen ? 'Confirm ' + boardDialog.preview.title : 'Confirm Merge and Close')
        : boardDialog.kind === 'discard' ? 'Confirm Close and Discard' : 'Catch up with ' + boardDialog.target;
      return <dialog ref={dialogElement} aria-label={dialogTitle} className="board-dialog discard-dialog" onCancel={(event) => { event.preventDefault(); if (!dialogBusy) setBoardDialog(null); }}>
      <h3>{dialogTitle}</h3>
      {boardDialog.changed && <p className="discard-warn">{boardDialog.kind === 'merge' ? 'The room branch or worktree changed since your first click. Review the updated preview below and confirm again.' : boardDialog.kind === 'discard' ? 'The worktree or branch changed since your first click. Review the updated list below and confirm again.' : 'The target or readiness changed. Review the updated information and confirm again.'}</p>}
      {boardDialog.kind === 'catchup' ? <p>{boardDialog.message}</p> : boardDialog.kind === 'merge' ? <>
        <p>Worktree: {boardDialog.preview.path}</p>
        {boardDialog.keepOpen
          ? <p>The board, worktree, branch and worker session stay open; nothing is pushed.</p>
          : <>
              <p>After merging, the worktree and branch will be removed, the sprint closed, and {boardDialog.preview.targetBranch} pushed{boardDialog.preview.pushTarget ? ` to ${boardDialog.preview.pushTarget}` : ' (no remote configured)'}.</p>
              {!!boardDialog.preview.untracked?.length && <p>Untracked files in the worktree will be deleted for good: {boardDialog.preview.untracked.join(', ')}</p>}
            </>}
        {boardDialog.preview.activeNotice && <p>{boardDialog.preview.activeNotice}</p>}
        <h4>Commits to merge ({boardDialog.preview.commits.length})</h4>{boardDialog.preview.commits.length ? <ul>{boardDialog.preview.commits.map((commit, index) => <li key={index}>{commit.hash} {commit.subject}</li>)}</ul> : <p>None.</p>}
      </> : <>
        <p>Branch: {boardDialog.preview.branch} · Worktree: {boardDialog.preview.path}</p>
        <p>{boardDialog.preview.commits.length ? `Commits will be saved to a recovery ref under refs/discarded/${boardDialog.name}/… (commits only; uncommitted, untracked and ignored files are deleted for good).` : 'Nothing committed to save; the worktree and branch will be removed and all uncommitted, untracked and ignored files deleted for good.'}</p>
        {([['Commits not in main', boardDialog.preview.commits.map((c) => c.hash + ' ' + c.subject)], ['Tracked edits', boardDialog.preview.tracked.map((item) => item.status + ' ' + item.path)], ['Untracked files', boardDialog.preview.untracked], ['Ignored files (by top-level folder)', boardDialog.preview.ignored.map((item) => item.label)]] as [string, string[]][]).map(([heading, items]) => <section key={heading}><h4>{heading} ({items.length})</h4>{items.length ? <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p>None.</p>}</section>)}
      </>}
      {boardDialog.kind !== 'catchup' && <details><summary>Snapshot</summary><code>{boardDialog.preview.snapshot}</code></details>}
      {boardDialog.error && <p role="alert">{boardDialog.error}</p>}
      <button type="button" disabled={dialogBusy} onClick={() => setBoardDialog(null)}>Cancel</button> <button type="button" disabled={dialogBusy} onClick={() => void confirmBoardAction()}>{confirmLabel}</button>
    </dialog>; })()}
    <nav id="control-bar" aria-label="Services" hidden={phoneLayout && phoneActivePane !== 'menu'}>
      <div id="server-head" ref={setServerSlot} />
      <button type="button" className="ctrl-btn" id="ctrl-boards" aria-pressed={phoneLayout ? phonePane === 'boards' && service === null : service === null} title="Boards and conversation" onClick={() => {
        if (phoneLayout) {
          if (service) openService(null);
          setPhoneMenuOpen(false);
          setPhonePane('boards');
          refreshWorker();
          return;
        }
        if (service) openService(null); else if (boardsClosed) { setBoardsClosed(false); refreshWorker(); try { localStorage.setItem('agent-room:list-collapsed', '0'); } catch {} }
      }}><span className="ctrl-ico">💬</span> <span className="ctrl-lbl">Boards</span></button>
      <div className="ctrl-tip-wrap">
        <button type="button" className="ctrl-btn" aria-pressed={service === 'providers'} title={sessionLines ? undefined : 'Default providers and models for new boards, and provider health'} aria-describedby={sessionLines ? 'providers-tip' : undefined} onClick={() => openService(service === 'providers' ? null : 'providers')}><span className="ctrl-ico">⚙</span> <span className="ctrl-lbl">Providers</span></button>
        {sessionLines && <div id="providers-tip" className="ctrl-tip" role="tooltip"><strong>This room's sessions</strong>{sessionLines.map((line, i) => <div key={i}>{line}</div>)}</div>}
      </div>
      <button type="button" className="ctrl-btn" aria-pressed={service === 'instructions'} title="The prompts and rulebooks sent to each agent, and when" onClick={() => openService(service === 'instructions' ? null : 'instructions')}><span className="ctrl-ico">📜</span> <span className="ctrl-lbl">Instructions</span></button>
      <button type="button" className="ctrl-btn" aria-pressed={service === 'schedule'} title="Scheduled tasks and quota guard" onClick={() => openService(service === 'schedule' ? null : 'schedule')}><span className="ctrl-ico">⏰</span> <span className="ctrl-lbl">Schedule</span></button>
      <button type="button" className="ctrl-btn" aria-pressed={service === 'notes'} title="Your own notes for this room's folder, stored on the agent-room computer (not in the folder, not sent to peers); usable from the room's own addresses, the LAN ones too. The agents are not told about them; the files are outside the room's folder." onClick={() => openService(service === 'notes' ? null : 'notes')}><span className="ctrl-ico">📝</span> <span className="ctrl-lbl">My notes</span></button>
      {isLocalPage && <button type="button" id="ctrl-terminal" className={'ctrl-btn' + (shellAlive ? ' running' : '')} aria-pressed={service === 'terminal'} title="A shell on this computer, in the room's folder. Only from this computer, not from other devices." onClick={() => openService(service === 'terminal' ? null : 'terminal')}><span className="ctrl-ico">⌨</span> <span className="ctrl-lbl">Terminal</span></button>}
      <button type="button" id="ctrl-office" className="ctrl-btn" aria-pressed={service === 'office'} title="Playful pixel-art office showing this board's agents and worker" onClick={() => openService(service === 'office' ? null : 'office')}><span className="ctrl-ico">🏢</span> <span className="ctrl-lbl">Office</span></button>
    </nav>
    <section id="services-panel" aria-label="Services panel" hidden={phoneLayout ? phoneActivePane !== 'service' : !service}>
      <div id="services-bar"><span id="services-title">{service ? SERVICES[service] : ''}</span><button type="button" className="pane-ctrl" title="Close services panel" aria-label="Close services panel" onClick={() => openService(null)}>✕</button></div>
      {service === 'providers' && <div className="view" id="providers"><ProvidersPanel open healthOpen={healthOpen} setHealthOpen={setHealthOpen} warning={providerWarning} monitorTick={monitorTick} post={(path, body) => post(path, body)} queue={settingsQueue} done={() => openService(null)} /></div>}
      <div className="view" id="instructions" hidden={service !== 'instructions'}><InstructionsPanel open={service === 'instructions'} /></div>
      <div className="view" id="schedule" hidden={service !== 'schedule'}><SchedulePanel open={service === 'schedule'} reload={scheduleReload} post={(path, body) => post(path, body)} resolveBoard={resolveScheduledBoard} viewingPeer={!!remote} /></div>
      <div className="view" id="notes" hidden={service !== 'notes'}><Notes open={service === 'notes'} show={() => openService('notes')} api={notesApi} kept={notesKept} brainstorm={(value) => createBoard('/brainstorm', value)} brainstormDisabled={canAddBoards ? '' : ended ? 'This room has ended.' : peek ? 'Leave the peek to create a brainstorm.' : viewLayout ? 'This view is read-only.' : 'A brainstorm cannot be created here.'} armed={!!armedCreation['/brainstorm']} post={(path, body) => post(path, body)} /></div>
      {isLocalPage && <div className="view" id="terminal" hidden={service !== 'terminal'}><TerminalPane visible={service === 'terminal'} fitKey={layout} running={setShellAlive} /></div>}
      <div className="view" id="office" hidden={service !== 'office'}><Office boardTitle={title} agents={room?.agents ?? room?.members?.map((m) => m.name) ?? []} workerName={room?.worker || 'Worker'} thinking={thinking} working={working} passedAgents={passedAgents} failedAgents={(room?.failedAgents ?? []).map((f) => f.name)} roundEnded={yourTurn} workbench={peek ? peek.kind === 'workbench' : !!room?.workbench} /></div>
    </section>
    <aside ref={listPanel} id="list-panel" className="next-boards" aria-label="Boards" hidden={phoneLayout && phoneActivePane !== 'boards'}>
      <div id="list-head">{(!boardsClosed || phoneLayout) && <span id="list-title">Boards</span>}<button type="button" id="list-toggle" title={phoneLayout ? 'Close boards list' : boardsClosed ? 'Expand boards list' : 'Collapse boards list'} aria-label={phoneLayout ? 'Close boards list' : boardsClosed ? 'Expand boards list' : 'Collapse boards list'} aria-expanded={phoneLayout ? true : !boardsClosed} onClick={() => {
        if (phoneLayout) { setPhonePane('chat'); return; }
        const next = !boardsClosed; setBoardsClosed(next); if (!next) refreshWorker(); if (serviceRef.current === null) { try { localStorage.setItem('agent-room:list-collapsed', next ? '1' : '0'); } catch {} }
      }}>{phoneLayout ? '✕' : boardsClosed ? '»' : '«'}</button></div>
      {peeking && <button type="button" id="boards-peek-back" title="Back to current" aria-label="Back to current" onClick={() => { leavePeek(); returnToPhoneChat(); }}>{boardsClosed && !phoneLayout ? '↩' : '↩ Back to current'}</button>}
      <BoardList
        room={room}
        workerInfo={workerInfo}
        boards={{ sprints: foundSprints, analysis, research, brainstorms, inactive, loaded: !!fileDetails }}
        collapsed={phoneLayout ? false : boardsClosed}
        canRowAct={!!(room && input && !viewing.current)}
        canAddBoards={canAddBoards}
        hasRemoteReceived={!!replica?.received.some((line) => !line.local)}
        chatPeekPath={peek?.path ?? null}
        filePeekPath={filePeek?.path ?? null}
        openSections={boardSections}
        onToggleSection={sectionToggle}
        rowMenu={rowMenu}
        onRowMenuToggle={(path, isOpen) => {
          if (isOpen && rowMenuRef.current !== path) {
            if (actionsMenu.current) actionsMenu.current.open = false;
            rowMenuRef.current = path;
            setRowMenu(path);
            refreshWorker();
          } else if (!isOpen && rowMenuRef.current === path) {
            rowMenuRef.current = null;
            setRowMenu(null);
          }
        }}
        onCloseRowMenu={() => { rowMenuRef.current = null; setRowMenu(null); }}
        armedCreation={armedCreation}
        pendingArchives={pendingArchives}
        orderSync={orderSync}
        boardTitle={boardTitle}
        renderMergeControls={mergeControls}
        onOpenPorch={() => { returnToPhoneChat(); showPorch(); }}
        onOpenBoard={(...args) => { returnToPhoneChat(); activateBoard(...args); }}
        onOpenBoardWorker={(...args) => { returnToPhoneChat(); openBoardWorker(...args); }}
        onBackToCurrent={() => { returnToPhoneChat(); void backToCurrent(); }}
        onNavigate={(url) => { returnToPhoneChat(); notesGuard(() => navigate(url)); }}
        onPeekFiles={(target) => { setFilePeek(target); setExplorerMode('board'); setSubtab('explorer'); openDocument(); }}
        onPeekChat={(ref) => { returnToPhoneChat(); setExplorerMode('board'); setSubtab('explorer'); void boardCommand('/peek ' + ref); }}
        onBoardCommand={(command) => { if (command.startsWith('/resume ') || command.startsWith('/continue ')) returnToPhoneChat(); void boardCommand(command); }}
        onArchiveBoard={(path, ref) => void archiveBoard(path, ref)}
        onCancelClose={(name) => void cancelClose(name)}
        onCreateBoard={(command) => { returnToPhoneChat(); createBoard(command); }}
        onRemoveUnstarted={(url) => void removeUnstartedBoard(url)}
        queueSlot={<BoardQueue
          queuedBoards={queuedBoards}
          open={boardSections.has('queue')}
          onToggle={(isOpen) => sectionToggle('queue', isOpen)}
          creatable={policy?.creatable ?? (isDataAnalysis ? ['analysis', 'research', 'brainstorm'] : ['sprint', 'workbench', 'research', 'brainstorm'])}
          currentBoard={room?.active ?? null}
          canAct={canAddBoards}
          rowMenu={rowMenu}
          setRowMenu={(key) => { rowMenuRef.current = key; setRowMenu(key); }}
          onOpenRowMenu={(key) => { if (actionsMenu.current) actionsMenu.current.open = false; rowMenuRef.current = key; setRowMenu(key); }}
          post={(path, body) => post(path, body)}
          onQueueChange={setQueuedBoards}
          onStarted={(url) => { returnToPhoneChat(); if (url) notesGuard(() => navigate(url)); }}
          boardUrlFor={(boardRef) => room?.open?.find((entry) => entry.active === boardRef)?.url ?? null}
          sourceAction={describeSourceBoard}
          onOpenBoard={(boardRef) => {
            returnToPhoneChat();
            const openEntry = room?.open?.find((entry) => entry.active === boardRef);
            if (openEntry) notesGuard(() => navigate(openEntry.url));
            else void boardCommand('/resume ' + (boardRef.startsWith('discussions/') ? boardRef.slice('discussions/'.length) : boardRef));
          }}
          status={(text, error) => addStatus(text, error)}
        />}
        peersSlot={remoteOnly.length > 0 && <details className="list-section" open={boardSections.has('peers')} onToggle={(e) => sectionToggle('peers', e.currentTarget.open)}><summary>Received from peers ({remoteOnly.length})</summary>{remoteOnly.map((line) => {
          const folderName = line.name || line.local || line.board, label = displayTitle(folderName, line.title ?? undefined), key = 'peer:' + line.board + ':' + line.node;
          const peekReceived = () => { setRowMenu(null); setFilePeek(null); setReceivedPeek({ board: line.board, node: line.node, commit: line.commit, round: line.round, name: folderName, title: line.title ?? null }); setExplorerMode('board'); setSubtab('explorer'); openDocument(); };
          return <div key={key} className={'board-row row discussion-row' + (receivedPeek?.board === line.board ? ' peeking' : '')}>
            <button type="button" title={line.local ? 'discussions/' + line.local : /^\d{4}-\d{2}-\d{2}-/.test(folderName) ? 'discussions/' + folderName : folderName} onClick={peekReceived}>{label}</button>
            <div className="local-label">{line.node} · round {line.round}</div>
            <details className="menu row-menu" open={rowMenu === key} onToggle={(event) => { const isOpen = event.currentTarget.open; if (isOpen && rowMenuRef.current !== key) { rowMenuRef.current = key; setRowMenu(key); } else if (!isOpen && rowMenuRef.current === key) { rowMenuRef.current = null; setRowMenu(null); } }}>
              <summary aria-label={`Board actions for ${label}`} title="Actions">⋯</summary><div className="row-menu-items menu-items" hidden={rowMenu !== key}>
                <button type="button" title="View this peer’s sprint in full, read-only" onClick={() => { setRowMenu(null); returnToPhoneChat(); void viewRemote(line); }}>View chat</button>
                <button type="button" title="Peek at this received sprint’s files in Explorer" onClick={peekReceived}>Peek files</button>
              </div>
            </details>
          </div>;
        })}</details>}
      />
    </aside>
    {!boardsClosed && !phoneLayout && <Splitter id="list-split" label="Resize Boards list" onStart={() => { listDragStart.current = listWidth; }} onMove={(x) => resizeList(x, false)} onEnd={(x) => finishListDrag(x)} onKeyDown={(event) => { if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return; event.preventDefault(); const left = listPanel.current?.getBoundingClientRect().left ?? 0; resizeList(left + listWidth + (event.key === 'ArrowLeft' ? -24 : 24) + 3, true); }} />}
    <div ref={panel} id="main-panel" className={'next-layout' + (layout.stacked ? ' stacked' : '') + (layout.sideClosed ? ' closed side-closed' : '')} style={{ '--left': layout.left ? layout.left + 'px' : '55%', '--top': layout.top ? layout.top + 'px' : '55%' } as React.CSSProperties}>
    <div id="disc-header" className={peek ? 'peeking' : waitingForFirstMessage ? 'new-board' : undefined} aria-label="Current discussion">
    {phoneLayout && <button type="button" id="phone-menu-toggle" className="phone-menu-btn" aria-label={phoneMenuOpen ? 'Close menu' : 'Menu'} title={phoneMenuOpen ? 'Close menu' : 'Menu'} aria-expanded={phoneMenuOpen} aria-controls="control-bar" data-server-state={serverState ?? undefined} onClick={() => setPhoneMenuOpen((open) => !open)}><span aria-hidden="true">☰</span><i className="menu-server-dot" aria-hidden="true" /></button>}
    {(hasBoardActions || hasCreationActions || (phoneLayout && (!!continuedFrom || !!visibleTrail || waitingReturns.length > 0))) && <details ref={actionsMenu} id="actions-menu" className="menu actions-menu" onToggle={(event) => { if (event.currentTarget.open) { setRowMenu(null); refreshWorker(); } }}>
      <summary aria-label="Discussion actions" title="Actions">Actions</summary>
      <div className="menu-items">
        {canSummary && <button type="button" onClick={() => runAction('summary', '/summary', false)}>Summarize</button>}
        {startAnew && <>
          <button type="button" disabled={startAnew.disabled} aria-describedby="new-conversation-note" title={startAnew.reason ?? 'Checks the map, then starts a fresh chat from it. This chat stays in the transcript.'} onClick={() => runAction('new-conversation', '/fresh porch', true)}>{armedActions['new-conversation'] && !startAnew.disabled ? 'Click again: the map is updated, then this chat clears' : 'New conversation'}</button>
          <p id="new-conversation-note" className="menu-note">Checks the map, then starts a fresh chat from it. This chat stays in the transcript.</p>
        </>}
        {room?.active && currentConversions.map((target) => target === 'analysis'
          ? <button key={target} type="button" title={room.research ? 'Keep the folder and start fresh analysis sessions; linked recurring tasks are turned off.' : 'Move it to discussions/ with a .analysis marker: the same agents start fresh sessions with the analyzing rulebook, briefed from its transcripts and latest summary.'} onClick={() => runAction('convert-analysis', '/convert ' + room.active + ' analysis', true)}>{armedActions['convert-analysis'] ? room.research ? 'Click again: research sessions end and scheduled tasks turn off' : 'Click again: it moves to discussions/ as an analysis board' : 'Turn into an analysis board'}</button>
          : target === 'research'
          ? <button key={target} type="button" title="Move it to discussions/ with a .research marker: the same agents start fresh sessions with the research rulebook, briefed from its transcripts and latest summary." onClick={() => runAction('convert-research', '/convert ' + room.active + ' research', true)}>{armedActions['convert-research'] ? 'Click again: it moves to discussions/ as a research board' : 'Turn into research'}</button>
          : <button key={target} type="button" title={room.research ? 'Keep the folder and start fresh sprint sessions; linked recurring tasks are turned off.' : 'Move this brainstorm to discussions/: its agents keep their sessions and are told the new folder.'} onClick={() => runAction('convert', '/convert ' + room.active, true)}>{armedActions.convert ? room.research ? 'Click again: research sessions end and scheduled tasks turn off' : 'Click again: it moves to discussions/' : 'Turn into a sprint'}</button>)}
        {canClose && <button type="button" title={`Close this ${room?.brainstorm ? 'brainstorm' : room?.workbench ? 'workbench' : room?.research ? 'research board' : room?.analysis ? 'analysis board' : 'sprint'}: its agents stop; the other open boards stay. Its checkpoint is kept: Resume it from ${room?.brainstorm ? 'Brainstorms' : room?.research ? 'Research' : room?.analysis ? 'Analysis' : 'Sprints'}.`} onClick={() => runAction('close', '/close', !!room?.started)}>{armedActions.close ? `Click again: this ${room?.brainstorm ? 'brainstorm' : room?.workbench ? 'workbench' : room?.research ? 'research board' : room?.analysis ? 'analysis board' : 'sprint'} closes (its agents stop)` : closeLabel}</button>}
        {canClose && lane && !room?.closedBoards?.includes(lane) && mergeControls(lane)}
        {hasBoardActions && hasCreationActions && <hr aria-hidden="true" />}
        {room && creationActions.map(([kind, command, label]) => (
          <button key={kind} type="button" title={boardCreationTooltip(kind, room)} onClick={() => runAction(kind, command, !room.multi && !!room.started)}>
            {armedActions[kind] ? 'Click again: this session ends and the chat clears' : label}
          </button>
        ))}
        {phoneLayout && continuedFrom && <>{(hasBoardActions || hasCreationActions) && <hr aria-hidden="true" />}{renderContinuedFrom(true)}</>}
        {phoneLayout && visibleTrail && <>{(hasBoardActions || hasCreationActions || !!continuedFrom) && <hr aria-hidden="true" />}{renderTrail(true)}</>}
        {phoneLayout && waitingReturns.length > 0 && <>{(hasBoardActions || hasCreationActions || !!continuedFrom || !!visibleTrail) && <hr aria-hidden="true" />}{renderWaitingReturns(true)}</>}
      </div>
    </details>}
    <div id="disc-info"><h1 id="disc" data-active={!peek && !remote && room?.active ? 'true' : 'false'}>{titleIcon && <><span title={titleIcon.label} aria-hidden="true">{titleIcon.icon}</span>{' '}</>}{title}</h1>
    {phoneLayout ? (
      <span id="disc-meta" className="disc-meta">
        <span id="disc-status" aria-live="polite" title={discStatusTooltip}>{discStatus === 'your turn' ? <span aria-label="Turn status">your turn</span> : discStatus}</span>
        {discStatus && autoDevNode && <span aria-hidden="true"> · </span>}
        {autoDevNode}
      </span>
    ) : <>
      <span id="disc-status" aria-live="polite" title={discStatusTooltip}>{discStatus === 'your turn' ? <span aria-label="Turn status">your turn</span> : discStatus}</span>
      {autoDevNode}
      {renderContinuedFrom(false)}
      {renderTrail(false)}
      {renderWaitingReturns(false)}
    </>}
    </div>
    {canCancel && <button type="button" id="cancel-creation" title="Discard this new board and return to the board you came from" onClick={() => void boardCommand('/cancel')}>Cancel</button>}
    <button type="button" id="header-toggle" className={headerWarning ? 'warning' : undefined} aria-expanded={!headerCollapsed} aria-controls="header" aria-label={headerToggleLabel} title={headerToggleLabel} onClick={toggleHeader}>{headerCollapsed ? (headerWarning ? '⚠' : '▾') : '▴'}</button>
    </div>
    <div ref={conversation} id="left" className="next-conversation" inert={phoneLayout && phoneActivePane !== 'chat' ? true : undefined} style={focusMode ? { left: focusPanel.x, top: focusPanel.y, width: focusPanel.w, height: focusPanel.h, bottom: 'auto' } : undefined} onPointerMove={moveFocusDrag} onPointerUp={endFocusDrag} onPointerCancel={endFocusDrag}>
    {focusMode && <div id="focus-panel-bar" onPointerDown={(event) => { if ((event.target as Element).closest('button')) return; startFocusDrag('move', event); }}>
      <span className="focus-panel-title">Room</span>
      <button type="button" id="focus-collapse" title="Collapse room panel to edge tab" onClick={collapseFocusPanel}>— Collapse</button>
    </div>}
    {focusMode && <div id="focus-panel-resize" title="Drag to resize" onPointerDown={(event) => startFocusDrag('resize', event)} />}
    <div id="tabs" role="tablist" aria-label="Conversation tabs">
      {showTalkTab && <button type="button" role="tab" id="tab-talk" className={'tab' + (tab === 'discussion' ? ' on' : '')} aria-selected={tab === 'discussion'} onClick={() => { tabRef.current = 'discussion'; setTab('discussion'); }}>Discussion</button>}
      {showWorkTab && <button type="button" role="tab" id="tab-work" className={'tab' + (tab === 'worker' ? ' on' : '') + (workerNews ? ' news' : '')} aria-label={workerNews ? 'Worker · new' : 'Worker'} aria-selected={tab === 'worker'} onClick={() => { tabRef.current = 'worker'; setTab('worker'); setWorkerNews(false); refreshWorker(); }}>Worker{working ? ' …' : ''}</button>}
      <span id="tab-controls">{(layout.sideClosed || phoneLayout) && <button type="button" className="pane-ctrl" title="Open side pane" aria-label="Open side pane" onClick={() => { if (phoneLayout) { setPhoneMenuOpen(false); setPhonePane('side'); } else applyLayout({ ...layoutRef.current, sideClosed: false }, true, 'side-closed'); }}>◫ Side pane</button>}</span>
    </div>
    {tab === 'worker' && <section className="view next-pane" id="work" aria-label="Worker conversation">
      <SettingsPanel scope="work" room={room} post={(path, body) => post(path, body)} queue={settingsQueue} />
      <WorkerInfoLine info={shownWorkerInfo(workerInfo, !!room?.brainstorm, !!peek || !!viewLayout, isDataAnalysis)} />
      <ChatList id="wchat" endLabel="Scroll to latest worker messages" resetKey={chatReset} memory={workChatMemory}>
      {workerHint && <p className="status">{room?.workbench ? 'Send your first instruction to name and start this workbench.' : 'Give the worker instructions here. It works alongside the discussion and sees only what you send it.'}</p>}
      {workerMessages.map((message, index) => 'note' in message ? null : <article key={index} data-reply-id={message.id || undefined} className={'msg' + (message.speaker === 'User' || message.speaker === 'Relayed from discussion' ? ' user' : '') + (message.speaker === 'Worker report' ? ' report' : '') + (message.error ? ' error' : '')}>
        <strong>{message.speaker}{message.error ? ' — failed' : ''}{message.meta ? ` · ${String(message.meta)}` : ''}</strong>
        <div onClick={(event) => { const target = (event.target as Element).closest<HTMLAnchorElement>('a.mention'); if (target?.dataset.file) { event.preventDefault(); void showFile(target.dataset.file); } }} dangerouslySetInnerHTML={{ __html: linkFiles(message.html, knownFiles, room?.active ?? null).html }} />
        {message.retryId && message.retryId === room?.retryId && index === workerMessages.findIndex((item) => !('note' in item) && item.retryId === room?.retryId) && <div><button type="button" disabled={retryBusy === message.retryId} onClick={() => void retry(message.retryId!)}>Retry</button> <button type="button" disabled={retryBusy === message.retryId} onClick={() => void chooseRetry(message.retryId!)}>Retry with…</button></div>}
      </article>)}
      </ChatList>
      <div className="composer" id="wcomposer">
      {offers.length > 0 && <div className="mention-offer" aria-label="File mentions">{offers.map((file) => <button type="button" key={file} title={`Show ${file} in Document`} onClick={() => void showFile(file)}>📄 Show {file.split('/').at(-1)}</button>)} <button type="button" title="Dismiss" aria-label="Dismiss file mentions" onClick={() => { offerEpoch.current++; setOffers([]); }}>✕</button></div>}
      {working && <p className="hint" id="whint">The worker is busy: what you send now waits for it to finish.</p>}
      {remote && <div className="remote-view" id="work-remote-view"><p>Read-only: viewing {remote.line.node}'s line.</p>{ownLine && <button type="button" onClick={() => void viewRemote(null)}>Back to {replica?.node}'s line</button>}</div>}
      {input && !peek && !viewLayout && room?.workerStop && !room.workerStop.now && <div className="tools" id="wstop">
        <button type="button" disabled={room.workerStop.after} title="The running instruction finishes and is reported as usual; this sprint's queued instructions are cancelled, and auto dev pauses" onClick={() => void stopWorker('after')}>{stopArmed.after ? 'Click again: stop after this task; queued instructions are cancelled' : 'Stop after this task'}</button>{' '}
        <button type="button" title="The running instruction's programs are stopped at once; this sprint's queued instructions are cancelled, auto dev pauses, and what it left in the worktree is reported" onClick={() => void stopWorker('now')}>{stopArmed.now ? 'Click again: stop now; partial edits may be left' : 'Stop now'}</button>
      </div>}
      {workInput && room?.ownCheckout && !!policy?.current.hasWorker && !peek && !viewLayout && <div className="capture-tools"><button type="button" disabled={ended || !!workerInfo?.disabled} aria-pressed={capturing} onClick={() => setCapturing((active) => !active)}>{capturing ? 'Cancel capture' : 'Capture UI live'}</button>{capturing && <span> Point at an element and press Alt+P; Esc cancels.</span>}</div>}
      {captures.map((capture, index) => <div className="capture-chip" key={capture.id}><details><summary>Captured element {index + 1}</summary><pre>{capture.clue}</pre></details><button type="button" aria-label={`Remove captured element ${index + 1}`} onClick={() => setCaptures((previous) => previous.filter((item) => item.id !== capture.id))}>✕</button></div>)}
      {workInput && phoneLayout ? <>
        {room?.workbench && workFiles.length > 0 && <div className="attach-row"><AttachmentChips files={workFiles} setFiles={setWorkFiles} sending={sendingWorkFiles} /></div>}
        <div className="composer-row">
          {room?.workbench && <AttachButton compact setFiles={setWorkFiles} sending={sendingWorkFiles} disabled={workerInputDisabled} />}
          <textarea ref={wboxRef} className="box" id="wbox" aria-label="Instruction to the worker" value={workText} disabled={workerInputDisabled} placeholder={peek ? 'Peeking read-only — click Back to return to the active board.' : viewLayout ? 'Read-only: viewing a peer’s sprint.' : room?.brainstorm ? (isDataAnalysis ? 'A brainstorm has no worker.' : 'Turn this brainstorm into a sprint to send work.') : workerInfo?.disabled ? workerInfo.lines[0] : room?.workbench && !room.active ? 'First instruction to the worker… (names this workbench and starts it)' : 'Instruction to the worker… (Enter sends, Shift+Enter for a new line). It sees only what you send here; it can edit files and run commands.'} onChange={(event) => setWorkText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void sendWork(); } }} />
          <VoiceInputButton compact id="work-voice" disabled={workerInputDisabled} boardKey={voiceBoardKey} onInsert={(spoken) => insertIntoBox(wboxRef.current, setWorkText, spoken)} />
          <button type="button" className="send-btn" id="wsend" disabled={workSendDisabled} onClick={() => void sendWork()}>Send</button>
        </div>
      </> : <>
        {workInput && <div className="composer-input">
          <textarea ref={wboxRef} className="box" id="wbox" aria-label="Instruction to the worker" value={workText} disabled={workerInputDisabled} placeholder={peek ? 'Peeking read-only — click Back to return to the active board.' : viewLayout ? 'Read-only: viewing a peer’s sprint.' : room?.brainstorm ? (isDataAnalysis ? 'A brainstorm has no worker.' : 'Turn this brainstorm into a sprint to send work.') : workerInfo?.disabled ? workerInfo.lines[0] : room?.workbench && !room.active ? 'First instruction to the worker… (names this workbench and starts it)' : 'Instruction to the worker… (Enter sends, Shift+Enter for a new line). It sees only what you send here; it can edit files and run commands.'} onChange={(event) => setWorkText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void sendWork(); } }} />
          <VoiceInputButton id="work-voice" disabled={workerInputDisabled} boardKey={voiceBoardKey} onInsert={(spoken) => insertIntoBox(wboxRef.current, setWorkText, spoken)} />
        </div>}
        {workInput && room?.workbench && <div className="attach-row"><AttachmentPicker files={workFiles} setFiles={setWorkFiles} sending={sendingWorkFiles} disabled={workerInputDisabled} /></div>}
      </>}
      </div>
    </section>}
    {retryDialog && <dialog ref={retryDialogElement} aria-label="Retry with…" onCancel={() => setRetryDialog(null)}><form onSubmit={(event) => { event.preventDefault(); void submitRetry(); }}>
      <h3>Retry with…</h3>
      <label>Worker provider<select value={retryDialog.worker.provider} onChange={(event) => setRetryDialog({ ...retryDialog, worker: { ...retryDialog.worker, provider: event.target.value as AgentSettings['provider'], model: '' }, custom: false })}><option value="claude">Claude</option><option value="codex">Codex</option><option value="agy">Agy</option><option value="hermes">Hermes</option></select></label>
      <label>Worker name<input readOnly value={retryDialog.worker.name} /></label>
      <label>Worker model<select value={retryDialog.custom ? '__custom' : retryDialog.worker.model} onChange={(event) => setRetryDialog({ ...retryDialog, custom: event.target.value === '__custom', worker: { ...retryDialog.worker, model: event.target.value === '__custom' ? '' : event.target.value } })}><option value="">CLI default</option>{(retryDialog.models[retryDialog.worker.provider] ?? []).map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}<option value="__custom">Custom…</option></select></label>
      {retryDialog.custom && <label>Worker custom model ID<input placeholder="Model ID" value={retryDialog.worker.model} onChange={(event) => setRetryDialog({ ...retryDialog, worker: { ...retryDialog.worker, model: event.target.value } })} /></label>}
      <button type="button" onClick={() => setRetryDialog(null)}>Cancel</button> <button type="submit" disabled={retryDialog.busy}>Retry</button>{retryDialog.error && <p role="alert">{retryDialog.error}</p>}
    </form></dialog>}
    <div className="view next-pane" id="talk" hidden={tab !== 'discussion'}>
    {remote && <div className="remote-view" id="remote-view" role="status" aria-label="Viewing a peer">
      <p>{remote.expired ? 'View expired. Select the received line again.' : remote.line.node + "'s line, round " + remote.line.round + ', received ' + receivedTime(remote.line.receivedAt) + '. Read-only.'}</p>
      <p className="local-activity">Local {replica?.node}: {thinking ? thinking + ' is thinking' : 'discussion idle'} · {working ? 'Worker ' + working + ' is working' : 'worker idle'}</p>
      {ownLine && <button type="button" onClick={() => void viewRemote(null)}>Back to {replica?.node}'s line</button>}
      {newerLine && <button type="button" onClick={() => void viewRemote(newerLine)}>View newer received round {newerLine.round}</button>}
    </div>}
    {!peek && !viewLayout && !room?.workbench && <SettingsPanel scope="talk" room={room} post={(path, body) => post(path, body)} queue={settingsQueue} openSignal={membersOpen} />}
    <FailedAgents agents={room?.failedAgents} post={(path, body) => post(path, body)} status={(text) => addStatus(text, true)} />
    <ChatList id="chat" endLabel="Scroll to latest discussion messages" resetKey={chatReset}>
    {waitingForFirstMessage && !room.workbench && messages.length === 0 && <p className="status">{onPorch ? 'Say what’s on your mind: the Porch is for talking freely and growing ideas.' : <>Describe what you want to work on. Sending your first message starts this {discussionKind} and gives it a title.</>}</p>}
    <section aria-label="Conversation">{messages.map((message, index) => <article key={index} className={'msg' + (message.error ? ' error' : '') + (message.outcome ? ' summary' + (message.outcome === 'agreed' ? '' : ' not-agreed') : '')}>
      <strong>{message.speaker}{message.error ? ' — failed' : ''}{message.meta ? ` · ${String(message.meta)}` : ''}</strong><div onClick={(event) => { const element = event.target as Element; const target = element.closest<HTMLAnchorElement>('a.mention'); if (target?.dataset.file) { event.preventDefault(); void showFile(target.dataset.file); } if (element.closest('[data-auto-dev="start"]')) void boardCommand('/autodev'); }} dangerouslySetInnerHTML={{ __html: (() => { const html = peek ? message.html : linkFiles(message.html, knownFiles, room?.active ?? null).html; return autoDev && autoDev.status !== 'running' && autoDev.status !== 'paused' && autoDev.offer && index === summaryIndex ? autoOfferHtml(html, autoDev.offer, autoDev.max) : html; })() }} />
    </article>)}</section>
    {thinking && !remote && <p className="status">… {thinking} is thinking</p>}
    </ChatList>
    <div className="composer" id="composer">
    {tab === 'discussion' && offers.length > 0 && <div className="mention-offer" aria-label="File mentions">{offers.map((file) => <button type="button" key={file} title={`Show ${file} in Document`} onClick={() => void showFile(file)}>📄 Show {file.split('/').at(-1)}</button>)} <button type="button" title="Dismiss" aria-label="Dismiss file mentions" onClick={() => { offerEpoch.current++; setOffers([]); }}>✕</button></div>}
    {autoDev?.status === 'paused' && autoDev.offer?.text && <div id="autodev" className="paused" role="status"><p>Next agreed instruction:</p><p>{autoDev.offer.text}</p><p><button type="button" onClick={() => void boardCommand('/autodev')}>Restart auto dev ({autoDev.max} more)</button> Restarting grants another {autoDev.max} worker cycles.</p></div>}
    {autoDev?.status === 'paused' && autoDev.offer?.error && <div id="autodev" className="paused" role="status">The latest agreed instruction can’t be sent: {autoDev.offer.error}.</div>}
    {input && !room?.workbench && (phoneLayout ? <>
      {!remote && (choosingKind || files.length > 0 || pointed.length > 0 || !!pointNotice) && <div className="attach-row">
        {choosingKind && <div className="research-kind" role="group" aria-label="Research kind" title="Chosen once, with the first message: neither on is a Feasibility check">{(['deep', 'theoretical'] as const).map((key) => <button type="button" key={key} aria-pressed={researchKind[key]} disabled={ended} title={key === 'deep' ? 'Deep: question the premises, search the web, up to 30 laps per message (otherwise 6)' : 'Theoretical: end with what was understood, instead of a feasibility scorecard and verdict'} onClick={() => setResearchKind((kind) => ({ ...kind, [key]: !kind[key] }))}>{key === 'deep' ? 'Deep' : 'Theoretical'}</button>)}</div>}
        <AttachmentChips files={files} setFiles={setFiles} sending={sending} />
        {pointed.map((point, index) => <span className="chip" title={point.text} key={index}>{point.label} <button type="button" title="Stop pointing at this" aria-label={`Stop pointing at ${point.label}`} onClick={() => setPointed((previous) => previous.filter((_, i) => i !== index))}>✕</button></span>)}
        {pointNotice && <span className="point-notice" role="status">{pointNotice} <button type="button" title="Dismiss" aria-label="Dismiss capture notice" onClick={() => setPointNotice(null)}>✕</button></span>}
      </div>}
      {!remote && <div className="composer-row">
        <AttachButton compact setFiles={setFiles} sending={sending} disabled={ended || !!peek || !room || !!room.workbench} />
        <textarea ref={boxRef} className="box" id="box" aria-label="Message to the agents" value={text} disabled={ended} onChange={(event) => setText(event.target.value)}
          placeholder={peek ? 'Peeking read-only — click Back to return to the active board.' : waitingForFirstMessage && onPorch ? 'Write your first message…' : waitingForFirstMessage ? `Write your first message… (starts this ${discussionKind} and gives it a title)` : autoDev?.status === 'running' ? 'Auto dev is running — sending a message pauses it. (Enter sends, Shift+Enter for a new line)' : messageHint}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
        <VoiceInputButton compact id="talk-voice" disabled={ended} boardKey={voiceBoardKey} onInsert={(spoken) => insertIntoBox(boxRef.current, setText, spoken)} />
        <button type="button" className="send-btn" id="send" disabled={discSendDisabled} onClick={() => void send()}>Send</button>
      </div>}
    </> : <>
      {!remote && <div className="composer-input">
        <textarea ref={boxRef} className="box" id="box" aria-label="Message to the agents" value={text} disabled={ended} onChange={(event) => setText(event.target.value)}
          placeholder={peek ? 'Peeking read-only — click Back to return to the active board.' : waitingForFirstMessage && onPorch ? 'Write your first message…' : waitingForFirstMessage ? `Write your first message… (starts this ${discussionKind} and gives it a title)` : autoDev?.status === 'running' ? 'Auto dev is running — sending a message pauses it. (Enter sends, Shift+Enter for a new line)' : messageHint}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
        <VoiceInputButton id="talk-voice" disabled={ended} boardKey={voiceBoardKey} onInsert={(spoken) => insertIntoBox(boxRef.current, setText, spoken)} />
      </div>}
      <div className="attach-row" hidden={!!remote}>{choosingKind && <div className="research-kind" role="group" aria-label="Research kind" title="Chosen once, with the first message: neither on is a Feasibility check">{(['deep', 'theoretical'] as const).map((key) => <button type="button" key={key} aria-pressed={researchKind[key]} disabled={ended} title={key === 'deep' ? 'Deep: question the premises, search the web, up to 30 laps per message (otherwise 6)' : 'Theoretical: end with what was understood, instead of a feasibility scorecard and verdict'} onClick={() => setResearchKind((kind) => ({ ...kind, [key]: !kind[key] }))}>{key === 'deep' ? 'Deep' : 'Theoretical'}</button>)}</div>}<AttachmentPicker files={files} setFiles={setFiles} sending={sending} disabled={ended || !!peek || !room || !!room.workbench} />
        {pointed.map((point, index) => <span className="chip" title={point.text} key={index}>{point.label} <button type="button" title="Stop pointing at this" aria-label={`Stop pointing at ${point.label}`} onClick={() => setPointed((previous) => previous.filter((_, i) => i !== index))}>✕</button></span>)}
        {pointNotice && <span className="point-notice" role="status">{pointNotice} <button type="button" title="Dismiss" aria-label="Dismiss capture notice" onClick={() => setPointNotice(null)}>✕</button></span>}
      </div>
    </>)}
    </div>
    </div>
    </div>
    <Splitter dividerRef={divider} id="split" label="Resize conversation and side pane" horizontal={layout.stacked}
      onStart={() => { sideDragStart.current = { ...layoutRef.current }; }}
      onMove={(x, y) => { const position = sidePosition(x, y); if (position !== null) resize(position, layoutRef.current.stacked, false); }}
      onEnd={finishSideDrag}
      onKeyDown={(event) => {
        const stacked = layoutRef.current.stacked;
        if (!(stacked ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight']).includes(event.key)) return;
        event.preventDefault(); const rect = conversation.current?.getBoundingClientRect();
        const size = stacked ? rect?.height : rect?.width;
        resize((size || (stacked ? layoutRef.current.top : layoutRef.current.left) || 0) + (event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -24 : 24), stacked, true);
      }} />
    <div id="right" className="next-side" hidden={focusMode ? false : phoneLayout ? phoneActivePane !== 'side' : layout.sideClosed}>
      <div id="subtabs"><button type="button" id="tab-explorer" className={'tab' + (subtab === 'explorer' ? ' on' : '') + (peek || filePeek || receivedPeek ? ' peeking' : '')} aria-label={peek || filePeek || receivedPeek ? 'Explorer tab' : undefined} data-peeking={peek || filePeek || receivedPeek ? 'true' : undefined} aria-pressed={subtab === 'explorer'} onClick={() => void reveal()}>Explorer</button><button type="button" id="tab-document" className={'tab' + (subtab === 'document' ? ' on' : '')} disabled={!doc} title={doc ? undefined : 'Choose a file in Explorer'} aria-pressed={subtab === 'document'} onClick={() => { openDocument(); setSubtab('document'); }}>Document</button><button type="button" id="tab-preview" className={'tab' + (subtab === 'preview' ? ' on' : '')} aria-pressed={subtab === 'preview'} onClick={() => { if (!phoneLayout && layoutRef.current.sideClosed) applyLayout({ ...layoutRef.current, sideClosed: false }, true, 'side-closed'); setSubtab('preview'); }}>Preview</button>
        <span id="side-controls">{!phoneLayout && <button type="button" className="pane-ctrl" title={layout.stacked ? 'Place conversation and side pane side by side' : 'Stack conversation above side pane'} onClick={() => applyLayout({ ...layoutRef.current, stacked: !layoutRef.current.stacked }, true, 'split-orient')}>{layout.stacked ? '⇆' : '⇅'}</button>}<button type="button" className="pane-ctrl" title="Close side pane" onClick={() => { if (phoneLayout) setPhonePane('chat'); else applyLayout({ ...layoutRef.current, sideClosed: true }, true, 'side-closed'); }}>✕</button></span></div>
      <div className="view" id="explorer" hidden={subtab !== 'explorer'}><div id="pane">
      <section ref={explorer} id="files" aria-label={peek || filePeek || received ? 'Peeked board files' : 'Explorer files'} hidden={subtab !== 'explorer'}>
        {receivedPeek && !remote && <p className="peek-banner">Looking at <b>{displayTitle(receivedPeek.name, receivedPeek.title ?? undefined)}</b> <button type="button" onClick={leavePeek}>Back to current</button></p>}
        {!receivedPeek && (peek || filePeek) && <p className="peek-banner">Looking at <b>{displayTitle((peek || filePeek)!.name, (peek || filePeek)!.title)}</b> <button type="button" onClick={leavePeek}>Back to current</button></p>}
        <div className="explorer-bar"><button type="button" className={(received ? explorerMode !== 'root' : !rootMode) ? 'on' : undefined} disabled={!base && !received} aria-pressed={received ? explorerMode !== 'root' : !rootMode} onClick={() => setExplorerMode('board')}>Board</button><button type="button" className={(received ? explorerMode === 'root' : rootMode) ? 'on' : undefined} aria-pressed={received ? explorerMode === 'root' : rootMode} onClick={() => setExplorerMode('root')}>Room checkout</button><button type="button" disabled title="Coming soon">Worker copy</button></div>
        <p className="explorer-sub"><span>{received && explorerMode !== 'root' ? `${received.node} · round ${received.round}` : rootMode ? `${room?.folder?.replace(/\/+$/, '').split('/').at(-1) || 'agent-room'}/${fileDetails?.branch ? ` · ${fileDetails.branch}` : ''}` : `${base}/`}</span>{canOpenInFinder && <button type="button" className="explorer-finder" title="Open this folder in Finder" onClick={() => void openInFinder(rootMode ? '' : base!)}>Open in Finder</button>}</p>
        {received && explorerMode !== 'root' ? <>
          {remote && <p>{remote.line.node} · round {remote.line.round} · received files</p>}
          <FileTree files={receivedFiles} prefix="" doc={doc?.startsWith('__received/') ? doc.split('/').slice(4).join('/') : null} unviewable={[]} expanded={expanded} toggle={(path, open) => setExpanded((previous) => { const next = new Set(previous); if (open) next.add(path); else next.delete(path); return next; })}
            choose={(file) => { const full = '__received/' + received.board + '/' + received.node + '/' + received.commit + '/' + file; docRef.current = full; setDoc(full); setSubtab('document'); openDocument(); }} />
        </> : <FileTree files={treeFiles} prefix={rootMode ? '' : base!} doc={doc} unviewable={fileDetails?.unviewable ?? []} expanded={expanded} toggle={(path, open) => setExpanded((previous) => { const next = new Set(previous); if (open) next.add(path); else next.delete(path); return next; })} choose={(file) => { if ((peek || filePeek?.readonly) && !rootMode) { docRef.current = file; setDoc(file); setSubtab('document'); openDocument(); } else void showFile(file); }} openFolder={canOpenInFinder ? (path) => void openInFinder(path) : undefined} />}
      </section>
      </div></div>
      {doc && <section className="view next-document" id="document" aria-label="Document" hidden={subtab !== 'document' && focusTarget !== 'document'}><div className="doc-bar" id="bar"><details className="menu doc-menu" id="doc-menu" onToggle={(e) => { if (e.currentTarget.open) void loadSiblings(); }}><summary title="Other files in this folder"><span className="doc-current" id="current" title={doc}>{docLabel(doc)}</span></summary>
          <div className="menu-items" id="siblings" aria-label="Other files in this folder">{siblings === null ? null : siblings.length ? siblings.map((f) => <button type="button" key={f.path} className={f.shown ? 'shown' : undefined} disabled={f.cantShow} title={f.cantShow ? "can't be shown here" : undefined}
            onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; if (f.cantShow || f.shown) return; if (f.received) { docRef.current = f.path; setDoc(f.path); } else void showFile(f.path); }}>{f.label}</button>) : 'No other files here.'}</div></details>
          {transcriptDoc && <button type="button" id="feed" title="Ask the agents to read this transcript in full" onClick={() => { tabRef.current = 'discussion'; setTab('discussion'); const root = room!.folder.endsWith('/') ? room!.folder : room!.folder + '/'; void boardCommand('Please read this transcript of an earlier session in full, as background for our discussion: ' + root + doc); }}>Send to agents</button>}
          <label className="follow-label" id="follow-label" title="When an agent or the worker names a file in a new message, show it here at once (this browser only)"><input type="checkbox" checked={follow} onChange={(event) => { const checked = event.target.checked; setFollow(checked); try { localStorage.setItem('agent-room.followMentions', checked ? '1' : '0'); } catch {} }} /> Follow mentions</label>
          <button type="button" id="doc-focus" aria-pressed={focusTarget === 'document'} disabled={!doc} title={doc ? 'Fill the window with the document and float the room panel' : 'Choose a file first'} onClick={enterDocFocus}>◱ Focus</button>
        </div><div id="docpane"><iframe ref={frame} id="doc" title="Document viewer" src={doc.split('/').map(encodeURIComponent).join('/')} onLoad={() => postDocVisibility(docShownRef.current)} /></div></section>}
      <section className="view next-preview" id="preview" aria-label="App preview" hidden={subtab !== 'preview' && focusTarget !== 'preview'}>
        <div id="preview-toolbar">
          <form className="preview-form" onSubmit={(event) => { event.preventDefault(); loadPreview(); }}>
            <input id="preview-url" type="text" aria-label="App address" placeholder="http://localhost:3000" value={previewInput} onChange={(event) => { setPreviewInput(event.target.value); if (previewError) setPreviewError(null); }} />
            <button type="submit">Load</button>
            <button type="button" id="preview-focus" aria-pressed={focusTarget === 'preview'} disabled={!previewTarget && !previewInput.trim()} title={previewTarget || previewInput.trim() ? 'Fill the window with the app preview and float the room panel' : 'Enter an app address first'} onClick={enterFocus}>◱ Focus</button>
            <button type="button" id="preview-point" className={'point-btn' + (pointingMode ? ' active' : '')} aria-pressed={pointingMode} disabled={!previewTarget} title={previewTarget ? (pointingMode ? 'Cancel pointing' : 'Point at an element in the preview') : 'Load an app address first'} onClick={() => void togglePreviewPoint()}>{pointingMode ? '◎ Point (on)' : '◎ Point'}</button>
          </form>
          {previewError && <p className="preview-error" role="alert">{previewError}</p>}
          {/* The room's launch command (room.md previewCommand): shown as text to copy, never run. */}
          {room?.previewCommand && <div className="preview-script" id="preview-command">
            <span className="preview-script-label">Launch command (run in your terminal):</span>
            <code id="preview-command-code">{room.previewCommand}</code>
            <button type="button" className="preview-script-copy" aria-label="Copy launch command" onClick={() => void copyPreviewCommand(room.previewCommand!)}>{commandCopy === 'copied' ? 'Copied' : 'Copy'}</button>
            {commandCopy === 'failed' && <span className="preview-error" id="preview-command-error" role="status">Couldn't copy here: select the command and copy it yourself.</span>}
          </div>}
          <div className="preview-script">
            <span className="preview-script-label">Route script (paste into your dev app):</span>
            <code id="preview-script-code">{scriptSnippet}</code>
            <button type="button" className="preview-script-copy" onClick={() => void copyScriptSnippet()}>{scriptCopied ? 'Copied' : 'Copy'}</button>
          </div>
          {previewTarget && <div className="preview-route-line" aria-label="Preview route">{previewTarget.host} · {previewRoute ?? previewTarget.initialRoute}</div>}
        </div>
        <div id="preview-stage">
          {previewTarget
            ? <iframe ref={previewFrame} id="preview-frame" title="App preview frame" src={previewTarget.url} onLoad={() => { try { previewFrame.current?.contentWindow?.postMessage({ type: 'agent-room:preview-ping' }, previewTarget.origin); } catch {} }} />
            : <p className="preview-empty">Enter a local app address above (for example <code>http://localhost:3000</code>) and click Load to preview it here.</p>}
        </div>
      </section>
    </div>
    </div>
  </main>;
}
