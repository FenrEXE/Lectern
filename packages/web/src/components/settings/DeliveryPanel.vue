<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { api, type Delivery, type NotifyFormat } from '../../api';

// Your own delivery settings: where Lectern sends your notifications. Only
// you see these; each profile has its own.

const FORMATS: Array<{ value: NotifyFormat; label: string; placeholder: string; hint: string }> = [
  {
    value: 'ntfy',
    label: 'ntfy',
    placeholder: 'https://ntfy.sh/your-secret-topic',
    hint: 'Pick a topic nobody would guess, then subscribe to the same topic in the ntfy app.',
  },
  {
    value: 'discord',
    label: 'Discord',
    placeholder: 'https://discord.com/api/webhooks/…',
    hint: 'A channel’s webhook: Channel settings → Integrations → Webhooks.',
  },
  {
    value: 'json',
    label: 'Other (JSON)',
    placeholder: 'https://gotify.example/message?token=…',
    hint: 'Lectern posts { title, message, event }. Works with Gotify, Home Assistant and similar.',
  },
];

const loaded = ref<Delivery>();
const form = reactive({ notifyUrl: '', notifyFormat: 'ntfy' as NotifyFormat });
const busy = ref(false);
const result = ref<{ ok: boolean; message: string }>();

function absorb(d: Delivery): void {
  loaded.value = d;
  form.notifyUrl = d.notifyUrl ?? '';
  form.notifyFormat = d.notifyFormat;
}

onMounted(async () => {
  try {
    absorb(await api.delivery());
  } catch (err) {
    result.value = { ok: false, message: (err as Error).message };
  }
});

const format = () => FORMATS.find((f) => f.value === form.notifyFormat) ?? FORMATS[0]!;

async function run(action: () => Promise<string>): Promise<void> {
  busy.value = true;
  result.value = undefined;
  try {
    result.value = { ok: true, message: await action() };
  } catch (err) {
    result.value = { ok: false, message: (err as Error).message };
  } finally {
    busy.value = false;
  }
}

const save = () =>
  run(async () => {
    absorb(await api.saveDelivery({ notifyUrl: form.notifyUrl.trim() || null, notifyFormat: form.notifyFormat }));
    return form.notifyUrl ? 'Saved.' : 'Notifications are off.';
  });

const test = () =>
  run(async () => {
    if (form.notifyUrl.trim() !== (loaded.value?.notifyUrl ?? '') || form.notifyFormat !== loaded.value?.notifyFormat) {
      absorb(await api.saveDelivery({ notifyUrl: form.notifyUrl.trim() || null, notifyFormat: form.notifyFormat }));
    }
    return (await api.testNotify()).message;
  });
</script>

<template>
  <section class="panel">
    <h3>Notifications</h3>
    <p class="panel-lead">Get a message on your phone when a mousetrap finds a book, and when a download is ready or fails.</p>
    <form @submit.prevent="save">
      <div class="field">
        <span id="notify-kind" class="field-label">Send with</span>
        <div class="segmented" role="group" aria-labelledby="notify-kind">
          <button
            v-for="f in FORMATS"
            :key="f.value"
            type="button"
            :aria-pressed="form.notifyFormat === f.value"
            @click="form.notifyFormat = f.value"
          >
            {{ f.label }}
          </button>
        </div>
      </div>
      <div class="field">
        <label for="notify-url">Address</label>
        <input
          id="notify-url"
          v-model="form.notifyUrl"
          class="input"
          type="url"
          inputmode="url"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          :placeholder="format().placeholder"
        />
        <p class="field-hint">{{ format().hint }} Leave blank for no notifications.</p>
      </div>
      <div class="btn-row">
        <button type="submit" class="btn btn--primary" :disabled="busy">Save</button>
        <button type="button" class="btn btn--quiet" :disabled="busy || !form.notifyUrl.trim()" @click="test">Send a test</button>
      </div>
      <p v-if="result" :class="result.ok ? 'msg-ok' : 'msg-error'" role="status">{{ result.message }}</p>
    </form>
  </section>
</template>
