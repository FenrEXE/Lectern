// The one place the web app talks to the Lectern server.
import type {
  AuthorResponse,
  NotOnMamResponse,
  AvailabilityResponse,
  Book,
  DetailsResponse,
  LibraryRequest,
  MamStatsResponse,
  MamTorrent,
  MediaKind,
  MeResponse,
  Mousetrap,
  MousetrapMode,
  MousetrapsResponse,
  Profile,
  ProfileLibrary,
  OnMamRequest,
  OnMamResponse,
  ProfilesResponse,
  SearchResponse,
  TidyRun,
  TidyRunResponse,
  SeriesResponse,
  StatusResponse,
} from '@lectern/shared';

/** Called when the server says "please sign in" (e.g. the session expired). */
let onSignedOut: () => void = () => undefined;
export function whenSignedOut(handler: () => void): void {
  onSignedOut = handler;
}

/** An error from the server, with its machine-readable code when it sent one. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** e.g. 'account-check': the MAM account check said no, and adding anyway is allowed. */
    readonly code?: string,
  ) {
    super(message);
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/')) onSignedOut();
    let message = `${url} answered ${res.status}`;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      if (body.error) message = body.error;
      code = body.code;
    } catch {
      /* not JSON; keep the generic message */
    }
    throw new ApiError(message, res.status, code);
  }
  return (await res.json()) as T;
}

