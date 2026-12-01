<script setup lang="ts">
const route = useRoute()

if (!['/', '/docs/alpha'].includes(route.path)) {
  throw createError({ status: 404, statusText: 'Page Not Found', fatal: true })
}
</script>

<template>
  <main>{{ route.path }}</main>
</template>
