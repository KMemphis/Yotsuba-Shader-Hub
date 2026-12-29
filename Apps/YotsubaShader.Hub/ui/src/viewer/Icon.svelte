<script lang="ts" module>
  const PATHS = {
    play: 'M5 3.5v9l7-4.5z', pause: 'M5.5 3.5v9M10.5 3.5v9', restart: 'M3 8a5 5 0 1 0 1.6-3.7M3 3v2.7h2.7', camera: 'M2.5 5h2l1-1.5h5L11.5 5h2v7.5h-11zM8 10.6a2 2 0 1 0 0-4 2 2 0 0 0 0 4',
    back: 'M9.5 3.5 5 8l4.5 4.5', plus: 'M8 3v10M3 8h10', close: 'M4 4l8 8M12 4l-8 8', up: 'M4 9.5 8 5.5l4 4', down: 'M4 6.5l4 4 4-4',
    eye: 'M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8zM8 9.8a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6', off: 'M2.5 2.5l11 11M6 4.1A6 6 0 0 1 8 3.8C12 3.8 14.5 8 14.5 8a12 12 0 0 1-1.7 2.1M10 11.9a6 6 0 0 1-2 .3C4 12.2 1.5 8 1.5 8a12 12 0 0 1 2-2.4',
    spin: 'M13.5 8c0 1.4-2.5 2.5-5.5 2.5S2.5 9.4 2.5 8 5 5.5 8 5.5c1.6 0 3 .3 4 .8M12.5 3.5v3h-3', code: 'M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5', reset: 'M3 8a5 5 0 1 0 1.6-3.7M3 3v2.7h2.7',
    next: 'M6.5 3.5 11 8l-4.5 4.5', sliders: 'M2.5 5h6M12 5h1.5M2.5 11H4M7.5 11h6M10.2 6.7a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4zM5.8 12.7a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4z',
    expand: 'M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9', shrink: 'M13 7H9V3M3 9h4v4M9 7l4.5-4.5M7 9l-4.5 4.5',
    clock: 'M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM8 5v3.2l2 1.3',
    search: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3l3.2 3.2', target: 'M8 12.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3', check: 'M3.5 8.5l3 3 6-7',
  } as const;
  export type IconName = keyof typeof PATHS;
</script>
<script lang="ts">let { name }: { name: IconName } = $props();</script>
<svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d={PATHS[name]} /></svg>
