<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import type { AvailabilityResponse, Book, LibraryRequest, MamTorrent, MediaKind, Mousetrap, MousetrapMode } from '@lectern/shared';
import { api, ApiError, type Owned } from '../api';
import { duration, joinNames, seriesLabel } from '../format';
import BookCover from './BookCover.vue';

// The book page, as a sheet over a list. From Search, the book's torrents
// came with the search, so opening it costs MAM nothing. From an author or
// series page (books from Audible/Google), opening it asks MAM for this one book.
const props = defineProps<{ book: Book & { id: string }; kind: MediaKind; torrents?: MamTorrent[] }>();
const emit = defineEmits<{ close: [] }>();

const dialog = ref<HTMLDialogElement>();
const availability = ref<AvailabilityResponse>();
const loadError = ref<string>();
const showAllText = ref(false);
const showOthers = ref(false);

const best = computed(() => availability.value?.matches[0]);

// "Add to Library": which torrent was added (or is being added), and any problem.
const canAdd = ref(true);
const adding = ref<string>();
const added = ref<LibraryRequest>();
const addError = ref<string>();
// The MAM account check said "not now" (unsatisfied limit, buffer): show why,
// and let the person add anyway if they know better.
const warning = ref<{ torrent: MamTorrent; message: string }>();

async function add(t: MamTorrent, force = false): Promise<void> {
  adding.value = t.id;
  addError.value = undefined;
  warning.value = undefined;
  try {
    added.value = await api.addToLibrary(props.book, props.kind, t, force);
  } catch (err) {
    if (err instanceof ApiError && err.code === 'account-check') warning.value = { torrent: t, message: err.message };
    else addError.value = (err as Error).message;
  } finally {
    adding.value = undefined;
  }
}

// Already yours? (Audiobookshelf, or added with Lectern.) Asked once per book; never MAM.
const owned = ref<Owned>();
async function checkOwned(): Promise<void> {
  owned.value = undefined;
  try {
    owned.value = (await api.libraryHas(props.kind, [props.book])).owned[props.book.id];
  } catch {
    /* only a hint */
  }
}

// Not on MAM yet: set a mousetrap, which checks about every 12 hours.
const trap = ref<Mousetrap>();
const trapError = ref<string>();
const settingTrap = ref(false);

async function setTrap(mode: MousetrapMode): Promise<void> {
  settingTrap.value = true;
  trapError.value = undefined;
  try {
    trap.value = await api.setMousetrap(props.book, props.kind, mode);
  } catch (err) {
    trapError.value = (err as Error).message;
  } finally {
    settingTrap.value = false;
  }
}

async function check(): Promise<void> {
  availability.value = undefined;
  loadError.value = undefined;
  if (props.torrents) {
    availability.value = { status: 'ok', queries: [], matches: props.torrents, others: [] };
    return;
  }
  try {
    availability.value = await api.availability(props.book, props.kind);
  } catch (err) {
    loadError.value = (err as Error).message;
  }
}

function torrentLine(t: MamTorrent): string {
  const formats = t.formats.map((f) => f.toUpperCase()).join('/');
  return [formats, t.size, `${t.seeders} seeding`].filter(Boolean).join(' · ');
}

function badges(t: MamTorrent): string[] {
  return [
    t.freeleech && 'Freeleech',
    t.collection && 'Series pack',
    t.snatched && 'Downloaded before',
  ].filter((b): b is string => !!b);
}

onMounted(() => {
  dialog.value?.showModal();
  void check();
  void checkOwned();
  api.status().then(
    (s) => (canAdd.value = s.canAdd[props.kind]),
    () => undefined,
  );
});
watch(
  () => props.book.id,
  () => {
    added.value = undefined;
    addError.value = undefined;
    warning.value = undefined;
    trap.value = undefined;
    trapError.value = undefined;
    void check();
    void checkOwned();
  },
);

// Clicking the dimmed area around the sheet closes it.
function onBackdrop(e: MouseEvent): void {
  if (e.target === dialog.value) dialog.value?.close();
}
</script>