const post = <T>(url: string, body?: unknown) =>
  request<T>(url, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const put = <T>(url: string, body: unknown) => request<T>(url, { method: 'PUT', body: JSON.stringify(body) });

// ── Admin panel shapes (mirroring the server) ──

export interface SettingView {
  key: string;
  value: string | null;
  secret: boolean;
  isSet: boolean;
  hint?: string;
  source: 'saved' | 'environment' | 'default';
}

/** Lectern-only options (no environment variable), set by an admin. */
export interface AppOptions {
  showProfiles: boolean;
  trapUnsatReserve: number;
  trapDailyAutoAdds: number;
  trapMinRatio: number;
}

export interface AdminSettings {
  settings: SettingView[];
  options: AppOptions;
  /** The VPN interface MAM traffic must use; only set in the environment. */
  mamInterface: string | null;
}

export interface TestResult {
  ok: boolean;
  message: string;
}

export interface AbsLibrary {
  id: string;
  name: string;
  mediaType: string;
  folders: string[];
}

export interface FolderListing {
  path: string;
  parent: string | null;
  folders: string[];
  writable: boolean;
}

export interface ProfileInput {
  name?: string;
  password?: string;
  role?: 'admin' | 'member';
  defaultKind?: MediaKind;
  language?: string;
  libraries?: Partial<Record<MediaKind, ProfileLibrary>>;
}

export type NotifyFormat = 'ntfy' | 'discord' | 'json';

/** Your own delivery settings (GET /api/me/delivery). */
export interface Delivery {
  notifyUrl: string | null;
  notifyFormat: NotifyFormat;
  kindleEmail: string | null;
  /** Send each new ebook to the Kindle as soon as it's filed. */
  kindleAuto: boolean;
  /** An admin has set up an email account to send from. */
  kindleReady: boolean;
}

/** 'library': it's in your library. 'requested': you've added it and it's on its way. */
export type Owned = 'library' | 'requested';

export const api = {
  // ── Signing in ──
  me: () => request<MeResponse>('/api/auth/me'),
  profiles: () => request<ProfilesResponse>('/api/auth/profiles'),
  setup: (input: { code: string; name: string; password: string; showProfiles: boolean }) =>
    post<MeResponse>('/api/auth/setup', input),
  login: (name: string, password: string) => post<MeResponse>('/api/auth/login', { name, password }),
  logout: () => post<{ ok: true }>('/api/auth/logout'),
  updateMe: (changes: { defaultKind?: MediaKind; language?: string; currentPassword?: string; newPassword?: string }) =>
    put<Profile>('/api/me', changes),

  delivery: () => request<Delivery>('/api/me/delivery'),
  saveDelivery: (changes: Partial<Omit<Delivery, 'kindleReady'>>) => put<Delivery>('/api/me/delivery', changes),
  testNotify: () => post<{ ok: true; message: string }>('/api/me/delivery/test-notify'),

  status: () => request<StatusResponse>('/api/status'),
  mamStats: () => request<MamStatsResponse>('/api/mam/stats'),
  refreshMamStats: () => post<MamStatsResponse>('/api/mam/stats/refresh'),

  // ── Finding books ──
  /** Search MAM: one request (or none if cached). Only call on Enter, never while typing. */
  search: (q: string, kind: MediaKind, signal?: AbortSignal, cachedOnly = false) =>
    request<SearchResponse>(`/api/search?${new URLSearchParams({ q, kind, ...(cachedOnly ? { cached: '1' } : {}) })}`, {
      signal,
    }),

  /** Covers and descriptions for found books, from Audible/Google/Open Library (never MAM). */
  details: (kind: MediaKind, books: Array<{ id: string; title: string; author?: string }>) =>
    post<DetailsResponse>('/api/books/details', { kind, books }),

  /** `id` is Audible's author ID, when known: it keeps look-alike names off the page. */
  author: (name: string, kind: MediaKind, id?: string) =>
    request<AuthorResponse>(`/api/author?${new URLSearchParams({ name, kind, ...(id ? { id } : {}) })}`),

  series: (name: string, author: string | undefined, kind: MediaKind, authorId?: string) =>
    request<SeriesResponse>(
      `/api/series?${new URLSearchParams({ name, kind, ...(author ? { author } : {}), ...(author && authorId ? { authorId } : {}) })}`,
    ),

  /** "Check MAM" on an author or series page: one MAM search for all its books. */
  onMam: (request: OnMamRequest) => post<OnMamResponse>('/api/onmam', request),

  availability: (book: Book, kind: MediaKind) =>
    post<AvailabilityResponse>('/api/availability', {
      kind,
      book: { title: book.title, subtitle: book.subtitle, authors: book.authors, series: book.series, isbn: book.isbn },
    }),

  /** Books Audible/Google know that the last MAM search for these words didn't find. Never MAM. */
  notOnMam: (q: string, kind: MediaKind, signal?: AbortSignal) =>
    request<NotOnMamResponse>(`/api/search/not-on-mam?${new URLSearchParams({ q, kind })}`, { signal }),

  /** Which of these books this profile already has (Audiobookshelf, or added with Lectern). Never MAM. */
  libraryHas: (kind: MediaKind, books: Array<Pick<Book, 'title' | 'authors' | 'asin' | 'isbn'> & { id: string }>) =>
    post<{ owned: Record<string, Owned>; checked: boolean }>('/api/library/has', {
      kind,
      books: books.slice(0, 100).map((b) => ({ id: b.id, title: b.title, authors: b.authors.slice(0, 10), asin: b.asin, isbn: b.isbn })),
    }),

  // ── Add to Library ──
  requests: (everyone = false) => request<LibraryRequest[]>(`/api/requests${everyone ? '?all=1' : ''}`),

  /** `force`: add even though the MAM account check warned against it. */
  addToLibrary: (book: Book, kind: MediaKind, torrent: MamTorrent, force = false) =>
    post<LibraryRequest>('/api/requests', {
      kind,
      force,
      torrent: { id: torrent.id, title: torrent.title, sizeBytes: torrent.sizeBytes, freeleech: torrent.freeleech },
      book: {
        title: book.title,
        subtitle: book.subtitle,
        authors: book.authors,
        narrators: book.narrators,
        series: book.series,
        description: book.description,
        asin: book.asin,
        isbn: book.isbn,
        publishedYear: book.publishedYear,
        durationMinutes: book.durationMinutes,
        coverUrl: book.coverUrl,
      },
    }),

  retry: (id: number) => post<LibraryRequest>(`/api/requests/${id}/retry`),
  sendToKindle: (id: number) => post<{ ok: true; message: string }>(`/api/requests/${id}/kindle`),

  // ── Mousetraps: books you're waiting for on MAM ──
  mousetraps: (everyone = false) => request<MousetrapsResponse>(`/api/mousetraps${everyone ? '?all=1' : ''}`),
  setMousetrap: (book: Book, kind: MediaKind, mode: MousetrapMode) =>
    post<Mousetrap>('/api/mousetraps', {
      kind,
      mode,
      book: {
        title: book.title,
        subtitle: book.subtitle,
        authors: book.authors,
        narrators: book.narrators,
        series: book.series,
        description: book.description,
        asin: book.asin,
        isbn: book.isbn,
        publishedYear: book.publishedYear,
        durationMinutes: book.durationMinutes,
        coverUrl: book.coverUrl,
        language: book.language,
      },
    }),
  changeMousetrap: (id: number, changes: { mode?: MousetrapMode; paused?: boolean }) =>
    request<Mousetrap>(`/api/mousetraps/${id}`, { method: 'PATCH', body: JSON.stringify(changes) }),
  removeMousetrap: (id: number) => request<{ ok: true }>(`/api/mousetraps/${id}`, { method: 'DELETE' }),
  checkMousetrap: (id: number) => post<Mousetrap>(`/api/mousetraps/${id}/check`),
  /** `force`: add even though the MAM account check warned against it. */
  addFromMousetrap: (id: number, force = false) => post<Mousetrap>(`/api/mousetraps/${id}/add`, { force }),

  // ── Admin ──
  admin: {
    settings: () => request<AdminSettings>('/api/admin/settings'),
    saveSettings: (changes: { values?: Record<string, string | null>; options?: Partial<AppOptions> }) =>
      put<AdminSettings>('/api/admin/settings', changes),
    test: (service: 'mam' | 'torrent' | 'audiobookshelf' | 'google' | 'smtp') => post<TestResult>(`/api/admin/test/${service}`),
    absLibraries: () => request<AbsLibrary[]>('/api/admin/abs/libraries'),
    tidy: () => request<TidyRunResponse>('/api/admin/tidy'),
    tidyScan: (libraryId: string) => post<TidyRun>('/api/admin/tidy/scan', { libraryId }),
    tidyApply: (runId: number, items: number[]) => post<TidyRun>(`/api/admin/tidy/${runId}/apply`, { items }),
    tidyUndo: (runId: number, items?: number[]) => post<TidyRun>(`/api/admin/tidy/${runId}/undo`, items ? { items } : {}),
    folders: (path: string) => request<FolderListing>(`/api/admin/folders?${new URLSearchParams({ path })}`),
    /** Will books be hardlinked into this library folder, or copied? */
    hardlinkCheck: (dir: string) =>
      request<{ result: 'linked' | 'copy' | 'unknown'; message: string }>(`/api/admin/hardlink-check?${new URLSearchParams({ dir })}`),
    users: () => request<Profile[]>('/api/admin/users'),
    addUser: (input: ProfileInput) => post<Profile>('/api/admin/users', input),
    updateUser: (id: number, changes: ProfileInput) => put<Profile>(`/api/admin/users/${id}`, changes),
    removeUser: (id: number) => request<{ ok: true }>(`/api/admin/users/${id}`, { method: 'DELETE' }),
  },
};
