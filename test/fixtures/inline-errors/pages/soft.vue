<script setup lang="ts">
// A page answering 404 on its own, with no error behind it.
const event = useRequestEvent()
if (event) {
  setResponseStatus(event, 404)
}
</script>

<template>
  <main>Soft 404</main>
</template>
