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
    { title: 'Added', hint: 'Caught and added to the library.', traps: traps.filter((t) => t.status === 'added') },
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
  <h1 class="page-title">Mousetraps</h1>
  <p class="page-lead">
    Books you’re waiting for. Lectern checks MAM for each one about every 12 hours, then tells you or adds it for you.
    Set one from any book that isn’t on MAM yet.
  </p>

  <div v-if="isAdmin" class="segmented whose" role="group" aria-label="Whose mousetraps">
    <button type="button" :aria-pressed="!everyone" @click="showEveryone(false)">Mine</button>
    <button type="button" :aria-pressed="everyone" @click="showEveryone(true)">Everyone’s</button>
  </div>

  <p v-if="error" class="notice notice--error">Couldn’t load mousetraps: {{ error }}</p>
  <p v-else-if="!data" class="muted">Loading…</p>
  <div v-else-if="data.traps.length === 0" class="notice">
    <p>No mousetraps yet. Open a book that isn’t on MAM and choose “Tell me when it’s on MAM”.</p>
    <div class="btn-row"><RouterLink to="/search" class="btn btn--primary">Find a book</RouterLink></div>
  </div>

  <template v-else>
    <section v-for="group in groups" :key="group.title">
      <h2 class="section-title">{{ group.title }} <span class="count">{{ group.traps.length }}</span></h2>
      <p class="muted small hint">{{ group.hint }}</p>
      <ul class="card-list">
        <li v-for="t in group.traps" :key="t.id" class="card trap" :class="`trap--${t.status}`">
          <BookCover class="card__cover" :src="t.book.coverUrl" :title="t.book.title" :shape="t.kind === 'audiobook' ? 'square' : 'portrait'" />
          <div class="card__text">
            <span class="card__title">{{ t.book.title }}</span>
            <span v-if="seriesLabel(t.book.series)" class="card__series">{{ seriesLabel(t.book.series) }}</span>
            <span class="card__meta">{{ joinNames(t.book.authors) }} · {{ t.kind === 'ebook' ? 'Ebook' : 'Audiobook' }}</span>
            <span v-if="everyone && t.userName" class="card__meta">For {{ t.userName }}</span>

            <template v-if="t.status === 'found'">
              <span class="found">On MAM: {{ torrentLine(t) }}</span>
              <p v-if="t.message" class="notice notice--warn small trap__note">{{ t.message }}</p>
              <div class="card__actions">
                <button type="button" class="btn btn--primary btn--small" :disabled="busy === t.id" @click="add(t)">
                  {{ busy === t.id ? 'Adding…' : 'Add to Library' }}
                </button>
                <button v-if="warned[t.id]" type="button" class="btn btn--danger btn--small" :disabled="busy === t.id" @click="add(t, true)">
                  Add anyway
                </button>
                <button type="button" class="link-btn link-btn--danger" :disabled="busy === t.id" @click="remove(t)">Remove</button>
              </div>
            </template>
            <template v-else-if="t.status === 'added'">
              <div class="card__actions">
                <RouterLink to="/downloads" class="link-btn">See Downloads</RouterLink>
                <button type="button" class="link-btn link-btn--danger" :disabled="busy === t.id" @click="remove(t)">Remove</button>
              </div>
            </template>
            <template v-else>
              <span class="muted small">{{ nextCheckText(t) }}</span>
              <p v-if="t.message" class="muted small">Last check: {{ t.message }}</p>
              <div class="segmented mode" role="group" :aria-label="`When ${t.book.title} turns up`">
                <button type="button" :aria-pressed="t.mode === 'notify'" :disabled="busy === t.id" @click="setMode(t, 'notify')">Tell me</button>
                <button type="button" :aria-pressed="t.mode === 'auto'" :disabled="busy === t.id" @click="setMode(t, 'auto')">Add it</button>
              </div>
              <div class="card__actions">
                <button v-if="t.status === 'watching'" type="button" class="link-btn" :disabled="busy === t.id" @click="check(t)">Check now</button>
                <button v-if="t.status === 'watching'" type="button" class="link-btn" :disabled="busy === t.id" @click="setPaused(t, true)">Pause</button>
                <button v-if="t.status === 'paused'" type="button" class="link-btn" :disabled="busy === t.id" @click="setPaused(t, false)">Resume</button>
                <button type="button" class="link-btn link-btn--danger" :disabled="busy === t.id" @click="remove(t)">Remove</button>
              </div>
            </template>

            <p v-if="notes[t.id]" class="msg-error small">{{ notes[t.id] }}</p>
          </div>
        </li>
      </ul>
    </section>

    <p class="muted small budget">
      MAM checks for mousetraps today: {{ data.budget.used }} of {{ data.budget.limit }}. With many mousetraps, checks spread out
      so MAM is never asked too often.
    </p>
  </template>
</template>

<style scoped>
.whose { margin-bottom: 4px; }
.hint { margin: -4px 0 10px; }
.trap--found { border-color: var(--series); }
.trap--paused { opacity: 0.7; }
.found { margin-top: 4px; font-size: 14px; font-weight: 600; }
.trap__note { margin: 6px 0 0; }
.mode { align-self: flex-start; margin-top: 6px; }
.budget { margin-top: 16px; }
</style>
