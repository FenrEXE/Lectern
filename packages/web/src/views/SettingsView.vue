<script setup lang="ts">
import { ref } from 'vue';
import ConnectionsPanel from '../components/settings/ConnectionsPanel.vue';
import DeliveryPanel from '../components/settings/DeliveryPanel.vue';
import MyProfile from '../components/settings/MyProfile.vue';
import ProfilesPanel from '../components/settings/ProfilesPanel.vue';
import SafetyPanel from '../components/settings/SafetyPanel.vue';
import TidyPanel from '../components/settings/TidyPanel.vue';
import { isAdmin } from '../session';

// Your own profile for everyone; connections, profiles and Tidy up for admins.
const tab = ref<'me' | 'connections' | 'profiles' | 'safety' | 'tidy'>('me');
</script>

<template>
  <h1 class="page-title">Settings</h1>

  <div v-if="isAdmin" class="chips tabs" role="group" aria-label="Settings sections">
    <button type="button" :aria-pressed="tab === 'me'" @click="tab = 'me'">You</button>
    <button type="button" :aria-pressed="tab === 'connections'" @click="tab = 'connections'">Connections</button>
    <button type="button" :aria-pressed="tab === 'profiles'" @click="tab = 'profiles'">Profiles</button>
    <button type="button" :aria-pressed="tab === 'safety'" @click="tab = 'safety'">Safety</button>
    <button type="button" :aria-pressed="tab === 'tidy'" @click="tab = 'tidy'">Tidy up</button>
  </div>

  <template v-if="tab === 'me'">
    <MyProfile />
    <DeliveryPanel />
  </template>
  <ConnectionsPanel v-else-if="tab === 'connections'" />
  <ProfilesPanel v-else-if="tab === 'profiles'" />
  <SafetyPanel v-else-if="tab === 'safety'" />
  <TidyPanel v-else />
</template>

<style scoped>
.tabs { margin: 6px 0 16px; }
</style>
