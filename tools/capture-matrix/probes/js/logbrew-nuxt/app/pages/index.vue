<script setup>
const { data } = await useFetch("/api/checkout");
</script>

<template>
  <h1>Checkout {{ data?.items }}</h1>
</template>