<template>
  <dialog ref="dialog" class="sheet" aria-labelledby="sheet-title" @close="emit('close')" @click="onBackdrop">
    <div class="sheet__body">
      <span class="grip" aria-hidden="true" />
      <button type="button" class="close" aria-label="Close" @click="dialog?.close()">
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
        </svg>
      </button>

      <header class="head">
        <BookCover
          class="head__cover"
          :src="book.coverUrl"
          :title="book.title"
          :shape="kind === 'audiobook' ? 'square' : 'portrait'"
          :width="150"
        />
        <div class="head__text">
          <h2 id="sheet-title">{{ book.title }}</h2>
          <p v-if="book.subtitle && book.subtitle !== seriesLabel(book.series)" class="subtitle">{{ book.subtitle }}</p>
          <p v-if="book.series?.[0]" class="series">
            <RouterLink
              :to="{ name: 'series', params: { name: book.series[0].name }, query: { author: book.authors[0], authorId: book.authorIds?.[book.authors[0] ?? ''], kind } }"
              @click="dialog?.close()"
            >
              {{ seriesLabel(book.series) }}
            </RouterLink>
          </p>
          <p class="muted authors">
            <template v-for="(a, i) in book.authors" :key="a">
              <span v-if="i > 0">{{ i === book.authors.length - 1 ? ' and ' : ', ' }}</span>
              <RouterLink :to="{ name: 'author', params: { name: a }, query: { kind, id: book.authorIds?.[a] } }" @click="dialog?.close()">{{ a }}</RouterLink>
            </template>
          </p>
          <p v-if="kind === 'audiobook' && book.narrators?.length" class="muted">
            Narrated by {{ joinNames(book.narrators) }}
          </p>
          <p class="muted small">
            {{ [book.publishedYear, kind === 'audiobook' ? duration(book.durationMinutes) : undefined].filter(Boolean).join(' · ') }}
          </p>
        </div>
      </header>

      <p v-if="owned" class="notice notice--ok owned" role="status">
        {{ owned === 'library' ? 'This book is already in your library.' : 'You’ve added this book; it’s on its way.' }}
        <RouterLink v-if="owned === 'requested'" to="/downloads" @click="dialog?.close()">See Downloads</RouterLink>
      </p>

      <section class="availability" aria-live="polite">
        <h3>On MAM</h3>

        <p v-if="loadError" class="notice notice--error">Couldn’t check MAM: {{ loadError }}</p>
        <p v-else-if="!availability" class="muted">Checking MAM…</p>

        <template v-else-if="availability.status === 'ok'">
          <template v-if="best">
            <p class="best-label">Best match</p>
            <div class="torrent torrent--best">
              <span class="torrent__title">{{ best.title }}</span>
              <span class="torrent__meta">{{ torrentLine(best) }}</span>
              <span v-if="badges(best).length" class="badges">
                <span v-for="b in badges(best)" :key="b" class="badge" :class="{ 'badge--quiet': b === 'Downloaded before' }">{{ b }}</span>
              </span>
            </div>
            <div v-if="added" class="added" role="status">
              <strong>Added.</strong> {{ added.torrentTitle }} is on its way.
              <RouterLink to="/downloads" @click="dialog?.close()">See Downloads</RouterLink>
            </div>
            <button
              v-else
              type="button"
              class="primary"
              :disabled="!canAdd || !!adding"
              @click="add(best)"
            >
              {{ adding === best.id ? 'Adding…' : owned === 'library' ? 'Add again' : 'Add to Library' }}
            </button>
            <p v-if="!canAdd && !added" class="muted small center">
              Adding isn’t set up yet for {{ kind === 'ebook' ? 'ebooks' : 'audiobooks' }}.
            </p>
            <p v-if="addError" class="notice notice--error add-msg">{{ addError }}</p>
            <div v-if="warning" class="notice notice--warn add-msg" role="alert">
              <p><strong>Check your MAM account first.</strong> {{ warning.message }}</p>
              <div class="btn-row">
                <button type="button" class="btn btn--quiet btn--small" @click="warning = undefined">Cancel</button>
                <button type="button" class="btn btn--danger btn--small" :disabled="!!adding" @click="add(warning.torrent, true)">Add anyway</button>
              </div>
            </div>

            <ul v-if="availability.matches.length > 1" class="torrents">
              <li v-for="t in availability.matches.slice(1)" :key="t.id" class="torrent torrent--row">
                <span class="torrent__text">
                  <span class="torrent__title">{{ t.title }}</span>
                  <span class="torrent__meta">{{ torrentLine(t) }}</span>
                  <span v-if="badges(t).length" class="badges">
                    <span v-for="b in badges(t)" :key="b" class="badge" :class="{ 'badge--quiet': b === 'Downloaded before' }">{{ b }}</span>
                  </span>
                </span>
                <button
                  v-if="canAdd && !added"
                  type="button"
                  class="get"
                  :disabled="!!adding"
                  :aria-label="`Add this version: ${t.title}, ${torrentLine(t)}`"
                  @click="add(t)"
                >
                  {{ adding === t.id ? '…' : 'Get' }}
                </button>
              </li>
            </ul>
          </template>
          <div v-else class="trap-box">
            <p class="notice">Not on MAM yet.</p>
            <div v-if="trap" class="added" role="status">
              <strong>Mousetrap set.</strong>
              {{ trap.mode === 'auto' ? 'It’ll be added to your library when it turns up.' : 'You’ll see it under Traps when it turns up.' }}
              <RouterLink to="/mousetraps" @click="dialog?.close()">See Traps</RouterLink>
            </div>
            <template v-else>
              <p class="muted small">Set a mousetrap: Lectern checks MAM for it about every 12 hours.</p>
              <div class="trap-buttons">
                <button type="button" class="primary" :disabled="settingTrap" @click="setTrap('notify')">Tell me when it’s on MAM</button>
                <button type="button" class="get trap-auto" :disabled="settingTrap" @click="setTrap('auto')">Add it automatically</button>
              </div>
            </template>
            <p v-if="trapError" class="notice notice--error">{{ trapError }}</p>
          </div>

          <template v-if="availability.others.length">
            <button type="button" class="link-btn" :aria-expanded="showOthers" @click="showOthers = !showOthers">
              {{ showOthers ? 'Hide' : 'Show' }} {{ availability.others.length }} other results
            </button>
            <ul v-if="showOthers" class="torrents">
              <li v-for="t in availability.others" :key="t.id" class="torrent">
                <span class="torrent__title">{{ t.title }}</span>
                <span class="torrent__meta">{{ joinNames(t.authors) }} · {{ torrentLine(t) }}</span>
              </li>
            </ul>
          </template>
        </template>

        <p v-else class="notice notice--warn">{{ availability.message }}</p>
      </section>

      <section v-if="book.description" class="about">
        <h3>About this book</h3>
        <p :class="{ clamp: !showAllText }">{{ book.description }}</p>
        <button v-if="book.description.length > 240" type="button" class="link-btn" @click="showAllText = !showAllText">
          {{ showAllText ? 'Show less' : 'Read more' }}
        </button>
      </section>
    </div>
  </dialog>
