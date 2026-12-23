<script lang="ts">
  let { percent, label = '', failed = false }: { percent: number; label?: string; failed?: boolean } = $props();
</script>

<div class="progressbar">
  <div class="top"><span>{label}</span><b>{percent}%</b></div>
  <div class="track" role="progressbar" aria-valuenow={percent} aria-valuemin="0" aria-valuemax="100" aria-label={label}>
    <i class:failed style:width="{percent}%"></i>
  </div>
</div>

<style>
  .progressbar { display: grid; gap: 6px; }
  .top { display: flex; justify-content: space-between; gap: 12px; font-size: 13px; color: var(--muted); }
  .top span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .top b { color: var(--text); font-variant-numeric: tabular-nums; }
  .track { height: 7px; border-radius: 99px; background: var(--line); overflow: hidden; }
  i { display: block; height: 100%; border-radius: 99px; background: var(--accent); transition: width .3s; }
  i.failed { background: #ff453a; }
</style>
