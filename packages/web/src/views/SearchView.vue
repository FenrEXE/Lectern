<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { BookDetails, FoundBook, MediaKind, NotOnMamResponse, SearchResponse } from '@lectern/shared';
import { api, type Owned } from '../api';
import BookRow from '../components/BookRow.vue';
import BookSheet from '../components/BookSheet.vue';
import { askToSearch, takeSearchAsk } from '../searchIntent';
import { defaultKind } from '../session';

// Search MAM first: pressing Search sends one MAM request (none if someone
// searched the same thing recently), and only books MAM has are listed.
// Covers and descriptions are then filled in from Audible, Google Books and
// Open Library, never MAM.
//
// The search lives in the address (?q=...&kind=...), so results survive a
// refresh and the back button works as expected.
const route = useRoute();
const router = useRouter();

const q = computed(() => (typeof route.query.q === 'string' ? route.query.q : ''));
const kind = computed<MediaKind>(() =>
  route.query.kind === 'ebook' || route.query.kind === 'audiobook' ? route.query.kind : defaultKind.value,
);

const typed = ref(q.value);
const result = ref<SearchResponse>();
const details = ref<Record<string, BookDetails>>({});
const loading = ref(false);
const error = ref<string>();
const open = ref<FoundBook>();
const showOthers = ref(false);
// Books Audible/Google know that MAM didn't have: open one to set a mousetrap.
// Asked after the MAM search, and never sends MAM anything.
const notOnMam = ref<NotOnMamResponse>();

async function loadNotOnMam(query: string, k: MediaKind, signal: AbortSignal): Promise<void> {
  try {
    const answer = await api.notOnMam(query, k, signal);
    if (!signal.aborted) notOnMam.value = answer;
  } catch {
    // Only an extra; the MAM results stand on their own.
  }
}
// Books you already have, by id: marked so nobody downloads twice by accident.
const owned = ref<Record<string, Owned>>({});

let inFlight: AbortController | undefined;

/** A found book with whatever details have arrived. MAM's own facts win. */
const withDetails = (b: FoundBook): FoundBook => {
  const d = details.value[b.id];
  if (!d) return b;
  return {
    ...d,
    ...b,
    narrators: b.narrators?.length ? b.narrators : d.narrators,
    series: b.series ?? d.series,
    isbn: b.isbn ?? d.isbn,
  };
};

const books = computed(() => (result.value?.books ?? []).map(withDetails));
const others = computed(() => (result.value?.others ?? []).map(withDetails));

async function loadDetails(list: FoundBook[]): Promise<void> {
  const wanted = list
    .filter((b) => !details.value[b.id])
    .slice(0, 30)
    .map((b) => ({ id: b.id, title: b.title, author: b.authors[0] }));
  if (!wanted.length) return;
  try {
    details.value = { ...details.value, ...(await api.details(kind.value, wanted)) };
  } catch {
    // Covers are a nice-to-have; the list works without them.
  }
  // Details can add an ASIN, which recognises more of your books.
  void checkOwned(list.map(withDetails));
}

async function checkOwned(list: FoundBook[]): Promise<void> {
  const unknown = list.filter((b) => !owned.value[b.id]);
  if (!unknown.length) return;
  try {
    const answer = await api.libraryHas(kind.value, unknown);
    owned.value = { ...owned.value, ...answer.owned };
  } catch {
    // Only a hint; searching works without it.
  }
}

// A search contacts MAM only when Search was pressed (or a "Did you mean"
// tapped). Opening the page from a link, a refresh or the back button only
// shows a saved answer, so loading a page never contacts MAM.
async function load(): Promise<void> {
  const cachedOnly = !takeSearchAsk();
  inFlight?.abort();
  result.value = undefined;
  error.value = undefined;
  showOthers.value = false;
  owned.value = {};
  notOnMam.value = undefined;
  if (q.value.trim().length < 2) return;
  const controller = (inFlight = new AbortController());
  loading.value = true;
  try {
    result.value = await api.search(q.value, kind.value, controller.signal, cachedOnly);
    void checkOwned([...result.value.books, ...result.value.others]);
    void loadDetails(result.value.books);
    if (result.value.status === 'ok' && !result.value.notCached) void loadNotOnMam(q.value, kind.value, controller.signal);
  } catch (err) {
    if (!controller.signal.aborted) error.value = (err as Error).message;
  } finally {
    if (inFlight === controller) loading.value = false;
  }
}

watch([q, kind], () => {
  typed.value = q.value;
  void load();
}, { immediate: true });

watch(showOthers, (shown) => {
  if (shown && result.value) void loadDetails(result.value.others);
});

function submit(): void {
  const text = typed.value.trim();
  if (!text) return;
  askToSearch();
  // Same search again: the address doesn't change, so load directly.
  if (text === q.value && route.query.kind === kind.value) void load();
  else void router.push({ query: { q: text, kind: kind.value } });
}

function setKind(k: MediaKind): void {
  askToSearch();
  void router.replace({ query: { ...route.query, kind: k } });
}

function tryInstead(text: string): void {
  askToSearch();
  void router.push({ query: { q: text, kind: kind.value } });
}
</script>