</template>

<style scoped>
.sheet {
  width: min(640px, 100%);
  max-width: 100%;
  max-height: 92dvh;
  margin: auto auto 0;
  padding: 0;
  color: var(--text);
  background: var(--bg);
  border: 0;
  border-radius: 20px 20px 0 0;
  box-shadow: 0 -8px 30px rgb(0 0 0 / 0.18);
}

@media (min-width: 700px) {
  .sheet { margin: auto; border-radius: 20px; }
  .grip { display: none; }
}

.sheet::backdrop { background: rgb(0 0 0 / 0.5); }

.sheet__body {
  position: relative;
  padding: 22px 20px calc(24px + env(safe-area-inset-bottom));
}

/* The little bar that says "this is a sheet" on phones. */
.grip {
  position: absolute;
  top: 8px;
  left: 50%;
  width: 40px;
  height: 4px;
  margin-left: -20px;
  background: var(--border);
  border-radius: 999px;
}

.close {
  position: absolute;
  top: 12px;
  right: 12px;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  color: var(--text-muted);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 50%;
  cursor: pointer;
}

.head {
  display: flex;
  gap: 16px;
  padding-right: 40px;
}

.head__cover { width: 120px; flex: none; align-self: flex-start; }
.head__text { min-width: 0; }

.head h2 {
  margin: 0 0 4px;
  font-size: 22px;
  line-height: 1.2;
}

.head p { margin: 0 0 4px; }

.subtitle { font-size: 15px; }
.series { font-weight: 600; color: var(--series); }
.series a { color: inherit; text-underline-offset: 3px; }
.authors a { color: var(--text); text-underline-offset: 3px; }
.muted { font-size: 14px; }
.center { text-align: center; }
.owned { margin: 16px 0 0; font-size: 14px; }
.owned a { margin-left: 4px; color: inherit; }

h3 {
  margin: 24px 0 10px;
  font-size: 17px;
}

.best-label {
  margin: 0 0 6px;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-muted);
}

.torrents {
  display: grid;
  gap: 8px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}

.torrent {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
}

.torrent--best { border-color: var(--series); border-width: 2px; }

.torrent--row {
  flex-direction: row;
  align-items: center;
  gap: 10px;
}

.torrent__text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.torrent__title { font-weight: 600; font-size: 15px; overflow-wrap: anywhere; }
.torrent__meta { font-size: 13px; color: var(--text-muted); }

.get {
  min-width: 56px;
  min-height: 44px;
  padding: 0 12px;
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  color: var(--accent);
  background: transparent;
  border: 1px solid var(--accent);
  border-radius: 10px;
  cursor: pointer;
}

.get:disabled { opacity: 0.5; cursor: not-allowed; }

.added {
  margin-top: 12px;
  padding: 14px 16px;
  font-size: 15px;
  color: var(--accent-text);
  background: var(--accent);
  border-radius: var(--radius);
}

.added a {
  display: inline-block;
  margin-left: 4px;
  font-weight: 600;
  color: inherit;
}

.primary {
  width: 100%;
  min-height: 52px;
  margin-top: 12px;
  font: inherit;
  font-size: 17px;
  font-weight: 600;
  color: var(--accent-text);
  background: var(--accent);
  border: 0;
  border-radius: var(--radius);
  cursor: pointer;
}

.primary:disabled { opacity: 0.55; cursor: not-allowed; }
.add-msg { margin: 12px 0 0; }

.about p {
  margin: 0;
  line-height: 1.55;
  white-space: pre-line;
}

.clamp {
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.trap-box .notice { margin-bottom: 8px; }
.trap-buttons { display: grid; gap: 8px; }
.trap-buttons .primary { margin-top: 0; }
.trap-auto { width: 100%; }
</style>
