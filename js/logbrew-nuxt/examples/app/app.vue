<script setup>
function pay() {
  throw new Error("payment declined");
}
</script>

<template>
  <main>
    <h1>Checkout</h1>
    <button type="button" @click="pay">Pay</button>
  </main>
</template>
