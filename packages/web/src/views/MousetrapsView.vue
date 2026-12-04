<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import type { Mousetrap, MousetrapMode, MousetrapsResponse } from '@lectern/shared';
import { api, ApiError } from '../api';
import BookCover from '../components/BookCover.vue';
import { ago, joinNames, seriesLabel } from '../format';
import { isAdmin } from '../session';

// Mousetraps: books you're waiting for. Lectern checks MAM for each one about
// every 12 hours in the background (a few at a time, with a daily limit), and
// either tells you here when it turns up or adds it to your library itself.
const data = ref<MousetrapsResponse>();
const error = ref<string>();
const busy = ref<number>();
const everyone = ref(false);
const notes = ref<Record<number, string>>({});
// Traps where the MAM account check said "not now": the person may add anyway.
const warned = ref<Record<number, boolean>>({});

const groups = computed(() => {
  const traps = data.value?.traps ?? [];
  return [
    { title: 'Found', hint: 'On MAM now.', traps: traps.filter((t) => t.status === 'found') },
    { title: 'Watching', hint: 'Checked about every 12 hours.', traps: traps.filter((t) => t.status === 'watching' || t.status === 'paused') },
    { title: 'Added', hint: 'Sprung and added to the library.', traps: traps.filter((t) => t.status === 'added') },
  ].filter((g) => g.traps.length);
});

async function load(): Promise<void> {
  try {
    data.value = await api.mousetraps(everyone.value);
    error.value = undefined;
  } catch (err) {
    error.value = (err as Error).message;
  }
}

/** Run an action on one trap, then show the fresh list (or why it didn't work). */
async function act(trap: Mousetrap, action: () => Promise<unknown>): Promise<void> {
  busy.value = trap.id;
  delete notes.value[trap.id];
  delete warned.value[trap.id];
  try {
    await action();
    await load();
  } catch (err) {
    notes.value[trap.id] = (err as Error).message;
    if (err instanceof ApiError && err.code === 'account-check') warned.value[trap.id] = true;
  } finally {
    busy.value = undefined;
  }
}

const setMode = (t: Mousetrap, mode: MousetrapMode) => act(t, () => api.changeMousetrap(t.id, { mode }));
const setPaused = (t: Mousetrap, paused: boolean) => act(t, () => api.changeMousetrap(t.id, { paused }));
const remove = (t: Mousetrap) => act(t, () => api.removeMousetrap(t.id));
const check = (t: Mousetrap) => act(t, () => api.checkMousetrap(t.id));
const add = (t: Mousetrap, force = false) => act(t, () => api.addFromMousetrap(t.id, force));

function nextCheckText(t: Mousetrap): string {
  if (t.status === 'paused') return 'Paused';
  const hours = Math.max(0, Math.round((t.nextCheck - Date.now()) / 3_600_000));
  const next = hours < 1 ? 'Next check soon' : `Next check in about ${hours} h`;
  return t.lastChecked ? `Checked ${ago(t.lastChecked)} · ${next}` : next;
}

function torrentLine(t: Mousetrap): string {
  const tor = t.torrent;
  if (!tor) return '';
  return [tor.formats.map((f) => f.toUpperCase()).join('/'), tor.size, `${tor.seeders} seeding`, tor.freeleech ? 'Freeleech' : undefined]
    .filter(Boolean)
    .join(' · ');
}

function showEveryone(value: boolean): void {
  everyone.value = value;
  data.value = undefined;
  void load();
}

onMounted(load);
</script>

