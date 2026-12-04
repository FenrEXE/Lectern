<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { api, type AppOptions } from '../../api';

// Admin: limits that keep the MAM account safe when mousetraps add books on
// their own. Adding by hand always checks the unsatisfied limit and the
// upload buffer too, and shows a warning with "Add anyway".

const form = reactive({ trapUnsatReserve: 5, trapDailyAutoAdds: 5, trapMinRatio: 1.5 });
const busy = ref(false);
const result = ref<{ ok: boolean; message: string }>();

function absorb(o: AppOptions): void {
  form.trapUnsatReserve = o.trapUnsatReserve;
  form.trapDailyAutoAdds = o.trapDailyAutoAdds;
  form.trapMinRatio = o.trapMinRatio;
}

onMounted(async () => {
  try {
    absorb((await api.admin.settings()).options);
  } catch (err) {
    result.value = { ok: false, message: (err as Error).message };
  }
});

async function save(): Promise<void> {
  busy.value = true;
  result.value = undefined;
  try {
    absorb((await api.admin.saveSettings({ options: { ...form } })).options);
    result.value = { ok: true, message: 'Saved.' };
  } catch (err) {
    result.value = { ok: false, message: (err as Error).message };
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="panel">
    <h3>Every download</h3>
    <p class="panel-lead">
      Before anything is sent to the torrent client, Lectern checks your MAM account’s last saved numbers. If you’re at your
      unsatisfied limit, or a torrent that isn’t freeleech is bigger than your upload buffer, it warns you first. You can still
      choose <strong>Add anyway</strong>.
    </p>
  </section>

  <section class="panel">
    <h3>Mousetraps that add on their own</h3>
    <p class="panel-lead">
      These only apply to automatic adds. When a limit says “not now”, the trap shows why and tries again every hour, without
      searching MAM again. Torrents you’ve downloaded before, and books already in your library, are never added on their own.
    </p>
    <form @submit.prevent="save">
      <div class="field">
        <label for="unsat">Unsatisfied slots to keep free</label>
        <input id="unsat" v-model.number="form.trapUnsatReserve" class="input input--short" type="number" min="0" max="200" />
        <p class="field-hint">So there’s always room to add something by hand.</p>
      </div>
      <div class="field">
        <label for="daily">Automatic adds per day, at most</label>
        <input id="daily" v-model.number="form.trapDailyAutoAdds" class="input input--short" type="number" min="0" max="100" />
        <p class="field-hint">Across every profile’s mousetraps. 0 turns automatic adds off.</p>
      </div>
      <div class="field">
        <label for="ratio">Lowest ratio for torrents that aren’t freeleech</label>
        <input id="ratio" v-model.number="form.trapMinRatio" class="input input--short" type="number" min="0" max="100" step="0.1" />
        <p class="field-hint">Below this, only freeleech torrents are added automatically.</p>
      </div>
      <div class="btn-row">
        <button type="submit" class="btn btn--primary" :disabled="busy">{{ busy ? 'Saving…' : 'Save' }}</button>
      </div>
      <p v-if="result" :class="result.ok ? 'msg-ok' : 'msg-error'" role="status">{{ result.message }}</p>
    </form>
  </section>
</template>

<style scoped>
.input--short { max-width: 140px; }
</style>
