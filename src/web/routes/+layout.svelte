<script lang="ts">
  import { afterNavigate, beforeNavigate, goto, invalidate } from '$app/navigation';
  import { navigating, page } from '$app/state';
  import AppShell from '../shell/AppShell.svelte';
  import type { PortalRouter } from '../shell/routing/navigation.svelte.js';
  import { describeRoute } from '../shell/routing/routes.js';
  import type { LayoutProps } from './$types';

  const { children, data }: LayoutProps = $props();
  const router: PortalRouter = {
    get url() { return new URL((page.shallow?.url ?? page.url).href); },
    get state() { return page.state; },
    get route() { return describeRoute(page.route.id, page.params); },
    get loading() { return navigating.to !== null && !navigating.shallow; },
    reload() { location.reload(); },
    goto(url, options) { return goto(url, { ...options, state: options.state ?? {} }); },
    listen(before, after) {
      beforeNavigate((event) => {
        // Programmatic transitions have already passed through the shell's guard.
        if (event.type === 'goto') return;
        const to = event.willUnload || !event.to ? null : new URL(event.to.url.href);
        if (!before(to, event.type === 'popstate' ? event.delta : undefined, event.to?.scroll?.y)) event.cancel();
      });
      afterNavigate(({ from, type }) => {
        if (from) after(new URL(from.url.href), type === 'popstate');
      });
    },
  };
</script>

<AppShell {router} {children} session={data.session} invalidate={(key) => invalidate(key, true)} />