<template>
  <form class="search" role="search" @submit.prevent="submit">
    <label for="search-box" class="visually-hidden">Search MAM</label>
    <input
      id="search-box"
      v-model="typed"
      type="search"
      placeholder="Author, title or series"
      autocomplete="off"
      enterkeyhint="search"
    />
    <button type="submit">Search</button>
  </form>

  <div class="segmented kinds" role="group" aria-label="What to look for">
    <button
      v-for="k in (['audiobook', 'ebook'] as const)"
      :key="k"
      type="button"
      :aria-pressed="kind === k"
      @click="setKind(k)"
    >
      {{ k === 'audiobook' ? 'Audiobooks' : 'Ebooks' }}
    </button>
  </div>

  <p v-if="!q" class="hint">Search MAM by author, title or series, then press Search.</p>

  <ul v-else-if="loading" class="card-list" aria-label="Loading results">
    <li v-for="n in 4" :key="n" class="skeleton" />
  </ul>

  <p v-else-if="error" class="notice notice--error">Search didn’t work: {{ error }}</p>

  <template v-else-if="result">
    <p v-if="result.status !== 'ok'" class="notice notice--warn">{{ result.message }}</p>

    <div v-else-if="result.notCached" class="notice nothing">
      <p>Press Search to look for “{{ result.query }}” on MAM.</p>
      <button type="button" class="btn btn--primary" @click="submit">Search MAM</button>
    </div>

    <template v-else>
      <div v-if="books.length === 0 && others.length === 0" class="notice nothing">
        <p>MAM has nothing for “{{ result.query }}”.</p>
        <button v-if="result.didYouMean" type="button" class="btn btn--primary" @click="tryInstead(result.didYouMean)">
          Search for “{{ result.didYouMean }}” instead
        </button>
        <p v-else class="muted small">Check the spelling, or try just the author’s surname.</p>
      </div>

      <ul v-if="books.length" class="card-list">
        <li v-for="book in books" :key="book.id">
          <BookRow
            :book="book"
            :kind="kind"
            :torrent="book.torrents[0]"
            :versions="book.torrents.length"
            :pack="book.pack"
            :owned="owned[book.id]"
            @open="open = book"
          />
        </li>
      </ul>
      <p v-else-if="others.length" class="notice">Nothing with “{{ result.query }}” in the title, author or series.</p>

      <p v-if="result.hiddenLanguages" class="muted small">
        {{ result.hiddenLanguages }} result{{ result.hiddenLanguages === 1 ? '' : 's' }} in other languages hidden (Settings → You).
      </p>

      <template v-if="others.length">
        <button type="button" class="link-btn more" :aria-expanded="showOthers" @click="showOthers = !showOthers">
          {{ showOthers ? 'Hide' : 'Show' }} {{ others.length }} more that matched another way (narrator, tags…)
        </button>
        <ul v-if="showOthers" class="card-list">
          <li v-for="book in others" :key="book.id">
            <BookRow
              :book="book"
              :kind="kind"
              :torrent="book.torrents[0]"
              :versions="book.torrents.length"
              :pack="book.pack"
              :owned="owned[book.id]"
              @open="open = book"
            />
          </li>
        </ul>
      </template>

      <section v-if="notOnMam?.books.length" class="not-on-mam">
        <h2 class="section-title">
          {{ notOnMam.partial ? 'Not in these results' : 'Not on MAM yet' }}
          <span class="count">{{ notOnMam.books.length }}</span>
        </h2>
        <p class="muted small">
          {{
            notOnMam.partial
              ? 'MAM sent its most results, so some of these may be further down. Search the exact title to be sure.'
              : 'From Audible and Google Books. Open one and set a mousetrap: Lectern tells you when it turns up.'
          }}
        </p>
        <ul class="card-list">
          <li v-for="book in notOnMam.books" :key="book.id">
            <BookRow :book="book" :kind="kind" missing @open="open = book" />
          </li>
        </ul>
      </section>
    </template>
  </template>

  <BookSheet v-if="open" :book="withDetails(open)" :kind="kind" :torrents="open.torrents" @close="open = undefined" />
</template>

<style scoped>
.search {
  position: sticky;
  top: calc(60px + env(safe-area-inset-top));
  z-index: 4;
  display: flex;
  gap: 8px;
  padding: 4px 0 8px;
  background: var(--bg);
}

.search input {
  flex: 1;
  min-width: 0;
  min-height: 48px;
  padding: 0 16px;
  font-size: 16px;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}

.search button {
  min-height: 48px;
  padding: 0 18px;
  font-size: 16px;
  font-weight: 600;
  color: var(--accent-text);
  background: var(--accent);
  border: 0;
  border-radius: var(--radius);
  cursor: pointer;
}

.kinds { margin: 4px 0 16px; background: var(--surface); }

.skeleton {
  height: 104px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  animation: pulse 1.2s ease-in-out infinite;
}

@keyframes pulse {
  50% { opacity: 0.5; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton { animation: none; }
}

.hint { color: var(--text-muted); }
.nothing .btn { text-decoration: none; }
.more { margin: 10px 0; }
.not-on-mam { margin-top: 24px; }
.not-on-mam .section-title { margin-top: 0; }
</style>
