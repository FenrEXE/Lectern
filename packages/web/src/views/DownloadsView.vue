<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import type { LibraryRequest } from '@lectern/shared';
import { api } from '../api';
import BookCover from '../components/BookCover.vue';
import { joinNames, seriesLabel } from '../format';
import { isAdmin } from '../session';

// Everything added to the library, newest first. While anything is still on
// its way, the list refreshes every few seconds (from Lectern only, never MAM).
const items = ref<LibraryRequest[]>();
const error = ref<string>();
const retrying = ref<number>();
const sending = ref<number>();
const kindleNotes = ref<Record<number, { ok: boolean; text: string }>>({});

async function sendToKindle(id: number): Promise<void> {
  sending.value = id;
  try {
    kindleNotes.value[id] = { ok: true, text: (await api.sendToKindle(id)).message };
    clearTimeout(timer);
    await load();
  } catch (err) {
    kindleNotes.value[id] = { ok: false, text: (err as Error).message };
  } finally {
    sending.value = undefined;
  }
}
// Admins can switch between their own downloads and everyone's.
const everyone = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;

const isActive = (r: LibraryRequest) => ['sending', 'downloading', 'importing'].includes(r.status);
const active = computed(() => items.value?.some(isActive));

// Problems first (they need you), then what's on its way, then what's done.
const groups = computed(() => {
  const all = items.value ?? [];
  return [
    { id: 'failed', title: 'Needs a look', items: all.filter((r) => r.status === 'failed') },
    { id: 'active', title: 'On the way', items: all.filter(isActive) },
    { id: 'done', title: 'Done', items: all.filter((r) => r.status === 'done') },
  ].filter((g) => g.items.length);
});

async function load(): Promise<void> {
  try {
    items.value = await api.requests(everyone.value);
    error.value = undefined;
  } catch (err) {
    error.value = (err as Error).message;
  }
  timer = setTimeout(load, active.value ? 3_000 : 30_000);
}

function showEveryone(value: boolean): void {
  everyone.value = value;
  clearTimeout(timer);
  items.value = undefined;
  void load();
}

async function retry(id: number): Promise<void> {
  retrying.value = id;
  try {
    await api.retry(id);
    clearTimeout(timer);
    await load();
  } finally {
    retrying.value = undefined;
  }
}

function minutes(seconds?: number): string {
  if (!seconds) return '';
  if (seconds < 90) return 'less than 2 min left';
  const m = Math.round(seconds / 60);
  return m < 90 ? `${m} min left` : `${Math.round(m / 60)} h left`;
}

function statusText(r: LibraryRequest): string {
  switch (r.status) {
    case 'sending':
      return 'Sending to the torrent client…';
    case 'downloading':
      return ['Downloading', `${Math.floor(r.progress * 100)}%`, minutes(r.etaSeconds)].filter(Boolean).join(' · ');
    case 'importing':
      return 'Adding to your library…';
    case 'done':
      return r.kindleSentAt ? 'In your library · sent to Kindle' : 'In your library';
    case 'failed':
      return 'Didn’t work';
  }
}

onMounted(load);
onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <h1 class="page-title">Downloads</h1>
  <p class="page-lead">Everything you’ve added, from the torrent client to your library. This page updates by itself.</p>
  <div v-if="isAdmin" class="segmented whose" role="group" aria-label="Whose downloads">
    <button type="button" :aria-pressed="!everyone" @click="showEveryone(false)">Mine</button>
    <button type="button" :aria-pressed="everyone" @click="showEveryone(true)">Everyone’s</button>
  </div>

  <p v-if="error" class="notice notice--error">Can’t load downloads: {{ error }}</p>
  <p v-else-if="!items" class="muted">Loading…</p>
  <div v-else-if="items.length === 0" class="notice">
    <p>Nothing here yet. Books you add show up here while they download.</p>
    <div class="btn-row"><RouterLink to="/search" class="btn btn--primary">Find a book</RouterLink></div>
  </div>

  <section v-for="group in groups" v-else :key="group.id">
    <h2 class="section-title">{{ group.title }} <span class="count">{{ group.items.length }}</span></h2>
    <ul class="card-list">
      <li v-for="r in group.items" :key="r.id" class="card item" :class="`item--${r.status}`">
        <BookCover class="card__cover" :src="r.book.coverUrl" :title="r.book.title" :shape="r.kind === 'audiobook' ? 'square' : 'portrait'" />
        <div class="card__text">
          <span class="card__title">{{ r.book.title }}</span>
          <span v-if="seriesLabel(r.book.series)" class="card__series">{{ seriesLabel(r.book.series) }}</span>
          <span class="card__meta">{{ joinNames(r.book.authors) }} · {{ r.kind === 'ebook' ? 'Ebook' : 'Audiobook' }}</span>
          <span v-if="everyone && r.userName" class="card__meta">For {{ r.userName }}</span>

          <span class="status">
            <span class="dot" aria-hidden="true" />
            {{ statusText(r) }}
          </span>
          <progress
            v-if="r.status === 'downloading'"
            :value="r.progress"
            max="1"
            :aria-label="`${r.book.title}: ${Math.floor(r.progress * 100)}% downloaded`"
          />
          <span v-if="r.message" class="message">{{ r.message }}</span>

          <div v-if="r.status === 'failed' || (r.status === 'done' && r.kind === 'ebook')" class="card__actions">
            <button v-if="r.status === 'failed'" type="button" class="btn btn--primary btn--small" :disabled="retrying === r.id" @click="retry(r.id)">
              {{ retrying === r.id ? 'Retrying…' : 'Try again' }}
            </button>
            <button
              v-if="r.status === 'done' && r.kind === 'ebook'"
              type="button"
              class="btn btn--small"
              :disabled="sending === r.id"
              @click="sendToKindle(r.id)"
            >
              {{ sending === r.id ? 'Sending…' : r.kindleSentAt ? 'Send to Kindle again' : 'Send to Kindle' }}
            </button>
          </div>
          <span v-if="kindleNotes[r.id]" :class="kindleNotes[r.id]!.ok ? 'msg-ok' : 'msg-error'" role="status">{{ kindleNotes[r.id]!.text }}</span>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.whose { margin: 0 0 4px; }

.status {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  font-size: 14px;
  font-weight: 600;
}

.dot {
  width: 9px;
  height: 9px;
  flex: none;
  border-radius: 50%;
  background: var(--text-muted);
}

.item--downloading .dot,
.item--sending .dot,
.item--importing .dot { background: var(--warn-dot); }
.item--done .dot { background: var(--ok); }
.item--failed .dot { background: var(--danger); }
.item--failed { border-color: color-mix(in srgb, var(--danger) 35%, var(--border)); }

progress {
  width: 100%;
  height: 8px;
  margin-top: 4px;
  accent-color: var(--green-500);
}

.message {
  font-size: 13px;
  line-height: 1.4;
  color: var(--text-muted);
}

.item--failed .message { color: var(--danger); }
</style>