<template>
  <h1>Mousetraps</h1>
  <p class="lead">
    Books you’re waiting for. Set one from any book that isn’t on MAM yet (search, an author or a series page). Lectern
    checks MAM for it about every 12 hours and tells you, or adds it straight away, when it turns up.
  </p>

  <div v-if="isAdmin" class="segmented whose" role="group" aria-label="Whose mousetraps">
    <button type="button" :aria-pressed="!everyone" @click="showEveryone(false)">Mine</button>
    <button type="button" :aria-pressed="everyone" @click="showEveryone(true)">Everyone’s</button>
  </div>

  <p v-if="error" class="panel">Couldn’t load mousetraps: {{ error }}</p>
  <p v-else-if="!data" class="muted">Loading…</p>
  <div v-else-if="data.traps.length === 0" class="panel empty">
    <p>No mousetraps yet.</p>
    <RouterLink to="/search" class="btn btn--primary">Find a book</RouterLink>
  </div>

  <template v-else>
    <section v-for="group in groups" :key="group.title" class="group">
      <h2>{{ group.title }} <span class="count">{{ group.traps.length }}</span></h2>
      <p class="muted small">{{ group.hint }}</p>
      <ul class="list">
        <li v-for="t in group.traps" :key="t.id" class="trap" :class="`trap--${t.status}`">
          <BookCover class="trap__cover" :src="t.book.coverUrl" :title="t.book.title" :shape="t.kind === 'audiobook' ? 'square' : 'portrait'" />
          <div class="trap__text">
            <span class="trap__title">{{ t.book.title }}</span>
            <span v-if="seriesLabel(t.book.series)" class="trap__series">{{ seriesLabel(t.book.series) }}</span>
            <span class="muted">{{ joinNames(t.book.authors) }} · {{ t.kind === 'ebook' ? 'Ebook' : 'Audiobook' }}</span>
            <span v-if="everyone && t.userName" class="muted">For {{ t.userName }}</span>

            <template v-if="t.status === 'found'">
              <span class="found">Found on MAM: {{ torrentLine(t) }}</span>
              <button type="button" class="btn btn--primary" :disabled="busy === t.id" @click="add(t)">
                {{ busy === t.id ? 'Adding…' : 'Add to Library' }}
              </button>
            </template>
            <template v-else-if="t.status === 'added'">
              <RouterLink to="/downloads" class="small">Added: see Downloads</RouterLink>
            </template>
            <template v-else>
              <span class="muted small">{{ nextCheckText(t) }}</span>
              <div class="segmented mode" role="group" :aria-label="`When ${t.book.title} turns up`">
                <button type="button" :aria-pressed="t.mode === 'notify'" :disabled="busy === t.id" @click="setMode(t, 'notify')">Tell me</button>
                <button type="button" :aria-pressed="t.mode === 'auto'" :disabled="busy === t.id" @click="setMode(t, 'auto')">Add it</button>
              </div>
            </template>

            <p v-if="notes[t.id] || t.message" class="msg-error small">{{ notes[t.id] || t.message }}</p>
            <button v-if="warned[t.id]" type="button" class="link link--danger" :disabled="busy === t.id" @click="add(t, true)">
              Add anyway
            </button>

            <div class="actions">
              <button v-if="t.status === 'watching'" type="button" class="link" :disabled="busy === t.id" @click="check(t)">Check now</button>
              <button v-if="t.status === 'watching'" type="button" class="link" :disabled="busy === t.id" @click="setPaused(t, true)">Pause</button>
              <button v-if="t.status === 'paused'" type="button" class="link" :disabled="busy === t.id" @click="setPaused(t, false)">Resume</button>
              <button type="button" class="link link--danger" :disabled="busy === t.id" @click="remove(t)">Remove</button>
            </div>
          </div>
        </li>
      </ul>
    </section>

    <p class="muted small budget">
      MAM checks for mousetraps today: {{ data.budget.used }} of {{ data.budget.limit }}. With many mousetraps, checks spread out
      further than 12 hours so MAM is never asked too often.
    </p>
  </template>
</template>

<style scoped>
h1 { margin: 8px 0 6px; font-size: 30px; }
.lead { margin: 0 0 16px; color: var(--text-muted); line-height: 1.5; }
.whose { margin-bottom: 14px; }
.muted { color: var(--text-muted); font-size: 14px; }
.small { font-size: 13px; }
.empty p { margin: 0 0 10px; }
.empty .btn { text-decoration: none; }

.group { margin-bottom: 20px; }
.group h2 { margin: 0; font-size: 20px; }
.group > p { margin: 2px 0 10px; }
.count { font-size: 14px; font-weight: 600; color: var(--text-muted); }

.list {
  display: grid;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.trap {
  display: flex;
  gap: 14px;
  padding: 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}

.trap--found { border-color: var(--green-500); }
.trap--paused { opacity: 0.7; }
.trap__cover { width: 72px; align-self: flex-start; flex: none; }

.trap__text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.trap__title { font-weight: 600; font-size: 16px; line-height: 1.3; }
.trap__series { font-size: 14px; font-weight: 600; color: var(--green-500); }
.found { font-size: 14px; font-weight: 600; }
.trap__text .btn { align-self: flex-start; margin-top: 4px; }
.mode { align-self: flex-start; margin-top: 4px; }

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: 2px;
}

.link {
  min-height: 36px;
  padding: 0;
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  color: var(--green-500);
  background: none;
  border: 0;
  cursor: pointer;
}

.link--danger { color: #b3412f; }
.budget { margin-top: 8px; }

@media (prefers-color-scheme: dark) {
  .trap__series, .link { color: #8fbf9f; }
  .link--danger { color: #e08a7a; }
}
</style>
