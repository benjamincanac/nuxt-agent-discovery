<script setup lang="ts">
defineProps<{ error: { status: number } }>()
</script>

<template>
  <main>
    <h1>Error {{ error.status }}</h1>
  </main>
</template>
