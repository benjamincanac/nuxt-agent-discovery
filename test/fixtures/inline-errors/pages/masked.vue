<script setup lang="ts">
// A page answering 404 on its own after its data failed. Nuxt reports the
// error it masks in production, though it renders no error page for it.
const event = useRequestEvent()
const { error } = await useAsyncData('masked', () => Promise.reject(new Error('Upstream failed')))
if (error.value && event) {
  setResponseStatus(event, 404)
}
</script>

<template>
  <main>Masked 404</main>
</template>
