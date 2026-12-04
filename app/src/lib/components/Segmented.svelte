<script lang="ts">
  let {
    options,
    value,
    onchange,
    label = 'View',
  }: {
    options: { value: string; label: string }[];
    value: string;
    onchange: (value: string) => void;
    label?: string;
  } = $props();
</script>

<div class="seg" role="group" aria-label={label}>
  {#each options as option (option.value)}
    <button
      class="segbtn"
      class:on={value === option.value}
      aria-pressed={value === option.value}
      onclick={() => onchange(option.value)}
    >
      {option.label}
    </button>
  {/each}
</div>
